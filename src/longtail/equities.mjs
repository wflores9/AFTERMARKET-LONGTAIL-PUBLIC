// Tokenized equities: groups CoinGecko's "Tokenized Stocks" category by
// underlying issuer-independent name and measures cross-wrapper price
// dispersion. No authorized reference price for the underlying listed equity is
// available, so premium/discount to the primary listing is reported as
// unavailable rather than estimated.
import {num,median,hhi,round,finite} from './stats.mjs';
import {seal} from './evidence.mjs';

export const EQUITIES_METHOD='tokenized-equities-v3';
export const CATEGORY='tokenized-stock';
export const MIN_WRAPPER_VOLUME_USD=1000;
// A wrapper more than 20% from the median of its peers usually reflects a
// different share unit or class, not a market dislocation. It stays visible,
// flagged, and is left out of the dispersion statistic.
export const OUTLIER_BPS=2000;

// Wrapper attribution parses provider display names. Order matters: specific
// issuer forms first, generic "Tokenized Stock" forms last.
const WRAPPERS=[
  [/\s*\(bStocks Tokenized Stock\)$/i,()=>'bStocks'],[/\s+bStocks?$/i,()=>'bStocks'],
  [/\s*\(Ondo Tokenized( Stock)?\)$/i,()=>'Ondo'],[/\s+Ondo Tokenized( Stock)?$/i,()=>'Ondo'],
  [/\s+xStocks?$/i,()=>'xStocks'],
  [/\s*•\s*Robinhood Token$/i,()=>'Robinhood'],[/\s*\(Robinhood Tokenized Stock\)$/i,()=>'Robinhood'],
  [/\s+rStock$/i,()=>'Remora rStock'],[/\s*\(rStock\)$/i,()=>'Remora rStock'],
  [/\s+Tokenized Stock\s*\(([^)]+)\)$/i,m=>m[1]],
  [/\s*\(([^)]+?) Tokenized Stock\)$/i,m=>m[1]],
  [/\s*\(([^)]+?) Securities\)$/i,m=>m[1]],
  [/^Backed\s+/i,()=>'Backed'],
  [/\s+Tokenized Stock$/i,()=>'other']
];
const SUFFIX=/\b(inc|incorporated|corp|corporation|co|ltd|plc|pbc|ag|nv|sa|group|holdings|platforms)\b\.?/g;
// Share class / instrument identity. Different classes or instruments of the
// same issuer are distinct securities and are never compared with each other.
const CLASSES=[[/\bclass\s+([abc])\b/i,m=>'class-'+m[1].toLowerCase()],[/\b(preferred|pref)\b/i,()=>'preferred'],[/\bstretch\b/i,()=>'preferred-stretch'],
  [/\bstrike\b/i,()=>'preferred-strike'],[/\bstrife\b/i,()=>'preferred-strife'],[/\bvariable\b/i,()=>'variable'],[/\b(etf|fund|trust)\b/i,()=>'fund']];
export function shareClass(name){for(const [re,f] of CLASSES){const m=name.match(re);if(m)return f(m);}return 'common';}
const stripClass=u=>u.replace(/\bclass\s+[abc]\b/ig,' ');
// Common wrapper unit ratios (one token = k shares). A price ratio within 3% of
// one of these is treated as a unit mismatch, not a market dislocation.
export const UNIT_RATIOS=[2,3,4,5,10,20,25,50,100,1/2,1/3,1/4,1/5,1/10,1/20,1/25,1/50,1/100];
export const UNIT_TOLERANCE=.03;
export function unitRatio(ratio){
  if(!finite(ratio)||ratio<=0)return null;
  for(const k of UNIT_RATIOS)if(Math.abs(ratio/k-1)<=UNIT_TOLERANCE)return k;
  return null;
}
const ALIASES={'microstrategy':'strategy','circle internet':'circle'};

export function classify(name){
  for(const [re,wrapper] of WRAPPERS){const m=name.match(re);if(m)return {underlying:name.replace(re,'').trim(),wrapper:wrapper(m)};}
  return {underlying:name.trim(),wrapper:'unclassified'};
}
const key=u=>{const k=stripClass(u).toLowerCase().replace(/[^a-z0-9 ]/g,' ').replace(SUFFIX,' ').replace(/\s+/g,' ').trim();return ALIASES[k]??k;};

// Freshness and identity rules. A wrapper is compared only when its quote is
// fresh, its issuer (wrapper brand) is recognised, its share class is parsed
// and it is the only token for that issuer, wrapper and class. Wrapper unit
// ratios and corporate actions have no verified source here: comparable
// wrappers are assumed 1:1 and the resulting spread is labelled apparent
// dispersion, never a market dislocation.
export const MAX_QUOTE_AGE_HOURS=6,MAX_FUTURE_SKEW_MINUTES=5;
const UNIDENTIFIED=new Set(['unclassified','other']);
export function quoteFreshness(lastUpdated,now){
  if(lastUpdated===null||lastUpdated===undefined||lastUpdated==='')return 'quote timestamp missing';
  const t=typeof lastUpdated==='string'?Date.parse(lastUpdated):NaN;
  if(!Number.isFinite(t))return 'quote timestamp invalid';
  if(t-now>MAX_FUTURE_SKEW_MINUTES*60000)return 'quote timestamp in the future';
  if(now-t>MAX_QUOTE_AGE_HOURS*3600000)return 'quote older than '+MAX_QUOTE_AGE_HOURS+'h';
  return null;
}
const RATIO_BASIS='No issuer disclosure source is configured: wrapper unit ratio unverified, assumed 1:1 only for wrappers priced within 20% of peers.';
const ACTION_BASIS='No corporate-action source is configured: splits, dividends and other actions are unverified and not adjusted.';

export function equitiesReport(markets,{now}={}){
  if(!Number.isFinite(now))throw Error('invalid observation time');
  const rows=(markets??[]).map(m=>{
    const {underlying,wrapper}=classify(m.name??m.id);
    const cls=shareClass(m.name??m.id);
    return {id:m.id,symbol:m.symbol,name:m.name,underlying,underlyingKey:key(underlying)+'|'+cls,shareClass:cls,wrapper,
      issuer:wrapper,issuerBasis:'wrapper brand parsed from provider display name',
      identity:{underlyingIssuer:underlying,shareClass:cls,wrapperIssuer:wrapper,verification:'parsed-unverified'},
      wrapperRatio:{assumed:null,verified:false,basis:RATIO_BASIS},corporateActions:{state:'unverified',basis:ACTION_BASIS},
      priceUsd:num(m.current_price),marketCapUsd:num(m.market_cap),volume24hUsd:num(m.total_volume),
      change24hPct:num(m.price_change_percentage_24h),lastUpdated:m.last_updated??null};
  });
  // Pre-comparison exclusions, each with an explicit reason.
  for(const r of rows){
    r.exclusion=UNIDENTIFIED.has(r.wrapper)?'issuer unidentified: wrapper brand not recognised in provider name'
      :quoteFreshness(r.lastUpdated,now)
      ??(!finite(r.priceUsd)||r.priceUsd<=0?'no USD price'
      :!finite(r.volume24hUsd)||r.volume24hUsd<MIN_WRAPPER_VOLUME_USD?'untraded (24h volume below $'+MIN_WRAPPER_VOLUME_USD.toLocaleString('en-US')+')':null);
  }
  const dup=new Map();for(const r of rows)if(!r.exclusion){const k=r.underlyingKey+'|'+r.wrapper;dup.set(k,(dup.get(k)??0)+1);}
  for(const r of rows)if(!r.exclusion&&dup.get(r.underlyingKey+'|'+r.wrapper)>1)r.exclusion='ambiguous: several tokens for one issuer, wrapper and share class';
  const groups=new Map();
  for(const r of rows){if(!groups.has(r.underlyingKey))groups.set(r.underlyingKey,[]);groups.get(r.underlyingKey).push(r);}
  const underlyings=[...groups.values()].map(list=>{
    const candidates=list.filter(r=>!r.exclusion);
    const rough=median(candidates.map(r=>r.priceUsd));
    const outliers=rough?candidates.filter(r=>Math.abs(r.priceUsd/rough-1)*10000>OUTLIER_BPS):[];
    const priced=candidates.filter(r=>!outliers.includes(r));
    const base=median(priced.map(r=>r.priceUsd));
    // A divergent wrapper near a standard unit ratio is an unverified unit
    // difference; any other divergence is unexplained. Neither is comparable.
    for(const r of list){
      if(outliers.includes(r)){
        const k=base?unitRatio(r.priceUsd/base):null;
        Object.assign(r,k?{compatibility:'unit-mismatch',unitRatio:k,exclusion:'unit ratio unverified (≈'+round(k,6)+':1 to peers); not comparable without issuer disclosure'}
          :{compatibility:'unexplained-divergence',unitRatio:null,exclusion:'unexplained divergence (more than 20% from peers): possible different instrument'});
        r.wrapperRatio={...r.wrapperRatio,suspected:k??null};
      }else if(priced.includes(r)){Object.assign(r,{compatibility:'compatible',unitRatio:1});r.wrapperRatio={...r.wrapperRatio,assumed:1};}
      else Object.assign(r,{compatibility:/^untraded/.test(r.exclusion)?'untraded':'excluded',unitRatio:null});
    }
    const med=median(priced.map(r=>r.priceUsd));
    const volumes=priced.filter(r=>finite(r.volume24hUsd)&&r.volume24hUsd>0);
    const hi=Math.max(...priced.map(r=>r.priceUsd)),lo=Math.min(...priced.map(r=>r.priceUsd));
    const top=[...list].sort((a,b)=>(b.marketCapUsd??0)-(a.marketCapUsd??0)||(a.id<b.id?-1:1))[0];
    return {underlying:top.underlying,shareClass:top.shareClass,identityKey:top.underlyingKey,
      wrappers:list.length,pricedWrappers:priced.length,excludedWrappers:list.length-priced.length,
      medianPriceUsd:round(med,8),
      dispersionBps:priced.length>1&&med?round((hi-lo)/med*10000,5):null,
      dispersionBasis:'apparent: comparable wrappers assumed 1:1 (unit ratios and corporate actions unverified)',
      interpretation:'apparent cross-wrapper dispersion; not a verified market dislocation',
      marketCapUsd:round(list.reduce((s,r)=>s+(r.marketCapUsd??0),0)),
      volume24hUsd:round(list.reduce((s,r)=>s+(r.volume24hUsd??0),0)),
      volumeHhi:round(hhi(volumes.map(r=>r.volume24hUsd)),4),outliers:outliers.map(r=>r.id),
      premiumToListingBps:null,premiumReason:'No authorized primary-listing equity price source is configured.',
      issues:list.map(r=>({...r,compared:priced.includes(r),flag:r.compatibility==='compatible'?null:r.compatibility==='unit-mismatch'?'unit-mismatch':r.compatibility==='unexplained-divergence'?'unit-or-class-mismatch-suspected':r.compatibility,
        deviationBps:priced.includes(r)&&med?round((r.priceUsd/med-1)*10000,5):null}))};
  }).sort((a,b)=>b.marketCapUsd-a.marketCapUsd||(a.identityKey<b.identityKey?-1:1));
  const multi=underlyings.filter(u=>u.pricedWrappers>1);
  const allIssues=underlyings.flatMap(u=>u.issues);
  return {
    category:CATEGORY,tokens:rows.length,underlyings:underlyings.length,multiWrapper:multi.length,
    wrappers:Object.entries(rows.reduce((m,r)=>(m[r.wrapper]=(m[r.wrapper]??0)+(r.marketCapUsd??0),m),{})).map(([wrapper,cap])=>({wrapper,marketCapUsd:round(cap)})).sort((a,b)=>b.marketCapUsd-a.marketCapUsd||(a.wrapper<b.wrapper?-1:1)),
    medianDispersionBps:round(median(multi.map(u=>u.dispersionBps)),5),
    items:underlyings,
    classes:Object.entries(rows.reduce((m,r)=>(m[r.shareClass]=(m[r.shareClass]??0)+1,m),{})).map(([shareClass,tokens])=>({shareClass,tokens})),
    compatibility:Object.entries(allIssues.reduce((m,i)=>(m[i.compatibility]=(m[i.compatibility]??0)+1,m),{})).map(([state,tokens])=>({state,tokens})),
    exclusions:Object.entries(allIssues.filter(i=>i.exclusion).reduce((m,i)=>(m[i.exclusion]=(m[i.exclusion]??0)+1,m),{})).map(([reason,tokens])=>({reason,tokens})).sort((a,b)=>b.tokens-a.tokens||(a.reason<b.reason?-1:1)),
    rules:['quote timestamp required, valid, at most '+MAX_QUOTE_AGE_HOURS+'h old and not more than '+MAX_FUTURE_SKEW_MINUTES+' minutes in the future',
      'issuer (wrapper brand) must be recognised; unidentified wrappers are excluded','one token per issuer, wrapper and share class; duplicates are ambiguous and excluded',
      'share classes and instrument types are never compared with each other','24h volume at least $'+MIN_WRAPPER_VOLUME_USD.toLocaleString('en-US'),
      'wrappers more than 20% from peers are excluded as unverified unit ratios or unexplained divergences','unit ratios and corporate actions are unverified: dispersion is apparent, never a dislocation'],
    scope:'Apparent cross-wrapper dispersion among fresh, identified tokenized representations of the same issuer and share class. Wrapper unit ratios and corporate actions are not verified (no issuer disclosure source), so dispersion assumes 1:1 for wrappers within 20% of peers and is never reported as a market dislocation. No primary-listing reference price is used; market hours and redemption terms are not modelled.'
  };
}

export function computeEquities(entries){
  const used=entries.filter(e=>e.receipt.resource.split('?')[0]==='/api/v3/coins/markets'&&e.receipt.resource.includes('category='+CATEGORY));
  if(!used.length)throw Error('No provider observations available');
  const observedAt=used.map(e=>e.receipt.receivedAt).sort().at(-1);
  return seal('equities',EQUITIES_METHOD,{observedAt,...equitiesReport(used.flatMap(e=>e.data??[]),{now:Date.parse(observedAt)})},used.map(e=>e.receipt));
}
export async function fetchEquities(client,{pages=2}={}){
  const entries=[];
  for(let page=1;page<=pages;page++){
    const r=await client.request('/api/v3/coins/markets',{vs_currency:'usd',category:CATEGORY,order:'market_cap_desc',per_page:250,page,price_change_percentage:'24h'});
    entries.push(r);
    if((r.data??[]).length<250)break;
  }
  return entries;
}
export async function runEquities(client,opts={}){return computeEquities(await fetchEquities(client,opts));}
