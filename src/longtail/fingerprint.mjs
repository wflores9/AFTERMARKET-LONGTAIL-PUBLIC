// Market Fingerprint: a descriptive, multidimensional profile of one market's
// observed hourly behaviour, plus a pairwise comparison on aligned hours.
// Returns are only computed between adjacent hourly observations; gaps break
// the series and are reported, never bridged.
import {num,stdev,moments,maxDrawdown,gini,median,correlation,beta,round,finite} from './stats.mjs';
import {seal} from './evidence.mjs';
import {fingerprint as digest} from '../intelligence.mjs';
import {NETWORKS} from './observatory.mjs';

export const FINGERPRINT_METHOD='market-fingerprint-v2';
const H=3600000;
const POOL=/^[A-Za-z0-9_-]{20,90}$/,COIN=/^[a-z0-9-]{1,100}$/;

// Fixed scales make profile distance deterministic and peer-independent.
export const DIMENSIONS=[
  ['volatility24h','24h-equivalent realized volatility',.10],
  ['maxDrawdown','Maximum drawdown',.30],
  ['skew','Hourly return skew',1],
  ['excessKurtosis','Excess kurtosis',5],
  ['autocorrelation','Lag-1 return autocorrelation',.3],
  ['upHourShare','Share of rising hours',.2],
  ['periodReturn','Window return',.5]
];

export function parseMarketRef(ref){
  if(typeof ref!=='string')throw Error('invalid market reference');
  const [kind,a,b]=ref.split(':');
  if(kind==='pool'&&NETWORKS[a]&&POOL.test(b??''))return {kind,network:a,address:b,ref};
  if(kind==='coin'&&COIN.test(a??'')&&b===undefined)return {kind,id:a,ref};
  throw Error('invalid market reference');
}

// Deterministic hourly series, independent of provider ordering: points are
// assigned to their UTC hour; within an hour the latest provider timestamp
// wins; several points sharing that latest timestamp are kept only if they are
// identical, otherwise the hour is a conflict and is left out (never guessed).
const sameCandle=(a,b)=>['c','o','h','l','v'].every(k=>(a[k]??null)===(b[k]??null));
export function hourlySeries(points){
  const byHour=new Map();let input=0;
  for(const p of points){
    if(!finite(p.t)||!finite(p.c)||p.c<=0)continue;
    input++;
    const hr=Math.floor(p.t/H)*H,cur=byHour.get(hr);
    if(!cur||p.t>cur.t)byHour.set(hr,{t:p.t,list:[p]});
    else if(p.t===cur.t)cur.list.push(p);
  }
  const candles=[];let conflictingHours=0;
  for(const [hr,{list}] of byHour){
    if(list.some(x=>!sameCandle(x,list[0]))){conflictingHours++;continue;}
    candles.push({...list[0],t:hr});
  }
  candles.sort((a,b)=>a.t-b.t);
  return {candles,inputPoints:input,duplicatesResolved:input-byHour.size,conflictingHours};
}
export const poolPoints=ohlcv=>(ohlcv?.data?.attributes?.ohlcv_list??[]).map(([t,o,h,l,c,v])=>({t:num(t)*1000,o:num(o),h:num(h),l:num(l),c:num(c),v:num(v)}));
// market_chart returns spot prices with rolling 24h volume; there is no per-hour OHLC.
export const chartPoints=chart=>(chart?.prices??[]).map(([t,p])=>({t:num(t),o:null,h:null,l:null,c:num(p),v:null}));
export const candlesFromPool=ohlcv=>hourlySeries(poolPoints(ohlcv)).candles;
export const candlesFromChart=chart=>hourlySeries(chartPoints(chart)).candles;
// The window is a span of hours ending at the latest observed hour, not a
// count of candles: gaps reduce coverage instead of stretching the window.
export function windowed(series,hours){
  const last=series.candles.at(-1)?.t;
  if(last===undefined)return series;
  return {...series,candles:series.candles.filter(k=>k.t>last-hours*H)};
}

export function returns(candles){
  const out=[];
  for(let i=1;i<candles.length;i++){
    if(candles[i].t-candles[i-1].t!==H)continue;
    out.push({t:candles[i].t,r:Math.log(candles[i].c/candles[i-1].c),v:candles[i].v});
  }
  return out;
}

export function profile(candles,{volumeKind,duplicatesResolved=0,conflictingHours=0}={}){
  for(let i=1;i<candles.length;i++)if(!(candles[i].t>candles[i-1].t))throw Error('invalid series: candles must be strictly increasing hours');
  if(candles.length<3)return {state:'insufficient',candles:candles.length};
  const span=(candles.at(-1).t-candles[0].t)/H+1;
  let longestGap=0;for(let i=1;i<candles.length;i++)longestGap=Math.max(longestGap,(candles[i].t-candles[i-1].t)/H-1);
  const rs=returns(candles),r=rs.map(x=>x.r);
  const sd=stdev(r),{skew,kurtosis}=moments(r);
  const ac=r.length>3?correlation(r.slice(1),r.slice(0,-1)):null;
  const dd=maxDrawdown(candles.map(k=>({t:new Date(k.t).toISOString(),value:k.c})));
  const vols=candles.map(k=>k.v).filter(finite);
  const perHour=volumeKind==='hourly'&&vols.length===candles.length;
  const sortedV=[...vols].sort((a,b)=>b-a),totalV=vols.reduce((s,x)=>s+x,0);
  const amihud=perHour?median(rs.filter(x=>x.v>0).map(x=>Math.abs(x.r)/x.v*1e6)):null;
  const metrics={
    volatility24h:sd===null?null:sd*Math.sqrt(24),
    maxDrawdown:dd?.value??null,skew,excessKurtosis:kurtosis,autocorrelation:ac,
    upHourShare:r.length?r.filter(x=>x>0).length/r.length:null,
    periodReturn:candles.at(-1).c/candles[0].c-1
  };
  return {
    state:'observed',
    coverage:{candles:candles.length,spanHours:span,missingHours:Math.max(0,span-candles.length),longestGapHours:longestGap,returnsUsed:r.length,
      duplicatesResolved,conflictingHours,
      from:new Date(candles[0].t).toISOString(),to:new Date(candles.at(-1).t).toISOString()},
    metrics:Object.fromEntries(Object.entries(metrics).map(([k,v])=>[k,round(v)])),
    liquidity:{
      volumeKind,
      volumeGini:perHour?round(gini(vols)):null,
      top10PctHoursVolumeShare:perHour&&totalV?round(sortedV.slice(0,Math.max(1,Math.ceil(vols.length*.1))).reduce((s,x)=>s+x,0)/totalV):null,
      amihudPerMillionUsd:round(amihud),
      medianIntrahourRange:round(median(candles.filter(k=>finite(k.h)&&finite(k.l)).map(k=>(k.h-k.l)/k.c))),
      reason:perHour?null:'Provider series carries rolling 24h volume, not per-hour volume; volume dimensions unavailable.'
    },
    drawdownWindow:dd?.peakAt?{peakAt:dd.peakAt,troughAt:dd.troughAt}:null
  };
}

// Aligned comparison: both markets are restricted to the hours they share,
// profiled again on that common set, and returns are taken only between
// adjacent shared hours. Profiles over different windows are never compared.
export function compareProfiles(a,b){
  const ta=new Set(a.candles.map(k=>k.t)),tb=new Set(b.candles.map(k=>k.t));
  const ca=a.candles.filter(k=>tb.has(k.t)),cb=b.candles.filter(k=>ta.has(k.t));
  const pa=profile(ca,{volumeKind:a.profile?.liquidity?.volumeKind}),pb=profile(cb,{volumeKind:b.profile?.liquidity?.volumeKind});
  const ra=new Map(returns(ca).map(x=>[x.t,x.r])),rb=returns(cb).filter(x=>ra.has(x.t));
  const x=rb.map(v=>ra.get(v.t)),y=rb.map(v=>v.r);
  const dims=DIMENSIONS.map(([key,label,scale])=>{
    const va=pa.metrics?.[key],vb=pb.metrics?.[key];
    return {key,label,a:va??null,b:vb??null,scaledDelta:finite(va)&&finite(vb)?round((va-vb)/scale,4):null};
  });
  const usable=dims.filter(d=>d.scaledDelta!==null);
  const distance=usable.length?Math.sqrt(usable.reduce((s,d)=>s+d.scaledDelta**2,0)/usable.length):null;
  return {alignedHours:x.length,sharedCandles:ca.length,alignedFrom:ca[0]?new Date(ca[0].t).toISOString():null,alignedTo:ca.at(-1)?new Date(ca.at(-1).t).toISOString():null,
    alignedState:pa.state==='observed'&&pb.state==='observed'?'observed':'insufficient',
    returnCorrelation:round(correlation(x,y)),betaAtoB:round(beta(x,y)),
    profileDistance:round(distance,4),profileSimilarity:distance===null?null:round(1/(1+distance),4),dimensions:dims,
    scope:'Both markets are restricted to their shared hours; dimensions are re-measured on that common set. Correlation and beta use only returns between adjacent shared hours. Distance is RMS of fixed-scale differences.'};
}

async function loadMarket(client,m,hours){
  if(m.kind==='pool'){
    const base='/api/v3/onchain/networks/'+m.network+'/pools/'+m.address;
    const [info,ohlcv]=await Promise.all([client.request(base),client.request(base+'/ohlcv/hour',{aggregate:1,limit:hours,currency:'usd'})]);
    const a=info.data?.data?.attributes??{};
    const s=windowed(hourlySeries(poolPoints(ohlcv.data)),hours);
    return {ref:m.ref,kind:'pool',label:a.name??m.address,network:m.network,venue:info.data?.data?.relationships?.dex?.data?.id??null,
      reserveUsd:num(a.reserve_in_usd),createdAt:a.pool_created_at??null,candles:s.candles,profile:profile(s.candles,{volumeKind:'hourly',...s}),receipts:[info.receipt,ohlcv.receipt]};
  }
  const days=Math.max(2,Math.min(30,Math.ceil(hours/24)));
  const [chart,info]=await Promise.all([
    client.request('/api/v3/coins/'+m.id+'/market_chart',{vs_currency:'usd',days}),
    client.request('/api/v3/coins/'+m.id,{localization:false,tickers:false,community_data:false,developer_data:false,market_data:false})
  ]);
  const s=windowed(hourlySeries(chartPoints(chart.data)),hours);
  return {ref:m.ref,kind:'coin',label:info.data?.name??m.id,symbol:info.data?.symbol??null,network:null,venue:'aggregate',
    candles:s.candles,profile:profile(s.candles,{volumeKind:'rolling-24h',...s}),receipts:[chart.receipt,info.receipt]};
}

export async function runFingerprint(client,{a,b=null,hours=168}){
  if(!Number.isSafeInteger(hours)||hours<24||hours>720)throw Error('invalid window');
  const refs=[parseMarketRef(a),...(b?[parseMarketRef(b)]:[])];
  const markets=await Promise.all(refs.map(m=>loadMarket(client,m,hours)));
  const out=markets.map(({receipts,...m})=>({...m,fingerprintId:m.profile.state==='observed'?'FP-'+digest({method:FINGERPRINT_METHOD,metrics:m.profile.metrics,coverage:m.profile.coverage}).slice(0,12):null,
    candles:m.candles.map(k=>[k.t,k.o,k.h,k.l,k.c,k.v])}));
  return seal('fingerprint',FINGERPRINT_METHOD,{
    windowHours:hours,markets:out,
    comparison:markets.length===2&&markets.every(m=>m.profile.state==='observed')?compareProfiles(markets[0],markets[1]):null,
    dimensions:DIMENSIONS.map(([key,label,scale])=>({key,label,scale})),
    scope:'Descriptive profile of observed hourly behaviour. No composite rating, forecast or recommendation.'
  },markets.flatMap(m=>m.receipts));
}
