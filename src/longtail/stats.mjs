// Deterministic research statistics. Inputs are observed values only; nulls
// stay null and gaps are never interpolated.
export const finite=n=>typeof n==='number'&&Number.isFinite(n);
export const num=v=>{if(v===null||v===undefined||v==='')return null;const n=typeof v==='number'?v:Number(v);return Number.isFinite(n)?n:null;};
export function quantile(xs,q){
  const a=xs.filter(finite).sort((x,y)=>x-y);
  if(!a.length)return null;
  const pos=(a.length-1)*q,lo=Math.floor(pos),hi=Math.ceil(pos);
  return a[lo]+(a[hi]-a[lo])*(pos-lo);
}
export const median=xs=>quantile(xs,.5);
export const mean=xs=>{const a=xs.filter(finite);return a.length?a.reduce((s,x)=>s+x,0)/a.length:null;};
export function stdev(xs){
  const a=xs.filter(finite);if(a.length<2)return null;
  const m=mean(a);return Math.sqrt(a.reduce((s,x)=>s+(x-m)**2,0)/(a.length-1));
}
export function moments(xs){
  const a=xs.filter(finite);if(a.length<4)return {skew:null,kurtosis:null};
  const m=mean(a),n=a.length,s2=a.reduce((s,x)=>s+(x-m)**2,0)/n;
  if(s2===0)return {skew:null,kurtosis:null};
  const s3=a.reduce((s,x)=>s+(x-m)**3,0)/n,s4=a.reduce((s,x)=>s+(x-m)**4,0)/n;
  return {skew:s3/s2**1.5,kurtosis:s4/s2**2-3};
}
export function weightedMedian(pairs){
  const a=pairs.filter(p=>finite(p.value)&&finite(p.weight)&&p.weight>0).sort((x,y)=>x.value-y.value);
  const total=a.reduce((s,p)=>s+p.weight,0);if(!total)return null;
  let acc=0;for(const p of a){acc+=p.weight;if(acc>=total/2)return p.value;}
  return a.at(-1).value;
}
export function mad(xs){const m=median(xs);return m===null?null:median(xs.filter(finite).map(x=>Math.abs(x-m)));}
// Herfindahl-Hirschman index on shares (0..1). 1 = fully concentrated.
export function hhi(weights){
  const a=weights.filter(w=>finite(w)&&w>0),t=a.reduce((s,x)=>s+x,0);
  return t?a.reduce((s,x)=>s+(x/t)**2,0):null;
}
export function gini(xs){
  const a=xs.filter(x=>finite(x)&&x>=0).sort((x,y)=>x-y),n=a.length,t=a.reduce((s,x)=>s+x,0);
  if(n<2||!t)return null;
  return a.reduce((s,x,i)=>s+(2*(i+1)-n-1)*x,0)/(n*t);
}
export function maxDrawdown(prices){
  let peak=null,worst=0,at=null;
  for(const p of prices){if(!finite(p.value)||p.value<=0)continue;if(peak===null||p.value>peak.value)peak=p;const dd=p.value/peak.value-1;if(dd<worst){worst=dd;at={peakAt:peak.t,troughAt:p.t};}}
  return peak===null?null:{value:worst,...(at??{})};
}
export function correlation(a,b){
  const n=Math.min(a.length,b.length);if(n<3)return null;
  const ma=mean(a.slice(0,n)),mb=mean(b.slice(0,n));let sab=0,sa=0,sb=0;
  for(let i=0;i<n;i++){const x=a[i]-ma,y=b[i]-mb;sab+=x*y;sa+=x*x;sb+=y*y;}
  return sa&&sb?sab/Math.sqrt(sa*sb):null;
}
export function beta(asset,ref){const n=Math.min(asset.length,ref.length);if(n<3)return null;const mr=mean(ref),ma=mean(asset);let c=0,v=0;for(let i=0;i<n;i++){c+=(asset[i]-ma)*(ref[i]-mr);v+=(ref[i]-mr)**2;}return v?c/v:null;}
export const bps=(x,ref)=>finite(x)&&finite(ref)&&ref>0?(x/ref-1)*10000:null;
export const round=(n,d=6)=>finite(n)?Number(n.toPrecision(d)):null;
