// Long Tail Observatory: a cross-section of newly created and trending on-chain
// pools, measured at the moment of observation. Descriptive only: no survival,
// safety or quality rating is inferred.
import {num,median,quantile,hhi,round} from './stats.mjs';
import {liquidityBand} from '../lifecycle.mjs';
import {seal} from './evidence.mjs';

export const NETWORKS={solana:'Solana',eth:'Ethereum',base:'Base',bsc:'BNB Chain',arbitrum:'Arbitrum'};
export const OBSERVATORY_METHOD='longtail-observatory-v2';
export const AGE_BANDS=[['<1h',0,1],['1–6h',1,6],['6–24h',6,24],['1–7d',24,168],['7d+',168,Infinity]];
const HOUR=3600000;

export function parsePool(raw,network,source,observedAt){
  const a=raw?.attributes;if(!a?.address)return null;
  const created=Date.parse(a.pool_created_at??'');
  const tx=a.transactions?.h24??{},tx1=a.transactions?.h1??{};
  const reserve=num(a.reserve_in_usd),vol24=num(a.volume_usd?.h24),fdv=num(a.fdv_usd);
  const buys=num(tx.buys),sells=num(tx.sells);
  // Last-hour activity is known only when the provider reports it: any trade
  // reported proves activity; zero is dormant only when both sides report zero.
  const b1=num(tx1.buys),s1=num(tx1.sells);
  const trades1h=(b1??0)+(s1??0)>0?(b1??0)+(s1??0):b1!==null&&s1!==null?0:null;
  return {
    id:network+':'+a.address,network,address:a.address,name:a.name??null,
    dex:raw.relationships?.dex?.data?.id??null,
    baseToken:raw.relationships?.base_token?.data?.id?.split('_').slice(1).join('_')??null,
    source,createdAt:Number.isFinite(created)?new Date(created).toISOString():null,
    ageHours:Number.isFinite(created)?Math.max(0,(Date.parse(observedAt)-created)/HOUR):null,
    priceUsd:num(a.base_token_price_usd),reserveUsd:reserve,volume24hUsd:vol24,fdvUsd:fdv,
    change1hPct:num(a.price_change_percentage?.h1),change24hPct:num(a.price_change_percentage?.h24),
    buys24h:buys,sells24h:sells,traders24h:num(tx.unique_traders)??null,trades1h,
    // Derived measurements; null whenever an input is missing or zero.
    turnover:reserve&&vol24!==null?vol24/reserve:null,
    buyShare:buys!==null&&sells!==null&&buys+sells>0?buys/(buys+sells):null,
    fdvToLiquidity:reserve&&fdv!==null?fdv/reserve:null,
    liquidityBand:liquidityBand(reserve??NaN)
  };
}

export function observatoryReport(pools,{network,observedAt}){
  const unique=[...new Map(pools.filter(Boolean).map(p=>[p.id,p])).values()];
  const bands=AGE_BANDS.map(([label,lo,hi])=>{
    const rows=unique.filter(p=>p.ageHours!==null&&p.ageHours>=lo&&p.ageHours<hi);
    return {label,pools:rows.length,
      medianReserveUsd:round(median(rows.map(p=>p.reserveUsd))),
      medianTurnover:round(median(rows.map(p=>p.turnover))),
      activityObserved:rows.filter(p=>p.trades1h!==null).length,activityUnknown:rows.filter(p=>p.trades1h===null).length,
      activeLastHourPct:rows.some(p=>p.trades1h!==null)?round(100*rows.filter(p=>p.trades1h>0).length/rows.filter(p=>p.trades1h!==null).length,4):null,
      medianBuyShare:round(median(rows.map(p=>p.buyShare)))};
  });
  const byDex=new Map();
  for(const p of unique){if(p.reserveUsd===null)continue;byDex.set(p.dex,(byDex.get(p.dex)??0)+p.reserveUsd);}
  const dexes=[...byDex.entries()].sort((a,b)=>b[1]-a[1]);
  const totalReserve=dexes.reduce((s,[,v])=>s+v,0);
  const reserves=unique.map(p=>p.reserveUsd);
  return {
    network,networkName:NETWORKS[network],observedAt,
    universe:{pools:unique.length,newPools:unique.filter(p=>p.source==='new').length,trendingPools:unique.filter(p=>p.source==='trending').length,
      reserveKnown:reserves.filter(r=>r!==null).length,totalReserveUsd:round(totalReserve)},
    liquidity:{p10:round(quantile(reserves,.1)),p50:round(quantile(reserves,.5)),p90:round(quantile(reserves,.9)),
      bands:['under-1k','1k-10k','10k-100k','100k-plus','unknown'].map(b=>({band:b,pools:unique.filter(p=>p.liquidityBand===b).length}))},
    ageBands:bands,
    venues:{hhi:round(hhi(dexes.map(([,v])=>v))),top:dexes.slice(0,6).map(([dex,v])=>({dex,reserveUsd:round(v),sharePct:round(100*v/totalReserve,4)}))},
    pools:unique.sort((a,b)=>(b.reserveUsd??-1)-(a.reserveUsd??-1)),
    scope:'Point-in-time cross-section of provider-listed new and trending pools. Turnover = 24h volume / reserve. No survival, safety or quality inference.'
  };
}

const sourceOf=r=>/\/trending_pools/.test(r.resource)?'trending':/\/new_pools/.test(r.resource)?'new':/\/pools\/multi\//.test(r.resource)?'tracked':null;

// Pure computation from receipted payloads (live runs and evidence recompute).
export function computeObservatory(entries,{network,missing=[]}){
  if(!NETWORKS[network])throw Error('Unsupported network');
  const used=entries.filter(e=>sourceOf(e.receipt)==='new'||sourceOf(e.receipt)==='trending');
  if(!used.length)throw Error('No provider observations available');
  const pools=used.flatMap(e=>(e.data?.data??[]).map(raw=>parsePool(raw,network,sourceOf(e.receipt),e.receipt.receivedAt)));
  // Observation time is the latest receipt time, so a recompute reproduces it.
  const observedAt=used.map(e=>e.receipt.receivedAt).sort().at(-1);
  return seal('observatory',OBSERVATORY_METHOD,{...observatoryReport(pools,{network,observedAt}),missing},used.map(e=>e.receipt));
}

export async function fetchObservatory(client,{network='solana',pages=[['new',1],['new',2],['trending',1]]}={}){
  if(!NETWORKS[network])throw Error('Unsupported network');
  const base='/api/v3/onchain/networks/'+network;
  const settled=await Promise.allSettled(pages.map(([kind,page])=>client.request(base+'/'+kind+'_pools',{page})));
  const entries=[],missing=[];
  settled.forEach((s,i)=>{
    if(s.status!=='fulfilled'){missing.push({resource:base+'/'+pages[i][0]+'_pools?page='+pages[i][1],reason:s.reason?.message??'unavailable'});return;}
    entries.push(s.value);
  });
  return {entries,missing};
}

export async function runObservatory(client,{network='solana'}={}){
  const {entries,missing}=await fetchObservatory(client,{network});
  return computeObservatory(entries,{network,missing});
}
