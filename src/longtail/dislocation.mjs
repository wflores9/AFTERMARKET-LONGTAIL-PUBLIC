// Market Dislocation Engine: compares the same asset's observed USD price
// across centralized venues, DEX pools and chains against a volume-weighted
// median reference. Stale or zero-volume quotes are excluded and listed, not
// silently dropped. Deviations are observations, not executable opportunities.
import {num,weightedMedian,median,mad,quantile,bps,round,finite} from './stats.mjs';
import {seal} from './evidence.mjs';

export const DISLOCATION_METHOD='market-dislocation-v3';
// Reference methodology (documented in docs/longtail/METHODOLOGY.md):
// eligible markets only; 24h USD volume is aggregated per stable venue
// identity (provider exchange id, else venue name) and each venue's aggregate
// weight is capped at 25%, so no venue sets the reference however many markets
// it lists; reference = weighted median; checked against the provider's
// aggregate price and flagged beyond 200 bps. With fewer distinct venues than
// the cap allows (1 / 25% = 4) the cap is infeasible and the engine fails
// closed: no reference, no deviations, no dislocation states.
export const REFERENCE={capShare:.25,minVolumeUsd:1000,maxSpreadPct:2,maxQuoteAgeHours:6,maxFutureSkewMinutes:5,agreementBps:200};
const COIN=/^[a-z0-9-]{1,100}$/;
const isAddress=s=>typeof s==='string'&&(/^0x[0-9a-fA-F]{40}$/.test(s)||/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s));
// Ticker bases/targets for DEX markets are contract addresses, which the
// provider may upper-case (so base58 validation cannot be used here).
const isTokenRef=s=>typeof s==='string'&&(/^0X[0-9A-F]{40}$/i.test(s)||/^[0-9A-Za-z]{32,48}$/.test(s));
const PRIORITY=['solana','ethereum','base','binance-smart-chain','arbitrum-one','polygon-pos','avalanche'];

// venueClass: Map venueId -> {centralized:boolean,receiptId} from the
// provider's exchange records. The address heuristic is used only when no
// verified record exists; a disagreement excludes the venue.
export function venuesFromTickers(tickers,{now=Date.now(),venueClass=new Map()}={}){
  if(!Number.isFinite(now))throw Error('invalid observation time');
  // Several pools on one venue can share a pair. Such markets are labelled with
  // an ordinal and marked ambiguous: usable in a snapshot, never joined into a
  // venue time series (the ordinal is not a stable identity).
  const marketKey=t=>[t.market?.identifier??t.market?.name,(isTokenRef(t.base)?t.coin_id:t.base),(isTokenRef(t.target)?t.target_coin_id:t.target),t.base,t.target].join('|').toUpperCase();
  const dupes=new Map();for(const t of tickers??[])dupes.set(marketKey(t),(dupes.get(marketKey(t))??0)+1);
  const seen=new Map();
  return (tickers??[]).map(t=>{
    const mk=marketKey(t),ambiguous=dupes.get(mk)>1,ordinal=ambiguous?(seen.set(mk,(seen.get(mk)??0)+1),seen.get(mk)):null;
    const price=num(t.converted_last?.usd),volume=num(t.converted_volume?.usd),spread=num(t.bid_ask_spread_percentage);
    const rawTs=t.last_fetch_at??t.timestamp??null;
    const fetched=typeof rawTs==='string'&&rawTs.trim()?Date.parse(rawTs):NaN;
    const venueId=t.market?.identifier??null;
    const heuristic=isTokenRef(t.base)?'dex':'cex';
    const verified=venueId?venueClass.get(venueId):undefined;
    const verifiedType=verified&&typeof verified.centralized==='boolean'?(verified.centralized?'cex':'dex'):null;
    const classification=verifiedType===null?'heuristic-'+heuristic:verifiedType===heuristic?'verified-'+heuristic:'conflict';
    let exclusion=null;
    if(t.is_stale)exclusion='provider-marked stale';
    else if(t.is_anomaly)exclusion='provider-marked anomaly';
    else if(!finite(price)||price<=0)exclusion='no USD price';
    else if(!finite(volume)||volume<=0)exclusion='no reported volume';
    else if(rawTs===null||(typeof rawTs==='string'&&!rawTs.trim()))exclusion='quote timestamp missing';
    else if(!Number.isFinite(fetched))exclusion='quote timestamp invalid';
    else if(fetched-now>REFERENCE.maxFutureSkewMinutes*60000)exclusion='quote timestamp in the future';
    else if(now-fetched>REFERENCE.maxQuoteAgeHours*3600000)exclusion='quote older than '+REFERENCE.maxQuoteAgeHours+'h';
    else if(volume<REFERENCE.minVolumeUsd)exclusion='below liquidity floor ($'+REFERENCE.minVolumeUsd.toLocaleString('en-US')+' 24h volume)';
    else if(finite(spread)&&spread>REFERENCE.maxSpreadPct)exclusion='bid-ask spread above '+REFERENCE.maxSpreadPct+'%';
    else if(classification==='conflict')exclusion='venue classification conflict (provider record vs market structure)';
    return {venue:t.market?.name??'unknown',venueId,type:verifiedType??heuristic,classification,
      classificationReceipt:verified?.receiptId??null,
      pair:(isTokenRef(t.base)?t.coin_id??'token':t.base)+'/'+(isTokenRef(t.target)?(t.target_coin_id??'token'):t.target)+(ambiguous?' #'+ordinal:''),
      ambiguous,priceUsd:price,volume24hUsd:volume,spreadPct:spread,
      depthUp2PctUsd:num(t.cost_to_move_up_usd),depthDown2PctUsd:num(t.cost_to_move_down_usd),
      observedAt:Number.isFinite(fetched)?new Date(fetched).toISOString():null,exclusion};
  });
}

// Cap each weight at capShare of the total, redistributing the excess over the
// uncapped weights until none exceeds the cap. With fewer than 1/capShare
// entries no weighting can respect the cap: the result is null (fail closed).
export function cappedWeights(weights,capShare=REFERENCE.capShare){
  const n=weights.length;if(!n)return [];
  if(!weights.every(w=>finite(w)&&w>=0))throw Error('invalid weights');
  const total=weights.reduce((a,b)=>a+b,0);
  if(!(total>0))return null;
  if(n*capShare<1-1e-9)return null;
  if(Math.abs(n*capShare-1)<=1e-9)return weights.map(()=>1/n);
  let w=weights.map(x=>x/total);
  const capped=new Set();
  for(let guard=0;guard<n;guard++){
    const over=w.map((x,i)=>x>capShare+1e-12&&!capped.has(i)?i:-1).filter(i=>i>=0);
    if(!over.length)break;
    for(const i of over){capped.add(i);w[i]=capShare;}
    const free=w.map((x,i)=>capped.has(i)?0:x).reduce((a,b)=>a+b,0);
    const room=1-capped.size*capShare;
    w=w.map((x,i)=>capped.has(i)?capShare:free>0?x/free*room:room/(n-capped.size));
  }
  return w;
}
// Stable venue identity: the provider exchange id, else the venue name.
export const venueKey=v=>v.venueId?'id:'+v.venueId:'name:'+String(v.venue??'unknown').trim().toLowerCase();
// Market weights with the cap enforced on each venue's aggregate weight. A
// venue's capped weight is split over its markets in proportion to volume.
export function venueWeights(markets,capShare=REFERENCE.capShare){
  const groups=new Map();
  markets.forEach((m,i)=>{const k=venueKey(m);if(!groups.has(k))groups.set(k,{volume:0,idx:[]});const g=groups.get(k);g.volume+=m.volume24hUsd;g.idx.push(i);});
  const keys=[...groups.keys()],required=Math.ceil(1/capShare-1e-9);
  const base={venues:keys.length,required,capSharePct:capShare*100};
  if(!markets.length)return {...base,feasible:false,weights:null,reason:'no eligible markets'};
  const vw=cappedWeights(keys.map(k=>groups.get(k).volume),capShare);
  if(!vw)return {...base,feasible:false,weights:null,reason:'weighting cap infeasible: '+keys.length+' distinct eligible venue'+(keys.length===1?'':'s')+', at least '+required+' required for a '+capShare*100+'% per-venue cap'};
  const weights=new Array(markets.length).fill(0);
  keys.forEach((k,j)=>{const g=groups.get(k);for(const i of g.idx)weights[i]=g.volume>0?vw[j]*markets[i].volume24hUsd/g.volume:vw[j]/g.idx.length;});
  return {...base,feasible:true,weights,venueShares:Object.fromEntries(keys.map((k,j)=>[k,round(vw[j],8)]))};
}
export const referencePrice=eligible=>{
  const vw=venueWeights(eligible);
  return vw.feasible?weightedMedian(eligible.map((v,i)=>({value:v.priceUsd,weight:vw.weights[i]}))):null;
};

export function dislocationReport(venues,chains,{thresholdBps=50,minVolumeUsd=REFERENCE.minVolumeUsd,aggregateUsd=null}={}){
  const comparableChains=chains.filter(c=>!c.exclusion);
  const eligible=venues.filter(v=>!v.exclusion);
  const weighting=venueWeights(eligible);
  const reference=weighting.feasible?weightedMedian(eligible.map((v,i)=>({value:v.priceUsd,weight:weighting.weights[i]}))):null;
  const assessable=finite(reference)&&reference>0;
  const agreement=finite(aggregateUsd)&&aggregateUsd>0&&finite(reference)?bps(reference,aggregateUsd):null;
  const devs=assessable?eligible.map(v=>bps(v.priceUsd,reference)):[];
  const m=median(devs);
  // MAD is zero when most venues quote the reference exactly; fall back to the
  // mean absolute deviation (scaled to the same normal-consistent unit).
  const madRaw=mad(devs),meanAbs=devs.length?devs.reduce((x,d)=>x+Math.abs(d-m),0)/devs.length:0;
  const s=madRaw?madRaw:meanAbs?meanAbs*1.2533/1.4826:0;
  const rows=venues.map(v=>{
    const dev=v.exclusion||!assessable?null:bps(v.priceUsd,reference);
    const z=dev!==null&&s?(dev-m)/(1.4826*s):null;
    const state=v.exclusion?'excluded':!assessable?'unassessed':Math.abs(dev)>=thresholdBps&&v.volume24hUsd>=minVolumeUsd?'dislocated':'aligned';
    return {...v,deviationBps:round(dev,5),robustZ:round(z,4),state};
  }).sort((a,b)=>(Math.abs(b.deviationBps??-1))-(Math.abs(a.deviationBps??-1)));
  const totalVol=eligible.reduce((x,v)=>x+v.volume24hUsd,0);
  const disl=rows.filter(r=>r.state==='dislocated');
  const chainRows=chains.map(c=>({...c,deviationBps:assessable?round(bps(c.priceUsd,reference),5):null}));
  // Segment references obey the same per-venue cap; an infeasible segment has none.
  const byType=t=>{const r=eligible.filter(v=>v.type===t);const w=venueWeights(r);
    return {venues:new Set(r.map(venueKey)).size,markets:r.length,referenceUsd:w.feasible?round(weightedMedian(r.map((v,i)=>({value:v.priceUsd,weight:w.weights[i]}))),8):null,
      reason:w.feasible?null:w.reason,volume24hUsd:round(r.reduce((x,v)=>x+v.volume24hUsd,0))};};
  const cex=byType('cex'),dex=byType('dex');
  const exclusions=Object.entries(venues.filter(v=>v.exclusion).reduce((m,v)=>(m[v.exclusion]=(m[v.exclusion]??0)+1,m),{})).map(([reason,count])=>({reason,count})).sort((a,b)=>b.count-a.count);
  const classes=venues.reduce((m,v)=>(m[v.classification??'heuristic']=(m[v.classification??'heuristic']??0)+1,m),{});
  return {
    referenceUsd:round(reference,10),thresholdBps,minVolumeUsd,
    reference:{method:'venue-capped-volume-weighted-median',capSharePct:REFERENCE.capShare*100,eligible:eligible.length,
      status:assessable?'available':'unavailable',reason:assessable?null:weighting.reason??'no positive reference',
      distinctVenues:weighting.venues,requiredVenues:weighting.required,maxVenueSharePct:weighting.feasible?round(100*Math.max(...Object.values(weighting.venueShares)),6):null,
      aggregateUsd:finite(aggregateUsd)?aggregateUsd:null,agreementBps:round(agreement,5),
      agreement:agreement===null?'unavailable':Math.abs(agreement)<=REFERENCE.agreementBps?'consistent':'reference-disagreement',
      rules:['provider-marked stale or anomalous quotes excluded','USD price and positive 24h volume required','quote at most '+REFERENCE.maxQuoteAgeHours+'h old at observation',
        '24h volume at least $'+REFERENCE.minVolumeUsd.toLocaleString('en-US'),'bid-ask spread at most '+REFERENCE.maxSpreadPct+'% where reported','venue classification must not conflict with the provider exchange record',
        'quote timestamp required, valid and not more than '+REFERENCE.maxFutureSkewMinutes+' minutes in the future',
        'aggregate weight capped at '+REFERENCE.capShare*100+'% per venue identity (all markets of a venue combined)',
        'fewer than '+weighting.required+' distinct eligible venues: no reference (fail closed)']},
    exclusions,classifications:classes,
    summary:{venues:venues.length,eligible:eligible.length,excluded:venues.length-eligible.length,dislocated:disl.length,
      dislocatedVolumeSharePct:assessable&&totalVol?round(100*disl.reduce((x,v)=>x+v.volume24hUsd,0)/totalVol,4):null,
      dispersionP10P90Bps:devs.length?round((quantile(devs,.9)??0)-(quantile(devs,.1)??0),5):null,
      maxAbsDeviationBps:devs.length?round(Math.max(0,...devs.filter(finite).map(Math.abs)),5):null,
      unassessed:rows.filter(r=>r.state==='unassessed').length,
      cexVsDexBps:round(bps(dex.referenceUsd,cex.referenceUsd),5),
      crossChainSpreadBps:!assessable?null:(()=>{const d=chainRows.filter(c=>!c.exclusion).map(c=>c.deviationBps).filter(finite);return d.length>1?round(Math.max(...d)-Math.min(...d),5):null;})(),
      comparableChains:comparableChains.length},
    segments:{cex,dex},venues:rows,chains:chainRows,
    scope:'Reference = weighted median of eligible market USD prices, 24h-volume weights aggregated per venue identity and capped at 25% per venue, checked against the provider aggregate price. Fewer than four distinct eligible venues: no reference and no dislocation states. Robust z uses median absolute deviation. Chains are compared on pools with at least $10,000 reserve. Observed quotes are not executable prices; fees, transfer time and bridge risk are not modelled.'
  };
}

const NETWORKS_PATH='/api/v3/onchain/networks';
const tokenPoolsRe=/^\/api\/v3\/onchain\/networks\/([a-z0-9-]+)\/tokens\/([A-Za-z0-9_-]+)\/pools/;
const pathOf=r=>r.resource.split('?')[0];

export function platformMap(entries){
  const map=new Map();
  for(const e of entries)if(pathOf(e.receipt)===NETWORKS_PATH)for(const n of e.data?.data??[]){const p=n.attributes?.coingecko_asset_platform_id;if(p)map.set(p,n.id);}
  return map;
}
export function crossChainTargets(platforms,map,limit=6){
  const rank=p=>{const i=PRIORITY.indexOf(p);return i<0?PRIORITY.length:i;};
  return Object.entries(platforms??{}).filter(([p,addr])=>map.has(p)&&isAddress(addr)).sort((a,b)=>rank(a[0])-rank(b[0])).slice(0,limit).map(([platform,addr])=>({platform,network:map.get(platform),addr}));
}

export const MIN_POOL_RESERVE_USD=10000;
export function chainFromPools(target,data){
  const lower=target.addr.toLowerCase();
  const pools=(data?.data??[]).map(p=>{
    const a=p.attributes,isBase=(p.relationships?.base_token?.data?.id??'').toLowerCase().endsWith('_'+lower);
    return {pool:a.address,name:a.name,dex:p.relationships?.dex?.data?.id??null,reserveUsd:num(a.reserve_in_usd),volume24hUsd:num(a.volume_usd?.h24),
      priceUsd:num(isBase?a.base_token_price_usd:a.quote_token_price_usd)};
  }).filter(p=>finite(p.priceUsd)&&finite(p.reserveUsd)&&p.reserveUsd>0);
  if(!pools.length)return {missing:{network:target.network,reason:'no pool with reserve'}};
  // Thin pools are observed but excluded from the comparison: a few dollars of
  // reserve can print any price.
  const deep=pools.filter(p=>p.reserveUsd>=MIN_POOL_RESERVE_USD);
  const basis=deep.length?deep:pools;
  const totalRes=basis.reduce((s,p)=>s+p.reserveUsd,0);
  return {chain:{network:target.network,platform:target.platform,token:target.addr,pools:pools.length,qualifyingPools:deep.length,reserveUsd:round(totalRes),
    volume24hUsd:round(basis.reduce((s,p)=>s+(p.volume24hUsd??0),0)),
    priceUsd:round(weightedMedian(basis.map(p=>({value:p.priceUsd,weight:p.reserveUsd}))),10),topPool:[...basis].sort((a,b)=>b.reserveUsd-a.reserveUsd)[0],
    exclusion:deep.length?null:'no pool with reserve ≥ $'+MIN_POOL_RESERVE_USD.toLocaleString('en-US')}};
}

// Pure computation from receipted provider payloads. The live run and the
// evidence recompute path both call this, so a stored seal can be reproduced.
// entries: [{receipt,data}]; venueClass entries carry their own receipts.
export function computeDislocation(entries,{coin,thresholdBps=50,chainLimit=6,venueClass=new Map(),missing:preMissing=[]}){
  const find=suffix=>entries.find(e=>pathOf(e.receipt)==='/api/v3/coins/'+coin+suffix);
  const tick=find('/tickers'),info=find('');
  if(!tick||!info)throw Error('Provider observations incomplete');
  const agg=entries.find(e=>pathOf(e.receipt)==='/api/v3/coins/markets'&&e.receipt.resource.includes('ids='+coin));
  const aggregateUsd=num((agg?.data??[]).find(m=>m.id===coin)?.current_price);
  const venues=venuesFromTickers(tick.data?.tickers,{now:Date.parse(tick.receipt.receivedAt),venueClass});
  const map=platformMap(entries);
  const chains=[],missing=[...preMissing];
  for(const target of crossChainTargets(info.data?.platforms,map,chainLimit)){
    const e=entries.find(x=>{const m=pathOf(x.receipt).match(tokenPoolsRe);return m&&m[1]===target.network&&m[2]===target.addr;});
    if(!e){if(!missing.some(m=>m.network===target.network))missing.push({network:target.network,reason:'not observed'});continue;}
    const r=chainFromPools(target,e.data);
    if(r.chain)chains.push(r.chain);else if(!missing.some(m=>m.network===r.missing.network))missing.push(r.missing);
  }
  const classReceipts=[...new Set([...venueClass.values()].map(v=>v.receipt).filter(Boolean).map(r=>JSON.stringify(r)))].map(s=>JSON.parse(s));
  return seal('dislocation',DISLOCATION_METHOD,{
    coin,name:info.data?.name??coin,symbol:info.data?.symbol??null,categories:info.data?.categories??[],
    observedAt:tick.receipt.receivedAt,
    ...dislocationReport(venues,chains,{thresholdBps,aggregateUsd}),missing
  },[...entries.map(e=>e.receipt),...classReceipts]);
}

export async function fetchDislocation(client,{coin,chainLimit=6}){
  const entries=[];const missing=[];
  const [tick,info,agg]=await Promise.all([
    client.request('/api/v3/coins/'+coin+'/tickers',{order:'volume_desc',depth:true,page:1}),
    client.request('/api/v3/coins/'+coin,{localization:false,tickers:false,community_data:false,developer_data:false,market_data:false}),
    client.request('/api/v3/coins/markets',{vs_currency:'usd',ids:coin}).catch(()=>null)
  ]);
  entries.push(tick,info);if(agg)entries.push(agg);
  if(chainLimit>0)try{
    for(let page=1;page<=6;page++){
      const r=await client.request(NETWORKS_PATH,{page},{ttlMs:86400000});
      entries.push(r);
      if(!r.data?.links?.next||!(r.data?.data??[]).length)break;
    }
    const targets=crossChainTargets(info.data?.platforms,platformMap(entries),chainLimit);
    const results=await Promise.allSettled(targets.map(t=>client.request('/api/v3/onchain/networks/'+t.network+'/tokens/'+t.addr+'/pools',{page:1})));
    results.forEach((r,i)=>{if(r.status==='fulfilled')entries.push(r.value);else missing.push({network:targets[i].network,reason:r.reason?.message});});
  }catch(e){missing.push({network:'*',reason:e.message});}
  return {entries,missing};
}

export async function runDislocation(client,{coin,thresholdBps=50,chainLimit=6,venueClass=new Map()}){
  if(!COIN.test(coin??''))throw Error('invalid coin');
  if(!finite(thresholdBps)||thresholdBps<1||thresholdBps>5000)throw Error('invalid threshold');
  const {entries,missing}=await fetchDislocation(client,{coin,chainLimit});
  return computeDislocation(entries,{coin,thresholdBps,chainLimit,venueClass,missing});
}
