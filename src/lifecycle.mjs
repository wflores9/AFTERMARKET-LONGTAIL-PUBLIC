// Descriptive pool-level lifecycle research; no token survival or safety claims.
const DAY=86400000;
export const METHODOLOGY='pool-lifecycle-v0.2';
const valid=n=>typeof n==='number'&&Number.isFinite(n)&&n>=0;
const timestamp=s=>{
  if(typeof s!=='string'||!Number.isFinite(Date.parse(s))||new Date(s).toISOString()!==s)throw Error('Expected canonical UTC timestamp');
  return Date.parse(s);
};
const identity=p=>JSON.stringify([p.network,p.pool,p.baseMint,p.quoteMint,p.dex,p.createdAt]);
const median=xs=>{
  if(!xs.length)return null;
  const sorted=[...xs].sort((a,b)=>a-b),mid=Math.floor(sorted.length/2);
  return sorted.length%2?sorted[mid]:sorted[mid-1]/2+sorted[mid]/2;
};
export function liquidityBand(n){
  if(!valid(n))return 'unknown';
  return n<1000?'under-1k':n<10000?'1k-10k':n<100000?'10k-100k':'100k-plus';
}
export function lifecycle(history,{asOf,horizonDays=7,baselineHours=24,toleranceHours=6}={}){
  const cutoff=timestamp(asOf);
  if(!Number.isInteger(horizonDays)||horizonDays<1||horizonDays>90||!Number.isInteger(baselineHours)||baselineHours<1||baselineHours>24||!Number.isInteger(toleranceHours)||toleranceHours<1||toleranceHours>24)throw Error('Invalid lifecycle windows');
  if(!Array.isArray(history)||!history.length)throw Error('Expected pool history');
  const visible=history.map(p=>({p,t:timestamp(p.observedAt)})).filter(x=>x.t<=cutoff).sort((a,b)=>a.t-b.t);
  if(!visible.length)return null;
  const first=visible[0].p,created=timestamp(first.createdAt),target=created+horizonDays*DAY;
  if(first.network!=='solana'||!first.pool||!first.baseMint||!first.quoteMint||typeof first.dex!=='string'&&first.dex!==null)throw Error('Invalid pool identity');
  const seen=new Set();
  for(const {p,t} of visible){if(identity(p)!==identity(first)||t<created||seen.has(t))throw Error('Inconsistent pool history');seen.add(t);}
  const baseline=visible[0].t<=created+baselineHours*3600000?visible[0]:null;
  const mature=cutoff>=target;
  const end=mature?visible.filter(x=>x.t>=target-toleranceHours*3600000&&x.t<=target).at(-1):null;
  const activity=!end||!valid(end.p.liquidityUsd)||!Number.isSafeInteger(end.p.trades24h)||end.p.trades24h<0?'unknown':end.p.liquidityUsd>=1000&&end.p.trades24h>=1?'active':'inactive';
  let retention=null;
  if(baseline&&end&&end.t>baseline.t&&valid(baseline.p.liquidityUsd)&&baseline.p.liquidityUsd>0&&valid(end.p.liquidityUsd)){
    const value=end.p.liquidityUsd/baseline.p.liquidityUsd*100;
    if(Number.isFinite(value))retention=value;
  }
  return {methodology:METHODOLOGY,pool:first.pool,baseMint:first.baseMint,quoteMint:first.quoteMint,dex:first.dex,createdAt:first.createdAt,firstSeenAt:first.observedAt,asOf,horizonDays,baselineHours,toleranceHours,mature,baselineAt:baseline?.p.observedAt??null,targetAt:new Date(target).toISOString(),observationAt:end?.p.observedAt??null,band:liquidityBand(baseline?.p.liquidityUsd),activity,retention};
}
export function cohortReport(histories,options){
  const rows=histories.map(h=>lifecycle(h,options)).filter(Boolean);
  const ids=new Set(),groups=new Map();
  for(const r of rows){
    if(ids.has(r.pool))throw Error('Duplicate cohort pool');ids.add(r.pool);
    const key=JSON.stringify([r.createdAt.slice(0,10),r.dex,r.quoteMint,r.band]);
    if(!groups.has(key))groups.set(key,[]);groups.get(key).push(r);
  }
  const cohorts=[...groups.entries()].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([key,members])=>{
    const mature=members.filter(r=>r.mature),known=mature.filter(r=>r.activity!=='unknown'),active=known.filter(r=>r.activity==='active').length;
    const ratios=mature.filter(r=>r.retention!==null).map(r=>r.retention);
    return {key:JSON.parse(key),total:members.length,mature:mature.length,notMature:members.length-mature.length,active,inactive:known.length-active,unknown:mature.length-known.length,activityCoveragePct:mature.length?known.length/mature.length*100:null,observedActivePct:known.length?active/known.length*100:null,retentionCoveragePct:mature.length?ratios.length/mature.length*100:null,medianRetentionPct:median(ratios)};
  });
  return {methodology:METHODOLOGY,asOf:options.asOf,horizonDays:options.horizonDays??7,baselineHours:options.baselineHours??24,toleranceHours:options.toleranceHours??6,discoveredPools:rows.length,cohorts};
}
