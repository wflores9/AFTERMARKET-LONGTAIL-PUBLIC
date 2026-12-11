// Scheduled collection of genuine CoinGecko observations into the store.
// Each task is small (one to eight provider requests, a few batched writes) so
// a Worker cron invocation stays inside free-tier CPU, subrequest and daily
// row limits. Tasks never fabricate or backfill: a failed task is recorded as
// failed and its observations are simply absent.
import {parsePool,computeObservatory,fetchObservatory,NETWORKS} from './observatory.mjs';
import {computeDislocation,fetchDislocation} from './dislocation.mjs';
import {computeEquities,fetchEquities} from './equities.mjs';
import {HORIZONS,tolerance} from './history.mjs';

export const COLLECTOR_VERSION='longtail-collector-v1';
export const DEFAULT_WATCHLIST=['nvidia-xstock','dogwifcoin'];
export const TRACK_PER_RUN=12;      // new pools enrolled in the survival cohort per observatory run
export const MULTI_MAX=30;          // provider limit for pools/multi
export const VENUE_VERIFY_PER_RUN=8;
export const VENUE_REVERIFY_DAYS=30;
const HOUR=3600000,DAY=86400000;
const COIN=/^[a-z0-9-]{1,100}$/,ADDR=/^[A-Za-z0-9_-]{20,90}$/;
const ESTIMATE={observatory:2,tracked:1,dislocation:3,equities:2,venues:VENUE_VERIFY_PER_RUN,retention:0};

export function watchlist(env={}){
  const list=(env.LT_WATCHLIST?String(env.LT_WATCHLIST).split(','):DEFAULT_WATCHLIST).map(s=>s.trim()).filter(Boolean);
  if(!list.length||list.length>6||!list.every(c=>COIN.test(c)))throw Error('invalid LT_WATCHLIST');
  return list;
}

// Task plan for a 15-minute cron slot. Every slot refreshes due tracked pools.
// Retention is not a collection task: the Worker runs it as maintenance every
// hour, independent of provider availability and collection authorization.
export function plan(date,{coins=DEFAULT_WATCHLIST,network='solana'}={}){
  const slot=Math.floor(date.getUTCMinutes()/15),hour=date.getUTCHours();
  const tasks=[{task:'tracked',network}];
  if(slot===0)tasks.unshift({task:'observatory',network});
  if(slot===1){tasks.push({task:'dislocation',coin:coins[0]});tasks.push({task:'venues'});}
  if(slot===2&&coins[1])tasks.push({task:'dislocation',coin:coins[1]});
  if(slot===3){
    if(hour%3===0)tasks.push({task:'equities'});
    else if(coins[2+(hour%Math.max(1,coins.length-2))])tasks.push({task:'dislocation',coin:coins[2+(hour%Math.max(1,coins.length-2))]});
  }
  return tasks;
}

const poolRow=(p,receipt)=>({network:p.network,address:p.address,observed_at:receipt.receivedAt,known_at:receipt.receivedAt,source:p.source,
  price_usd:p.priceUsd,reserve_usd:p.reserveUsd,volume24h_usd:p.volume24hUsd,fdv_usd:p.fdvUsd,buys24h:p.buys24h,sells24h:p.sells24h,
  trades1h:p.trades1h,traders24h:p.traders24h,receipt_id:receipt.id});
const analysisOf=(result,params)=>({seal:result.seal,kind:result.kind,method:result.method,params:result.missing?.length?{...params,missing:result.missing}:params,generatedAt:result.generatedAt,receiptIds:result.sources.map(s=>s.id),resultDigest:result.seal});

// Pools enrolled in the survival cohort whose next horizon window is open and
// not yet observed. Most urgent (window closing soonest) first.
export function duePools(rows,now,limit=MULTI_MAX){
  const pools=new Map();
  for(const r of rows){if(!pools.has(r.address))pools.set(r.address,{address:r.address,first:Date.parse(r.first_seen_at),obs:[]});if(r.observed_at)pools.get(r.address).obs.push(Date.parse(r.observed_at));}
  const due=[];
  for(const p of pools.values()){
    for(const h of HORIZONS){
      const target=p.first+h*HOUR,tol=tolerance(h);
      if(now<target-tol||now>target+tol)continue;
      if(p.obs.some(o=>Math.abs(o-target)<=tol))continue;
      due.push({address:p.address,horizon:h,slack:target+tol-now});break;
    }
  }
  return due.sort((a,b)=>a.slack-b.slack).slice(0,limit);
}

// Venue classifications are provider-derived: only unexpired records count.
export async function venueClassFrom(store){
  const floor=store.cutoffs?store.cutoffs().observation:'';
  const rows=await store.all(`SELECT v.venue_id,v.centralized,v.receipt_id,r.resource,r.sha256,r.received_at FROM lt_venues v JOIN lt_receipts r ON r.id=v.receipt_id
    WHERE v.centralized IS NOT NULL AND v.verified_at>? AND r.received_at>? ORDER BY v.venue_id`,[floor,floor]);
  return new Map(rows.map(r=>[r.venue_id,{centralized:!!r.centralized,receiptId:r.receipt_id,receipt:{id:r.receipt_id,resource:r.resource,sha256:r.sha256,receivedAt:r.received_at}}]));
}

export async function runTask(client,store,spec,{clock=Date.now,origin='local',perDay=5000}={}){
  const startedAt=new Date(clock()).toISOString();
  const run={id:'run-'+startedAt+'-'+spec.task+(spec.coin?'-'+spec.coin:''),kind:spec.task+(spec.coin?':'+spec.coin:''),origin,startedAt};
  try{
    if(ESTIMATE[spec.task]&&!(await store.spendBudget(ESTIMATE[spec.task],perDay)))throw Error('daily provider budget reached');
    const out=await TASKS[spec.task](client,store,spec,clock);
    const saved=out.persist?await store.persistRun({run,...out.persist}):null;
    return {run:run.id,task:run.kind,status:'ok',...(saved??{}),...(out.info??{})};
  }catch(e){
    await store.recordRunFailure(run,e.message).catch(()=>{});
    return {run:run.id,task:run.kind,status:'failed',error:e.message};
  }
}

const TASKS={
  async observatory(client,store,{network='solana'}){
    if(!NETWORKS[network])throw Error('Unsupported network');
    const {entries,missing}=await fetchObservatory(client,{network,pages:[['new',1],['trending',1]]});
    if(!entries.length)throw Error('No provider observations available');
    const result=computeObservatory(entries,{network,missing});
    const pools=[],rows=[];
    for(const e of entries){
      const src=/trending/.test(e.receipt.resource)?'trending':'new';
      (e.data?.data??[]).forEach((raw,i)=>{
        const p=parsePool(raw,network,src,e.receipt.receivedAt);if(!p||!ADDR.test(p.address))return;
        pools.push({network,address:p.address,name:p.name,dex:p.dex,base_token:p.baseToken,created_at:p.createdAt,seen_at:e.receipt.receivedAt,source:src,
          tracked:src==='new'&&i<TRACK_PER_RUN&&/[?&]page=1(&|$)/.test(e.receipt.resource)});
        rows.push(poolRow(p,e.receipt));
      });
    }
    return {persist:{entries,pools,obs:{lt_pool_obs:rows},analyses:[analysisOf(result,{network,pages:'new:1,trending:1'})]},info:{seal:result.seal,pools:rows.length}};
  },

  async tracked(client,store,{network='solana'},clock){
    const now=clock();
    const floor=store.cutoffs?store.cutoffs().observation:'';
    const rows=await store.all(`SELECT p.address,p.first_seen_at,o.observed_at FROM lt_pools p LEFT JOIN lt_pool_obs o ON o.network=p.network AND o.address=p.address AND o.observed_at>?
      WHERE p.network=? AND p.tracked=1 AND p.first_seen_at>? AND p.last_seen_at>?`,[floor,network,new Date(now-(HORIZONS.at(-1)*HOUR+tolerance(HORIZONS.at(-1)))).toISOString(),floor]);
    const due=duePools(rows,now).filter(d=>ADDR.test(d.address));
    if(!due.length)return {info:{due:0}};
    const r=await client.request('/api/v3/onchain/networks/'+network+'/pools/multi/'+due.map(d=>d.address).join(','));
    const obs=[],pools=[];
    for(const raw of r.data?.data??[]){
      const p=parsePool(raw,network,'tracked',r.receipt.receivedAt);if(!p)continue;
      obs.push(poolRow(p,r.receipt));
      pools.push({network,address:p.address,name:p.name,dex:p.dex,base_token:p.baseToken,created_at:p.createdAt,seen_at:r.receipt.receivedAt,source:'tracked',tracked:true});
    }
    return {persist:{entries:[r],pools,obs:{lt_pool_obs:obs}},info:{due:due.length,returned:obs.length}};
  },

  async dislocation(client,store,{coin,thresholdBps=50}){
    if(!COIN.test(coin??''))throw Error('invalid coin');
    const {entries,missing}=await fetchDislocation(client,{coin,chainLimit:0});
    const vc=await venueClassFrom(store);
    const result=computeDislocation(entries,{coin,thresholdBps,chainLimit:0,venueClass:vc,missing});
    const tick=entries.find(e=>e.receipt.resource.startsWith('/api/v3/coins/'+coin+'/tickers'));
    const at=tick.receipt.receivedAt;
    const venueObs=result.venues.map(v=>({coin,observed_at:at,known_at:at,venue_id:v.venueId??'name:'+v.venue,venue:v.venue,pair:v.pair,type:v.type,classification:v.classification,
      price_usd:v.priceUsd,volume24h_usd:v.volume24hUsd,spread_pct:v.spreadPct,quote_at:v.observedAt,exclusion:v.exclusion,deviation_bps:v.deviationBps,receipt_id:tick.receipt.id}));
    const s=result.summary;
    const snap={coin,observed_at:at,reference_usd:result.referenceUsd,aggregate_usd:result.reference.aggregateUsd,reference_agreement_bps:result.reference.agreementBps,
      dispersion_bps:s.dispersionP10P90Bps,max_abs_bps:s.maxAbsDeviationBps,eligible:s.eligible,excluded:s.excluded,dislocated:s.dislocated,cex_vs_dex_bps:s.cexVsDexBps,seal:result.seal};
    return {persist:{entries,obs:{lt_venue_obs:venueObs},snapshots:[snap],analyses:[analysisOf(result,{coin,thresholdBps,chainLimit:0})]},
      info:{seal:result.seal,venues:venueObs.length,reference:result.reference.agreement}};
  },

  async equities(client){
    const entries=await fetchEquities(client);
    const result=computeEquities(entries);
    const rows=[];
    for(const e of entries)for(const m of e.data??[]){
      const issue=result.items.flatMap(u=>u.issues).find(i=>i.id===m.id);
      rows.push({id:m.id,observed_at:e.receipt.receivedAt,known_at:e.receipt.receivedAt,symbol:m.symbol??null,name:m.name??null,underlying:issue?.underlying??null,
        share_class:issue?.shareClass??null,wrapper:issue?.wrapper??null,price_usd:m.current_price??null,market_cap_usd:m.market_cap??null,volume24h_usd:m.total_volume??null,
        provider_updated_at:m.last_updated??null,receipt_id:e.receipt.id});
    }
    return {persist:{entries,obs:{lt_equity_obs:rows},analyses:[analysisOf(result,{pages:entries.length})]},info:{seal:result.seal,tokens:rows.length}};
  },

  // Verify heuristic venue classifications against the provider exchange record.
  async venues(client,store,spec,clock){
    const reverify=new Date(clock()-VENUE_REVERIFY_DAYS*DAY).toISOString(),floor=store.cutoffs?store.cutoffs().observation:'';
    const cutoff=floor>reverify?floor:reverify;
    const ids=(await store.all(`SELECT DISTINCT o.venue_id FROM lt_venue_obs o LEFT JOIN lt_venues v ON v.venue_id=o.venue_id
      WHERE o.venue_id NOT LIKE 'name:%' AND (v.venue_id IS NULL OR v.verified_at<?) ORDER BY o.venue_id LIMIT ?`,[cutoff,VENUE_VERIFY_PER_RUN])).map(r=>r.venue_id).filter(id=>/^[a-z0-9_.-]{1,100}$/.test(id));
    const entries=[],venues=[],failed=[];
    for(const id of ids){
      try{
        const r=await client.request('/api/v3/exchanges/'+id,{},{ttlMs:DAY});
        entries.push(r);
        venues.push({venue_id:id,name:r.data?.name??null,centralized:typeof r.data?.centralized==='boolean'?r.data.centralized:null,verified_at:r.receipt.receivedAt,receipt_id:r.receipt.id});
      }catch(e){
        failed.push({id,reason:e.message});
        // A venue the provider has no exchange record for stays unverified
        // (heuristic classification) and is not retried until re-verification.
        if(e.message==='Provider HTTP 404')venues.push({venue_id:id,name:null,centralized:null,verified_at:new Date(clock()).toISOString(),receipt_id:null});
        if(e.name==='BudgetExceeded')break;
      }
    }
    return {persist:venues.length?{entries,venues}:null,info:{verified:venues.length,failed}};
  },

  async retention(client,store){return {info:{retention:await store.applyRetention()}};}
};

export async function collectSlot(client,store,{date=new Date(),env={},origin='local',clock=Date.now}={}){
  const coins=watchlist(env);
  const perDay=Number(env.LT_CG_PER_DAY??5000);
  const results=[];
  for(const spec of plan(date,{coins}))results.push(await runTask(client,store,spec,{clock,origin,perDay}));
  return results;
}
