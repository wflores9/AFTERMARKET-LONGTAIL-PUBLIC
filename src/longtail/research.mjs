// Research over the persistent store: history views and evidence recompute.
// Every history result is sealed over its parameters, its input rows and the
// receipts those rows came from, so the same request against the same stored
// observations reproduces the same seal.
import {seal} from './evidence.mjs';
import {fingerprint} from '../intelligence.mjs';
import {HISTORY_METHOD,poolSurvival,developmentCurve,liquidityMigration,dislocationHistory,equityHistory,HORIZONS,tolerance} from './history.mjs';
import {computeObservatory,NETWORKS,OBSERVATORY_METHOD} from './observatory.mjs';
import {computeDislocation,DISLOCATION_METHOD} from './dislocation.mjs';
import {computeEquities,EQUITIES_METHOD} from './equities.mjs';

const HOUR=3600000;
const METHODS={'observatory-history':HISTORY_METHOD,'dislocation-history':HISTORY_METHOD,'equities-history':HISTORY_METHOD,
  observatory:OBSERVATORY_METHOD,dislocation:DISLOCATION_METHOD,equities:EQUITIES_METHOD};
const COIN=/^[a-z0-9-]{1,100}$/;
const isoOk=s=>typeof s==='string'&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString()===s;

// floor: the store's retention cut-off. Rows at or before it are expired and
// never read, whether or not maintenance has deleted them yet. A window that
// reaches behind the floor is clipped and reports the clipping.
export function windowFrom({until,hours},{defaultHours=72,maxHours=168,clock=Date.now,floor=null}={}){
  const u=until===undefined||until===null?new Date(clock()).toISOString():until;
  if(!isoOk(u))throw Error('invalid until (ISO-8601 UTC expected)');
  if(Date.parse(u)>clock()+60000)throw Error('invalid until (future)');
  const h=hours===undefined||hours===null?defaultHours:Number(hours);
  if(!Number.isInteger(h)||h<1||h>maxHours)throw Error('invalid hours');
  const requested=new Date(Date.parse(u)-h*HOUR).toISOString();
  const since=floor&&floor>requested?floor:requested;
  return {until:u,hours:h,since,requestedSince:requested,retentionFloor:floor,clipped:since!==requested};
}
const floorOf=store=>store.cutoffs?store.cutoffs().observation:null;
// Recompute pins the floor that was in force when the analysis was sealed, so a
// moving retention clock alone never changes the seal.
const floorFor=(store,opts)=>opts.pinnedFloor!==undefined?opts.pinnedFloor:floorOf(store);

async function receiptsFor(store,ids){
  const uniq=[...new Set(ids.filter(Boolean))];const out=[];
  for(let i=0;i<uniq.length;i+=90){
    const part=uniq.slice(i,i+90);
    out.push(...await store.all(`SELECT id,resource,sha256,received_at FROM lt_receipts WHERE id IN (${part.map(()=>'?').join(',')})`,part));
  }
  return out.map(r=>({id:r.id,resource:r.resource,sha256:r.sha256,receivedAt:r.received_at})).sort((a,b)=>a.id<b.id?-1:1);
}
const sealHistory=async(store,kind,params,body,rows,receiptIds)=>{
  const receipts=await receiptsFor(store,receiptIds);
  const r=seal(kind,HISTORY_METHOD,{params,inputs:{rows:rows.length,digest:fingerprint(rows),receipts:receipts.length},...body},receipts);
  // Bound the response: the seal still covers every receipt.
  if(r.sources.length>40)r.sources=[...r.sources.slice(0,40),{omitted:r.sources.length-40}];
  return r;
};

export async function observatoryHistory(store,{network='solana',until,hours}={},opts={}){
  if(!NETWORKS[network])throw Error('Unsupported network');
  // Survival needs the full 72h horizon window plus tolerance behind the cohort.
  const floor=floorFor(store,opts);
  const w=windowFrom({until,hours},{defaultHours:96,maxHours:192,...opts,floor});
  const span=HORIZONS.at(-1)*HOUR+tolerance(HORIZONS.at(-1));
  const wanted=new Date(Date.parse(w.until)-Math.max(w.hours*HOUR,span)).toISOString();
  const cohortSince=floor&&floor>wanted?floor:wanted;
  const pools=await store.all('SELECT address,dex,created_at,first_seen_at,tracked FROM lt_pools WHERE network=? AND tracked=1 AND first_seen_at>? AND first_seen_at<=? ORDER BY address',[network,cohortSince,w.until]);
  const obs=await store.all(`SELECT o.address,o.observed_at,o.reserve_usd,o.volume24h_usd,o.trades1h,o.receipt_id FROM lt_pool_obs o JOIN lt_pools p ON p.network=o.network AND p.address=o.address
    WHERE o.network=? AND p.tracked=1 AND p.first_seen_at>? AND p.first_seen_at<=? AND o.observed_at>? AND o.observed_at<=? ORDER BY o.address,o.observed_at`,[network,cohortSince,w.until,cohortSince,w.until]);
  const migration=await store.all(`SELECT hour,dex,SUM(reserve_usd) reserve_usd,COUNT(*) pools FROM (
      SELECT substr(o.observed_at,1,13)||':00:00.000Z' hour,o.address,p.dex dex,MAX(o.observed_at) last,o.reserve_usd reserve_usd FROM lt_pool_obs o JOIN lt_pools p ON p.network=o.network AND p.address=o.address
      WHERE o.network=? AND o.source IN ('new','trending') AND o.observed_at>? AND o.observed_at<=? GROUP BY 1,2) GROUP BY hour,dex ORDER BY hour,dex`,[network,w.since,w.until]);
  const [cov]=await store.all(`SELECT COUNT(*) observations,COUNT(DISTINCT address) pools,MIN(observed_at) first,MAX(observed_at) last FROM lt_pool_obs WHERE network=? AND observed_at>? AND observed_at<=?`,[network,w.since,w.until]);
  const now=Date.parse(w.until);
  const body={network,window:w,coverage:{...cov,observations:Number(cov.observations),pools:Number(cov.pools)},
    survival:poolSurvival(pools,obs,{now}),development:developmentCurve(pools,obs),migration:liquidityMigration(migration.map(r=>({...r,pools:Number(r.pools)}))),
    scope:'Survival cohort: up to 12 of the newest pools per hourly observatory run, refreshed at 1h, 6h, 24h and 72h after first observation. Unobserved horizons are reported, never imputed.'};
  return sealHistory(store,'observatory-history',{network,until:w.until,hours:w.hours,floor,readFrom:cohortSince<w.since?cohortSince:w.since},body,[pools,obs,migration],obs.map(o=>o.receipt_id));
}

export async function dislocationHistoryFor(store,{coin,until,hours,thresholdBps=50}={},opts={}){
  if(!COIN.test(coin??''))throw Error('invalid coin');
  const th=Number(thresholdBps);if(!Number.isFinite(th)||th<1||th>5000)throw Error('invalid threshold');
  const floor=floorFor(store,opts);
  const w=windowFrom({until,hours},{...opts,floor});
  const snaps=await store.all('SELECT * FROM lt_dislocation_snap WHERE coin=? AND observed_at>? AND observed_at<=? ORDER BY observed_at',[coin,w.since,w.until]);
  const venues=await store.all(`SELECT observed_at,venue_id,venue,pair,type,classification,price_usd,volume24h_usd,exclusion,deviation_bps,receipt_id FROM lt_venue_obs
    WHERE coin=? AND observed_at>? AND observed_at<=? ORDER BY venue_id,pair,observed_at`,[coin,w.since,w.until]);
  const body={coin,window:w,...dislocationHistory(snaps,venues,{thresholdBps:th})};
  return sealHistory(store,'dislocation-history',{coin,until:w.until,hours:w.hours,thresholdBps:th,floor,readFrom:w.since},body,[snaps,venues],venues.map(v=>v.receipt_id));
}

export async function equitiesHistory(store,{until,hours}={},opts={}){
  const floor=floorFor(store,opts);
  const w=windowFrom({until,hours},{...opts,floor});
  const rows=await store.all(`SELECT id,observed_at,underlying,share_class,wrapper,price_usd,volume24h_usd,provider_updated_at,receipt_id FROM lt_equity_obs
    WHERE observed_at>? AND observed_at<=? AND volume24h_usd>=1000 ORDER BY id,observed_at`,[w.since,w.until]);
  const body={window:w,...equityHistory(rows)};
  return sealHistory(store,'equities-history',{until:w.until,hours:w.hours,floor,readFrom:w.since},body,rows,rows.map(r=>r.receipt_id));
}

export async function watchlistStatus(store){
  return store.all(`SELECT coin,COUNT(*) snapshots,MIN(observed_at) first,MAX(observed_at) last FROM lt_dislocation_snap WHERE observed_at>? GROUP BY coin ORDER BY coin`,[floorOf(store)??'']);
}

// ---------- evidence recompute ----------
// Re-derive a stored analysis from its receipted inputs and compare seals.
export async function recompute(store,sealId,opts={}){
  if(!/^[0-9a-f]{64}$/.test(sealId??''))throw Error('invalid seal');
  const [a]=await store.all('SELECT * FROM lt_analyses WHERE seal=?',[sealId]);
  if(!a)return {status:'unknown-seal',seal:sealId};
  const floor=floorOf(store);
  if(floor&&a.generated_at<=floor)return {status:'expired',seal:sealId,kind:a.kind,generatedAt:a.generated_at,note:'Analysis and its inputs are past the retention window.'};
  const current=METHODS[a.kind];
  if(current&&a.method!==current)return {status:'method-superseded',seal:sealId,kind:a.kind,method:a.method,currentMethod:current,generatedAt:a.generated_at,
    note:'Sealed under an earlier method version; the current method is not expected to reproduce it.'};
  const params=JSON.parse(a.params);
  const ids=JSON.parse(a.receipt_ids);
  const base={seal:sealId,kind:a.kind,method:a.method,generatedAt:a.generated_at,params,receipts:ids.length};
  if(a.kind.endsWith('-history')){
    const fn={'observatory-history':observatoryHistory,'dislocation-history':dislocationHistoryFor,'equities-history':equitiesHistory}[a.kind];
    if(!fn)return {...base,status:'unsupported'};
    // The sealed window must still lie wholly inside retention.
    if(floor&&params.readFrom&&floor>params.readFrom)return {...base,status:'expired',
      note:'Part of the sealed observation window has passed the retention window; the analysis cannot be re-derived.'};
    const again=await fn(store,params,{...opts,pinnedFloor:params.floor??null});
    return {...base,status:again.seal===sealId?'reproduced':'mismatch',recomputedSeal:again.seal,
      note:again.seal===sealId?'Re-derived from stored observations; identical seal.':'Stored observations in the window changed since sealing (retention or late conflict).'};
  }
  const loaded=[];const unavailable=[];
  for(const id of ids){
    const r=await store.receipt(id);
    if(!r){unavailable.push({id,reason:'receipt removed by retention'});continue;}
    if(!r.payload){unavailable.push({id,reason:r.reason});continue;}
    if(!r.verified){unavailable.push({id,reason:'payload hash mismatch'});continue;}
    loaded.push({receipt:r.receipt,data:r.payload});
  }
  if(unavailable.length)return {...base,status:'not-reproducible',unavailable};
  let again;
  if(a.kind==='observatory')again=computeObservatory(loaded,{network:params.network,missing:params.missing??[]});
  else if(a.kind==='equities')again=computeEquities(loaded);
  else if(a.kind==='dislocation'){
    const isEx=e=>e.receipt.resource.startsWith('/api/v3/exchanges/');
    const venueClass=new Map(loaded.filter(isEx).map(e=>[e.receipt.resource.split('?')[0].slice(18),{centralized:e.data?.centralized,receiptId:e.receipt.id,
      receipt:{id:e.receipt.id,resource:e.receipt.resource,sha256:e.receipt.sha256,receivedAt:e.receipt.receivedAt}}]));
    again=computeDislocation(loaded.filter(e=>!isEx(e)),{coin:params.coin,thresholdBps:params.thresholdBps,chainLimit:params.chainLimit,venueClass,missing:params.missing??[]});
  }else return {...base,status:'unsupported'};
  return {...base,status:again.seal===sealId?'reproduced':'mismatch',recomputedSeal:again.seal,
    note:again.seal===sealId?'Re-derived from decrypted, hash-verified provider payloads; identical seal.':'Recomputed result differs from the stored seal.'};
}

export async function recordHistoryAnalysis(store,result){
  await store.recordAnalysis({seal:result.seal,kind:result.kind,method:result.method,params:result.params,generatedAt:result.generatedAt,receiptIds:[],resultDigest:result.inputs.digest});
}
