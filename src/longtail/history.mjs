// Longitudinal analytics over stored observations. Pure functions: inputs are
// rows read from the store, outputs are measurements with explicit coverage.
// Missing observations are reported as unobserved, never imputed; a pool that
// was not seen is not assumed dead.
import {median,quantile,mad,round,finite} from './stats.mjs';
import {unitRatio,UNIT_RATIOS,quoteFreshness} from './equities.mjs';

export const HISTORY_METHOD='longtail-history-v3';
const HOUR=3600000;
export const HORIZONS=[1,6,24,72];
// Observation window around each horizon: ±20 min at 1h, else ±max(30 min, 10%).
export const tolerance=h=>h<=1?HOUR/3:Math.max(HOUR/2,h*HOUR*.1);
export const ALIVE_RESERVE_USD=1000;
const t=s=>Date.parse(s);

// State of one pool at one horizon after first observation.
export function poolState(pool,obs,h,now){
  const start=t(pool.first_seen_at),target=start+h*HOUR,tol=tolerance(h);
  if(now<target-tol)return {state:'not-mature'};
  const near=obs.filter(o=>Math.abs(t(o.observed_at)-target)<=tol&&t(o.observed_at)<=now).sort((a,b)=>Math.abs(t(a.observed_at)-target)-Math.abs(t(b.observed_at)-target))[0];
  if(!near)return {state:now<=target+tol?'pending':'unobserved'};
  const reserve=finite(near.reserve_usd)?near.reserve_usd:null;
  if(reserve===null)return {state:'unobserved',observedAt:near.observed_at,reason:'reserve not reported'};
  // Missing activity is unknown, never dormant: a reserve above the floor with
  // no reported trade count is alive with unknown activity.
  const trades=finite(near.trades1h)?near.trades1h:null;
  const state=reserve<ALIVE_RESERVE_USD?'depleted':trades===null?'activity-unknown':trades>0?'active':'dormant';
  return {state,observedAt:near.observed_at,reserveUsd:reserve,trades1h:trades};
}

const groupBy=(rows,k)=>{const m=new Map();for(const r of rows){const v=r[k];if(!m.has(v))m.set(v,[]);m.get(v).push(r);}return m;};

export function poolSurvival(pools,obs,{now,horizons=HORIZONS}={}){
  const byPool=groupBy(obs,'address');
  const cohort=pools.filter(p=>p.tracked);
  const table=horizons.map(h=>{
    const counts={active:0,dormant:0,'activity-unknown':0,depleted:0,unobserved:0,pending:0,'not-mature':0};
    const changes=[];
    for(const p of cohort){
      const o=byPool.get(p.address)??[];
      const s=poolState(p,o,h,now);counts[s.state]++;
      const first=o.filter(x=>finite(x.reserve_usd)).sort((a,b)=>t(a.observed_at)-t(b.observed_at))[0];
      if(s.reserveUsd!==undefined&&first&&first.reserve_usd>0&&first.observed_at!==s.observedAt)changes.push((s.reserveUsd/first.reserve_usd-1)*100);
    }
    const alive=counts.active+counts.dormant+counts['activity-unknown'];
    const observed=alive+counts.depleted;
    const activityObserved=counts.active+counts.dormant;
    return {horizonHours:h,toleranceMinutes:round(tolerance(h)/60000,2),cohort:cohort.length,...counts,observed,activityObserved,
      survivalPct:observed?round(100*alive/observed,4):null,
      activePct:activityObserved?round(100*counts.active/activityObserved,4):null,
      denominators:{survival:{numerator:alive,denominator:observed,excluded:{unobserved:counts.unobserved,pending:counts.pending,notMature:counts['not-mature']}},
        active:{numerator:counts.active,denominator:activityObserved,excluded:{activityUnknown:counts['activity-unknown'],depleted:counts.depleted,unobserved:counts.unobserved}}},
      reserveChangePct:{pools:changes.length,p10:round(quantile(changes,.1),4),median:round(median(changes),4),p90:round(quantile(changes,.9),4)}};
  });
  return {cohort:cohort.length,horizons:table,
    definitions:{active:'reserve ≥ $'+ALIVE_RESERVE_USD.toLocaleString('en-US')+' and at least one trade in the last hour',dormant:'reserve ≥ $'+ALIVE_RESERVE_USD.toLocaleString('en-US')+', no trade in the last hour',
      activityUnknown:'reserve ≥ $'+ALIVE_RESERVE_USD.toLocaleString('en-US')+', last-hour trade count not reported: alive, activity unknown',
      depleted:'reserve below $'+ALIVE_RESERVE_USD.toLocaleString('en-US'),unobserved:'no observation inside the horizon window: state unknown, not assumed dead',
      pending:'horizon window still open',notMature:'horizon not yet reached',survival:'(active + dormant + activity unknown) / observed',
      activeShare:'active / (active + dormant): pools whose last-hour activity was reported'}};
}

export const AGE_BUCKETS=[[0,1],[1,3],[3,6],[6,12],[12,24],[24,48],[48,72],[72,168]];
export function developmentCurve(pools,obs){
  const created=new Map(pools.filter(p=>p.tracked).map(p=>[p.address,t(p.created_at??p.first_seen_at)]));
  const rows=obs.filter(o=>created.has(o.address)).map(o=>({...o,age:(t(o.observed_at)-created.get(o.address))/HOUR})).filter(o=>o.age>=0);
  return AGE_BUCKETS.map(([lo,hi])=>{
    const r=rows.filter(o=>o.age>=lo&&o.age<hi);
    return {ageHours:[lo,hi],observations:r.length,pools:new Set(r.map(o=>o.address)).size,
      medianReserveUsd:round(median(r.map(o=>o.reserve_usd))),medianVolume24hUsd:round(median(r.map(o=>o.volume24h_usd))),
      activityObservations:r.filter(o=>finite(o.trades1h)).length,
      activePct:r.some(o=>finite(o.trades1h))?round(100*r.filter(o=>finite(o.trades1h)&&o.trades1h>0).length/r.filter(o=>finite(o.trades1h)).length,4):null};
  });
}

// Reserve share by DEX across hourly snapshots of the observed universe.
// Input rows are pre-aggregated by the store (one latest observation per pool
// per hour): {hour, dex, reserve_usd, pools}.
export function liquidityMigration(rows,{top=5}={}){
  const valid=rows.filter(r=>finite(r.reserve_usd)&&r.reserve_usd>0);
  const totals=new Map();
  for(const r of valid)totals.set(r.dex??'unknown',(totals.get(r.dex??'unknown')??0)+r.reserve_usd);
  const leaders=[...totals.entries()].sort((a,b)=>b[1]-a[1]).slice(0,top).map(([d])=>d);
  const series=[...groupBy(valid,'hour').entries()].sort((a,b)=>a[0]<b[0]?-1:1).map(([hour,list])=>{
    const total=list.reduce((s,r)=>s+r.reserve_usd,0);
    const share=Object.fromEntries(leaders.map(d=>[d,round(100*list.filter(r=>(r.dex??'unknown')===d).reduce((s,r)=>s+r.reserve_usd,0)/total,4)]));
    return {hour,pools:list.reduce((s,r)=>s+Number(r.pools??0),0),totalReserveUsd:round(total),sharePct:share,otherPct:round(100-Object.values(share).reduce((a,b)=>a+(b??0),0),4)};
  });
  return {dexes:leaders,series,scope:'Share of reserve among pools observed in each hour (latest observation per pool per hour). The observed universe changes over time; shares describe observed pools, not the whole network.'};
}

// ---------- dislocation ----------
// AR(1) on a deviation series sampled at roughly regular intervals:
// d_t = phi * d_{t-1} + e. Half-life = ln(0.5)/ln(phi) intervals when 0<phi<1.
export function halfLife(series,{minPoints=6}={}){
  const pts=series.filter(p=>finite(p.v));
  if(pts.length<minPoints)return {halfLifeHours:null,reason:'fewer than '+minPoints+' observations'};
  const gaps=pts.slice(1).map((p,i)=>t(p.at)-t(pts[i].at));
  const step=median(gaps);
  if(!(step>0))return {halfLifeHours:null,reason:'irregular sampling'};
  const pairs=[];
  for(let i=1;i<pts.length;i++)if(Math.abs(gaps[i-1]/step-1)<=.5)pairs.push([pts[i-1].v,pts[i].v]);
  if(pairs.length<minPoints-1)return {halfLifeHours:null,reason:'too few regularly spaced pairs'};
  const sxx=pairs.reduce((s,[x])=>s+x*x,0),sxy=pairs.reduce((s,[x,y])=>s+x*y,0);
  if(!sxx)return {halfLifeHours:null,reason:'no deviation to decay'};
  const phi=sxy/sxx;
  if(!(phi>0&&phi<1))return {phi:round(phi,6),halfLifeHours:null,reason:phi>=1?'no convergence observed (phi ≥ 1)':'oscillating or immediate reversal (phi ≤ 0)'};
  return {phi:round(phi,6),halfLifeHours:round(Math.log(.5)/Math.log(phi)*step/HOUR,4),pairs:pairs.length,stepMinutes:round(step/60000,2)};
}

export function dislocationHistory(snaps,venueObs,{thresholdBps=50,anomalyZ=4,anomalyBps=500}={}){
  const dispersion=snaps.map(s=>({at:s.observed_at,referenceUsd:s.reference_usd,aggregateUsd:s.aggregate_usd,agreementBps:s.reference_agreement_bps,
    dispersionBps:s.dispersion_bps,maxAbsBps:s.max_abs_bps,eligible:s.eligible,excluded:s.excluded,dislocated:s.dislocated,cexVsDexBps:s.cex_vs_dex_bps,seal:s.seal}))
    .sort((a,b)=>t(a.at)-t(b.at));
  const snapTimes=dispersion.map(d=>d.at);
  // Ambiguous markets (ordinal-labelled pairs) have no stable identity and are
  // left out of venue series; they still count in each snapshot's statistics.
  const series=groupBy(venueObs.filter(o=>!/ #\d+$/.test(o.pair)).map(o=>({...o,vk:o.venue_id+' '+o.pair})),'vk');
  const venues=[],anomalies=[];
  for(const [vk,rows] of series){
    rows.sort((a,b)=>t(a.observed_at)-t(b.observed_at));
    const elig=rows.filter(r=>!r.exclusion&&finite(r.deviation_bps));
    const devs=elig.map(r=>r.deviation_bps);
    const m=median(devs),s=mad(devs);
    // Persistence: consecutive snapshots beyond the threshold. A snapshot where
    // the venue was excluded or absent ends a run.
    const seen=new Map(rows.map(r=>[r.observed_at,r]));
    let run=0,longest=0,current=0;
    for(const at of snapTimes){
      const r=seen.get(at);
      if(r&&!r.exclusion&&finite(r.deviation_bps)&&Math.abs(r.deviation_bps)>=thresholdBps){run++;longest=Math.max(longest,run);}else run=0;
    }
    current=run;
    for(const r of elig){
      const z=s?(r.deviation_bps-m)/(1.4826*s):null;
      if((z!==null&&Math.abs(z)>anomalyZ)||Math.abs(r.deviation_bps)>anomalyBps)
        anomalies.push({at:r.observed_at,venue:r.venue,venueId:r.venue_id,pair:r.pair,type:r.type,deviationBps:r.deviation_bps,robustZ:round(z,4),
          trigger:Math.abs(r.deviation_bps)>anomalyBps?'|deviation| > '+anomalyBps+' bps':'robust z > '+anomalyZ,receiptId:r.receipt_id});
    }
    const last=rows.at(-1);
    venues.push({venue:last.venue,venueId:last.venue_id,pair:last.pair,type:last.type,classification:last.classification,
      observations:rows.length,eligibleObservations:elig.length,excludedObservations:rows.length-elig.length,
      lastExclusion:last.exclusion??null,medianDeviationBps:round(m,5),madBps:round(s,5),lastDeviationBps:last.deviation_bps??null,
      longestRunSnapshots:longest,currentRunSnapshots:current,...halfLife(rows.map(r=>({at:r.observed_at,v:r.exclusion?null:r.deviation_bps})))});
  }
  venues.sort((a,b)=>b.eligibleObservations-a.eligibleObservations||Math.abs(b.medianDeviationBps??0)-Math.abs(a.medianDeviationBps??0));
  anomalies.sort((a,b)=>t(b.at)-t(a.at));
  const disp=dispersion.map(d=>d.dispersionBps).filter(finite);
  return {snapshots:dispersion.length,first:snapTimes[0]??null,last:snapTimes.at(-1)??null,thresholdBps,
    summary:{medianDispersionBps:round(median(disp),5),p90DispersionBps:round(quantile(disp,.9),5),
      persistentVenues:venues.filter(v=>v.longestRunSnapshots>=3).length,anomalies:anomalies.length,
      convergingVenues:venues.filter(v=>v.halfLifeHours!==null).length},
    dispersion,venues:venues.slice(0,60),anomalies:anomalies.slice(0,100),
    definitions:{persistence:'consecutive snapshots with |deviation| ≥ threshold; exclusion or absence ends a run',
      convergence:'AR(1) half-life of the venue deviation series over regularly spaced snapshots; null when not estimable',
      anomaly:'robust z (median/MAD of the venue’s own history) above '+anomalyZ+' or |deviation| above '+anomalyBps+' bps'}};
}

// ---------- tokenized equities ----------
// Corporate-action suspicion: a wrapper whose price ratio to its compatible
// peers moves between standard unit ratios across consecutive observations
// (for example 1 → 1/10 after a split that one wrapper reflected and another
// did not). Reported for investigation; never applied as an adjustment.
export function equityHistory(input){
  // Same identity and freshness rules as the point-in-time engine: stale,
  // undated or unidentified wrapper observations never enter a ratio series.
  const excluded={};
  const rows=input.filter(r=>{
    const why=['unclassified','other',null,undefined].includes(r.wrapper)?'issuer unidentified':r.provider_updated_at===undefined?null:quoteFreshness(r.provider_updated_at,Date.parse(r.observed_at));
    if(why)excluded[why]=(excluded[why]??0)+1;
    return !why;
  });
  const times=[...new Set(rows.map(r=>r.observed_at))].sort();
  const groups=groupBy(rows.map(r=>({...r,gk:(r.underlying??'').toLowerCase()+'|'+(r.share_class??'common')})),'gk');
  const events=[],dispersion=[];
  for(const [gk,list] of groups){
    const ids=[...new Set(list.map(r=>r.id))];
    if(ids.length<2)continue;
    const byTime=groupBy(list,'observed_at');
    const ratioSeries=new Map(ids.map(id=>[id,[]]));
    for(const at of times){
      const snap=(byTime.get(at)??[]).filter(r=>finite(r.price_usd)&&r.price_usd>0&&finite(r.volume24h_usd)&&r.volume24h_usd>=1000);
      if(snap.length<2)continue;
      const med=median(snap.map(r=>r.price_usd));
      const close=snap.filter(r=>Math.abs(r.price_usd/med-1)<=.2);
      const base=median(close.map(r=>r.price_usd));
      if(close.length>1)dispersion.push({group:gk,at,wrappers:close.length,dispersionBps:round((Math.max(...close.map(r=>r.price_usd))-Math.min(...close.map(r=>r.price_usd)))/base*10000,5)});
      for(const r of snap){
        const ratio=r.price_usd/base;
        ratioSeries.get(r.id).push({at,ratio,unit:Math.abs(ratio-1)<=.2?1:unitRatio(ratio)});
      }
    }
    for(const [id,ser] of ratioSeries){
      for(let i=1;i<ser.length;i++){
        const a=ser[i-1],b=ser[i];
        if(a.unit&&b.unit&&a.unit!==b.unit)events.push({group:gk,id,from:a.at,to:b.at,unitBefore:round(a.unit,6),unitAfter:round(b.unit,6),
          ratioBefore:round(a.ratio,6),ratioAfter:round(b.ratio,6),interpretation:'corporate-action-suspected',verified:false,note:'Unit ratio shifted between consecutive observations; unverified, verify against issuer disclosures before use. Not a market dislocation.'});
      }
    }
  }
  return {observations:rows.length,excludedObservations:Object.entries(excluded).map(([reason,n])=>({reason,observations:n})),snapshots:times.length,first:times[0]??null,last:times.at(-1)??null,events,
    dispersion:dispersion.slice(-2000),unitRatios:UNIT_RATIOS.map(k=>round(k,6)),
    scope:'Corporate actions are inferred only as suspicions from stored price ratios between wrappers of the same issuer and share class. No adjustment is applied.'};
}

