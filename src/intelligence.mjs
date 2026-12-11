import {createHash} from 'node:crypto';
import {lifecycle,METHODOLOGY} from './lifecycle.mjs';
export const INTELLIGENCE_VERSION='market-intelligence-v0.1';
const DAY=86400000,AGES=[1,3,7,14,30],MIN_PEERS=5;
const valid=n=>typeof n==='number'&&Number.isFinite(n)&&n>=0;
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const timestamp=s=>{if(typeof s!=='string'||!Number.isFinite(Date.parse(s))||new Date(s).toISOString()!==s)throw Error('invalid timestamp');return Date.parse(s);};
const canon=v=>Array.isArray(v)?v.map(canon):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canon(v[k])])):v;
export const fingerprint=v=>createHash('sha256').update(JSON.stringify(canon(v))).digest('hex');
const median=a=>{const n=[...a].sort((x,y)=>x-y),m=Math.floor(n.length/2);return n.length===0?null:n.length%2?n[m]:n[m-1]/2+n[m]/2;};
const pct=(n,d)=>d?100*n/d:null;
function visibleHistories(histories,asOf){
 const cutoff=timestamp(asOf),seen=new Set(),result=[];
 for(const h of histories){
  const rows=h.filter(p=>timestamp(p.observedAt)<=cutoff).sort((a,b)=>cmp(a.observedAt,b.observedAt));
  if(!rows.length)continue;
  const l=lifecycle(rows,{asOf,horizonDays:7});
  if(seen.has(l.pool))throw Error('duplicate pool');seen.add(l.pool);result.push(rows);
 }
 return result.sort((a,b)=>cmp(a[0].pool,b[0].pool));
}
export function resilience(history,{asOf,maxGapHours=24}){
 if(!Number.isInteger(maxGapHours)||maxGapHours<1||maxGapHours>168)throw Error('invalid gap');
 const h=visibleHistories([history],asOf)[0]??[];
 if(!h.length)return {state:'no-observations',asOf};
 let peak=null,trough=null,episode=null,episodes=[],last=null,gaps=0,missing=0;
 for(const p of h){
  if(last&&(timestamp(p.observedAt)-timestamp(last.observedAt))/3600000>maxGapHours){
   gaps++;if(episode)episodes.push({...episode,state:'gap-censored',troughUsd:trough?.liquidityUsd??null,troughAt:trough?.observedAt??null});peak=trough=episode=null;
  }
  last=p;
  if(!valid(p.liquidityUsd)){
   missing++;if(episode)episodes.push({...episode,state:'missing-censored',troughUsd:trough?.liquidityUsd??null,troughAt:trough?.observedAt??null});peak=trough=episode=null;continue;
  }
  if(!peak||p.liquidityUsd>peak.liquidityUsd&&!episode)peak=p;
  if(!episode&&peak.liquidityUsd>0&&p.liquidityUsd<=peak.liquidityUsd*.5){
   episode={peakAt:peak.observedAt,peakUsd:peak.liquidityUsd,firstDeclineAt:p.observedAt};trough=p;
  }
  if(episode){
   if(p.liquidityUsd<trough.liquidityUsd)trough=p;
   if(p.liquidityUsd>=episode.peakUsd){episodes.push({...episode,state:'observed-recovery',troughUsd:trough.liquidityUsd,troughAt:trough.observedAt,recoveryAt:p.observedAt,hoursFromDetection:(timestamp(p.observedAt)-timestamp(episode.firstDeclineAt))/3600000});episode=null;peak=p;trough=null;}
  }
 }
 if(episode)episodes.push({...episode,state:'right-censored',troughUsd:trough.liquidityUsd,troughAt:trough.observedAt});
 return {state:'observed',asOf,pool:h[0].pool,maxGapHours,observations:h.length,gaps,missing,episodes,recovered:episodes.filter(e=>e.state==='observed-recovery').length,scope:'Observed reserve recovery to preceding sampled peak; no continuity, causal or safety inference'};
}
export function marketFingerprint(history,{asOf}){
 const h=visibleHistories([history],asOf)[0];
 if(!h)return null;
 const checkpoints=AGES.map(horizonDays=>lifecycle(h,{asOf,horizonDays}));
 const r=resilience(h,{asOf});
 const last=h.at(-1);
 return {pool:h[0].pool,baseMint:h[0].baseMint,quoteMint:h[0].quoteMint,venue:h[0].dex,createdAt:h[0].createdAt,asOf,checkpoints:checkpoints.map(c=>({day:c.horizonDays,mature:c.mature,retentionPct:c.retention,activity:c.activity,observationAt:c.observationAt})),observationCoverage:{count:h.length,liquidityKnown:h.filter(p=>valid(p.liquidityUsd)).length,tradesKnown:h.filter(p=>Number.isSafeInteger(p.trades24h)&&p.trades24h>=0).length,lastAt:last.observedAt},resilience:r,scope:'Multidimensional descriptive profile; no composite rating'};
}
function summary(rows){
 const mature=rows.filter(x=>x.mature),known=mature.filter(x=>x.activity!=='unknown'),active=known.filter(x=>x.activity==='active').length,ret=mature.filter(x=>x.retention!==null).map(x=>x.retention);
 return {pools:rows.length,mature:mature.length,notMature:rows.length-mature.length,active,inactive:known.length-active,unknown:mature.length-known.length,activityCoveragePct:pct(known.length,mature.length),observedActivePct:pct(active,known.length),retentionCoveragePct:pct(ret.length,mature.length),retentionN:ret.length,medianRetentionPct:median(ret)};
}
export function comparableMarkets(histories,{pool,asOf,horizonDays=7}){
 const rows=visibleHistories(histories,asOf).map(h=>lifecycle(h,{asOf,horizonDays}));
 const target=rows.find(x=>x.pool===pool);
 if(!target)return {state:'not-found'};
 const rule={sameVenue:true,sameQuoteMint:true,sameInitialLiquidityBand:true,creationDayDistanceMax:7,minimumMeasuredPeers:MIN_PEERS,excludeSharedMints:true};
 if(target.band==='unknown'||target.dex===null)return {state:'insufficient-target-evidence',rule};
 const targetMints=new Set([target.baseMint,target.quoteMint]);
 // Exclude another pool sharing the non-quote asset; count each peer base mint once,
 // deterministically select the earliest-created pool, breaking ties by pool address.
 const candidates=rows.filter(x=>x.pool!==pool&&x.dex===target.dex&&x.quoteMint===target.quoteMint&&x.band===target.band&&!targetMints.has(x.baseMint)&&x.baseMint!==x.quoteMint&&Math.abs(timestamp(x.createdAt)-timestamp(target.createdAt))<=7*DAY)
 .sort((a,b)=>cmp(a.createdAt,b.createdAt)||cmp(a.pool,b.pool));
 const seen=new Set(),peers=candidates.filter(x=>{if(seen.has(x.baseMint))return false;seen.add(x.baseMint);return true;});
 const stats=summary(peers),measured=peers.filter(x=>x.mature&&x.retention!==null);
 const rank=target.retention!==null&&measured.length>=MIN_PEERS?100*(measured.filter(x=>x.retention<target.retention).length+.5*measured.filter(x=>x.retention===target.retention).length)/measured.length:null;
 return {state:measured.length>=MIN_PEERS?'measured-peer-sample':'insufficient-peer-sample',rule:{...rule,excludeSharedMints:'target base/quote excluded as peer base; unique peer base mint'},horizonDays,target:{pool,retentionPct:target.retention,activity:target.activity},candidatePools:candidates.length,peerPools:peers.map(x=>x.pool),...stats,percentile:rank,scope:'Conditional discovered peer sample; descriptive midrank percentile, not investment quality'};
}
export function observatory(histories,{asOf,horizonDays=7,attributions=[],demo=false}){
 const visible=visibleHistories(histories,asOf);
 const rows=visible.map(h=>lifecycle(h,{asOf,horizonDays}));
 const map=new Map(),conflicts=new Set();
 for(const a of attributions){
  if(!a||typeof a.pool!=='string'||typeof a.launchpad!=='string'||!a.launchpad.trim()||a.launchpad.length>80||typeof a.evidenceId!=='string'||!a.evidenceId.trim()||a.evidenceId.length>256||a.mode!==(demo?'synthetic-demo':'reviewed-attribution')||timestamp(a.observedAt)>timestamp(asOf))continue;
  if(conflicts.has(a.pool))continue;
  const existing=map.get(a.pool);
  if(existing&&existing.launchpad!==a.launchpad){map.delete(a.pool);conflicts.add(a.pool);continue;}
  if(!existing)map.set(a.pool,a);
 }
 const group=(key)=>{const groups=new Map();for(const r of rows){const k=key(r);if(!groups.has(k))groups.set(k,[]);groups.get(k).push(r);}return [...groups].sort(([a],[b])=>cmp(a,b)).map(([name,members])=>({name,...summary(members)}));};
 const attributed=rows.filter(r=>map.has(r.pool));
 return {asOf,horizonDays,discoveredPools:rows.length,byVenue:group(r=>JSON.stringify([r.dex,r.createdAt.slice(0,10),r.quoteMint,r.band])),byLaunchpad:group(r=>JSON.stringify([map.get(r.pool)?.launchpad??null,r.createdAt.slice(0,10),r.quoteMint,r.band])),attributionConflicts:[...conflicts].sort(),attributedPools:attributed.length,attributionCoveragePct:pct(attributed.length,rows.length),attributionEvidence:attributed.map(r=>({pool:r.pool,launchpad:map.get(r.pool).launchpad,evidenceId:map.get(r.pool).evidenceId,observedAt:map.get(r.pool).observedAt})),scope:'Age-aligned pool cohorts stratified by creation day, quote mint and initial band. Unattributed is not a launchpad. No cross-cohort ranking or launch success claims.'};
}
export function intelligence(histories,{asOf,pool=null,horizonDays=7,demo=false,attributions=[]}){
 const rows=visibleHistories(histories,asOf);
 const target=pool===null?null:rows.find(h=>h[0].pool===pool);
 const observationReport=observatory(rows,{asOf,horizonDays,attributions,demo});
 const report={methodology:INTELLIGENCE_VERSION,lifecycleMethodology:METHODOLOGY,datasetMode:demo?'synthetic-demo':'observed',asOf,pool,horizonDays,datasetSha256:fingerprint(rows),attributionSha256:fingerprint(observationReport.attributionEvidence),marketFingerprint:target?marketFingerprint(target,{asOf}):null,comparables:pool===null?null:comparableMarkets(rows,{pool,asOf,horizonDays}),observatory:observationReport};
 return {...report,reportSha256:fingerprint(report)};
}
