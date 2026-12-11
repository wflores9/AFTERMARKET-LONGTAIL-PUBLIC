// CoinGecko Pro client for AFTERMARKET Long Tail.
// Server-side only. The API key is read from the process environment, sent
// exclusively in the x-cg-pro-api-key header to the pinned Pro origin, and is
// never returned, logged, cached, or written to evidence receipts.
import {createHash} from 'node:crypto';
import {boundedJSON} from '../provider.mjs';

export const PRO_ORIGIN='https://pro-api.coingecko.com';
export const ATTRIBUTION={name:'CoinGecko',url:'https://www.coingecko.com/en/api',text:'Powered by CoinGecko'};

// Endpoint allowlist: every provider path the product may request. Anything
// else is refused before a request leaves the process.
const ALLOWED=[
  /^\/api\/v3\/key$/,
  /^\/api\/v3\/ping$/,
  /^\/api\/v3\/search$/,
  /^\/api\/v3\/coins\/markets$/,
  /^\/api\/v3\/coins\/[a-z0-9-]{1,100}$/,
  /^\/api\/v3\/coins\/[a-z0-9-]{1,100}\/tickers$/,
  /^\/api\/v3\/coins\/[a-z0-9-]{1,100}\/market_chart$/,
  /^\/api\/v3\/onchain\/networks$/,
  /^\/api\/v3\/onchain\/networks\/[a-z0-9-]{1,40}\/(new_pools|trending_pools)$/,
  /^\/api\/v3\/onchain\/networks\/[a-z0-9-]{1,40}\/pools\/[A-Za-z0-9_-]{20,90}$/,
  /^\/api\/v3\/onchain\/networks\/[a-z0-9-]{1,40}\/pools\/[A-Za-z0-9_-]{20,90}\/ohlcv\/(hour|day)$/,
  /^\/api\/v3\/onchain\/networks\/[a-z0-9-]{1,40}\/tokens\/[A-Za-z0-9_-]{20,90}\/pools$/,
  // Tracked-pool refresh: up to 30 comma-separated pool addresses.
  /^\/api\/v3\/onchain\/networks\/[a-z0-9-]{1,40}\/pools\/multi\/[A-Za-z0-9_-]{20,90}(,[A-Za-z0-9_-]{20,90}){0,29}$/,
  // Venue classification: the provider's exchange record (centralized flag).
  /^\/api\/v3\/exchanges\/[a-z0-9_.-]{1,100}$/
];
export const allowedPath=p=>ALLOWED.some(r=>r.test(p));

const sha256=s=>createHash('sha256').update(s).digest('hex');

export class BudgetExceeded extends Error{constructor(m){super(m);this.name='BudgetExceeded';}}
// Budget admission could not be established (no store, store not initialised,
// or the durable budget write failed): the provider is not called (503).
export class AdmissionUnavailable extends Error{constructor(m){super(m);this.name='AdmissionUnavailable';}}

// Token-bucket per minute plus a hard daily ceiling. Defaults are a small
// fraction of the plan (500 req/min, 500k credits/month) and can only be
// tightened, never raised above the plan, through environment settings.
export function budgetFrom(env={}){
  const num=(k,d,max)=>{const v=env[k]===undefined?d:Number(env[k]);if(!Number.isSafeInteger(v)||v<1||v>max)throw Error('Invalid '+k);return v;};
  return {perMinute:num('LT_CG_PER_MINUTE',60,500),perDay:num('LT_CG_PER_DAY',5000,16000),cacheMs:num('LT_CG_CACHE_MS',60000,3600000)};
}

export function createClient({env=process.env,fetchImpl=fetch,clock=Date.now,ledger}={}){
  const key=env.CG_API_KEY;
  if(typeof key!=='string'||key.length<8)throw Error('CoinGecko Pro key not configured (set CG_API_KEY through protected secret injection)');
  if(env.CG_API_PLAN&&env.CG_API_PLAN!=='pro')throw Error('Long Tail requires CG_API_PLAN=pro');
  const budget=budgetFrom(env);
  const cache=new Map();
  const inflight=new Map();
  const minute=[];let day={start:0,count:0};
  const stats={requests:0,cacheHits:0,failures:0,refused:0};

  function reserve(){
    const now=clock();
    while(minute.length&&now-minute[0]>=60000)minute.shift();
    const d=Math.floor(now/86400000);
    if(day.start!==d)day={start:d,count:0};
    if(minute.length>=budget.perMinute||day.count>=budget.perDay){stats.refused++;throw new BudgetExceeded('Provider request budget reached; retry later');}
    minute.push(now);day.count++;
  }

  async function request(path,params={},{ttlMs=budget.cacheMs,maxBytes=4*1048576}={}){
    if(!allowedPath(path))throw Error('Provider path not allowlisted');
    const url=new URL(path,PRO_ORIGIN);
    if(url.origin!==PRO_ORIGIN||url.pathname!==path)throw Error('Provider path not allowlisted');
    for(const [k,v] of Object.entries(params)){if(v!==undefined&&v!==null)url.searchParams.set(k,String(v));}
    url.searchParams.sort();
    const resource=url.pathname+url.search;
    const now=clock();
    const hit=cache.get(resource);
    if(hit&&now-hit.at<ttlMs){stats.cacheHits++;return {data:hit.data,receipt:{...hit.receipt,cache:'hit'}};}
    if(inflight.has(resource))return inflight.get(resource);
    const run=(async()=>{
      reserve();
      stats.requests++;
      const started=clock();
      let response;
      try{
        response=await fetchImpl(url.toString(),{headers:{accept:'application/json','x-cg-pro-api-key':key},redirect:'manual',signal:AbortSignal.timeout(20000)});
      }catch(e){stats.failures++;throw Error('Provider network failure');}
      // Redirects are never followed (workerd has no redirect:'error'): a 3xx is a failure, so the key cannot travel to another origin.
      if(!response.ok){stats.failures++;try{await response.body?.cancel();}catch{}throw Error('Provider HTTP '+response.status);}
      const data=await boundedJSON(response,maxBytes);
      const body=JSON.stringify(data);
      if(body.includes(key))throw Error('Provider response echoed credential; discarded');
      const receipt={
        id:sha256(resource+'\n'+started+'\n'+body).slice(0,24),
        provider:'coingecko-pro',origin:PRO_ORIGIN,resource,
        requestedAt:new Date(started).toISOString(),receivedAt:new Date(clock()).toISOString(),
        status:response.status,bytes:Buffer.byteLength(body),sha256:sha256(body),cache:'miss',
        attribution:ATTRIBUTION.text
      };
      cache.set(resource,{at:clock(),data,receipt});
      if(cache.size>500)cache.delete(cache.keys().next().value);
      ledger?.record(receipt,data);
      return {data,receipt};
    })();
    inflight.set(resource,run);
    try{return await run;}finally{inflight.delete(resource);}
  }

  return {
    request,
    status:()=>({provider:'coingecko-pro',origin:PRO_ORIGIN,keyConfigured:true,budget:{...budget,usedThisMinute:minute.length,usedToday:day.count},stats:{...stats}})
  };
}
