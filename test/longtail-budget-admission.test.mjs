// LT-RELEASE-01 closure, finding 1: provider budget admission fails closed.
//
// No provider call may leave the Worker unless the durable budget admitted it:
// an initialised D1 store and a successful reservation on the shared daily
// counter. The cases: missing D1 binding, unavailable database, store not
// initialised, failed admission write, invalid limit, exhausted budget and
// concurrent requests. Each must answer 503 (admission cannot be established)
// or 429 (budget exhausted) with zero outbound provider requests.
// Provider responses are synthetic (fictional identifiers); they test policy only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Miniflare} from 'miniflare';
import {buildWorker,PUBLIC_WORKER} from '../scripts/build-longtail-worker.mjs';
import {longtailWorker} from '../edge/longtail/worker.mjs';
import {STORE_VERSION} from '../src/longtail/store.mjs';

const KEY='CG-admission-'+'k'.repeat(20);
const SEARCH={coins:[{id:'fixture-coin',name:'Fixture Coin',symbol:'fx',market_cap_rank:null}]};

// Counts every request that reaches the provider origin.
function providerCounter(){
  const calls=[];
  const fetchImpl=async(url,init)=>{const u=new URL(String(url));
    if(u.origin==='https://pro-api.coingecko.com'){calls.push(u.pathname);return Response.json(SEARCH);}
    return new Response('unexpected host',{status:599});};
  return {calls,fetchImpl};
}
async function withFetch(fetchImpl,fn){const real=globalThis.fetch;globalThis.fetch=fetchImpl;try{return await fn();}finally{globalThis.fetch=real;}}

// A D1 binding double: initialised or not, unavailable, or with a budget write
// that admits, refuses or fails.
function fakeD1({initialized=true,unavailable=false,admission='admit'}={}){
  const down=()=>{throw Error('D1_ERROR: database unavailable');};
  const bound=(sql,params)=>({sql,params,async all(){if(unavailable)down();
    return {results:/store_version/.test(sql)&&initialized?[{value:STORE_VERSION}]:[]};}});
  return {
    budgetWrites:0,
    prepare(sql){return {bind:(...p)=>bound(sql,p)};},
    async batch(list){if(unavailable)down();
      return list.map(s=>{
        if(/lt_budget/.test(s.sql)){this.budgetWrites++;
          if(admission==='fail')throw Error('D1_ERROR: write failed');
          return {meta:{changes:admission==='admit'?1:0},results:[]};}
        return {meta:{changes:0},results:[]};
      });}
  };
}

const worker=longtailWorker({profile:'public'});
const env=extra=>({CG_API_KEY:KEY,CG_API_PLAN:'pro',LT_CG_PER_DAY:'100',LT_RATE_LIMIT:{limit:async()=>({success:true})},...extra});
async function search(e,q='fixture'){
  const {calls,fetchImpl}=providerCounter();
  const r=await withFetch(fetchImpl,()=>worker.fetch(new Request('https://lt.example/api/search?q='+q,{headers:{'CF-Connecting-IP':'192.0.2.1'}}),e));
  const body=await r.json();
  assert.equal(JSON.stringify(body).includes(KEY),false,'no credential in the response');
  return {status:r.status,body,calls:calls.length};
}

test('control: an initialised store with an admitted reservation reaches the provider once',async()=>{
  const d1=fakeD1();
  const r=await search(env({LT_DB:d1}));
  assert.equal(r.status,200);assert.equal(r.calls,1);assert.equal(d1.budgetWrites,1);
});

test('missing D1 binding: 503 and zero provider requests',async()=>{
  const r=await search(env({}));
  assert.equal(r.status,503);assert.match(r.body.error,/budget unavailable|store not configured/i);assert.equal(r.calls,0);
});

test('unavailable database: 503 and zero provider requests',async()=>{
  const r=await search(env({LT_DB:fakeD1({unavailable:true})}));
  assert.equal(r.status,503);assert.equal(r.calls,0);
});

test('store not initialised (initialisation absent or failed): 503, no budget write, zero provider requests',async()=>{
  const d1=fakeD1({initialized:false});
  const r=await search(env({LT_DB:d1}));
  assert.equal(r.status,503);assert.equal(r.calls,0);assert.equal(d1.budgetWrites,0);
});

test('failed budget admission write: 503 and zero provider requests',async()=>{
  const r=await search(env({LT_DB:fakeD1({admission:'fail'})}));
  assert.equal(r.status,503);assert.match(r.body.error,/admission failed/);assert.equal(r.calls,0);
});

test('invalid daily limit: 503, never a provider request',async()=>{
  for(const bad of ['abc','-1','1.5']){
    const r=await search(env({LT_DB:fakeD1(),LT_CG_PER_DAY:bad}));
    assert.equal(r.status,503,bad);assert.equal(r.calls,0,bad);
  }
});

test('exhausted daily budget: 429 and zero provider requests',async()=>{
  const r=await search(env({LT_DB:fakeD1({admission:'refuse'})}));
  assert.equal(r.status,429);assert.match(r.body.error,/budget/i);assert.equal(r.calls,0);
});

// ---------- the built public Worker under workerd with a real D1 ----------
const provider=[];
function outbound(request){
  const u=new URL(request.url);
  if(u.origin!=='https://pro-api.coingecko.com')return new Response('unexpected host',{status:599});
  provider.push(u.pathname+u.search);
  return Response.json(SEARCH);
}
const text=v=>({type:'text',value:v});
let dir,out;const instances=[];
async function start(name,{d1=true,perDay='5'}={}){
  const mf=new Miniflare({host:'127.0.0.1',port:0,enableDevRegistry:false,telemetry:{enabled:false},resourcePersistencePath:join(dir,'state-'+name),workers:[{config:{
    name:PUBLIC_WORKER.name,compatibilityDate:PUBLIC_WORKER.compatibilityDate,compatibilityFlags:PUBLIC_WORKER.compatibilityFlags,
    manifest:{modulesRoot:out,mainModule:'worker.js',modules:{'worker.js':{type:'esm',contents:readFileSync(join(out,'worker.js'),'utf8')}}},
    env:{CG_API_KEY:text(KEY),CG_API_PLAN:text('pro'),LT_CG_PER_DAY:text(perDay),...(d1?{LT_DB:{type:'d1',id:'lt-admission-'+name}}:{}),
      LT_RATE_LIMIT:{type:'rate-limit',namespace:'5399',simple:{limit:1000,period:60}},ASSETS:{type:'assets'}},
    assets:{directory:join(out,'assets'),hasUserWorker:true,runWorkerFirst:true}},
    dev:{outboundService:{type:'fetcher',handler:outbound}}}]});
  instances.push(mf);
  return mf;
}
const get=(mf,path,ip='198.51.100.20')=>mf.dispatchFetch('http://127.0.0.1'+path,{headers:{'CF-Connecting-IP':ip}});
const maintain=async mf=>(await mf.getWorker(PUBLIC_WORKER.name)).scheduled({scheduledTime:new Date(Math.floor(Date.now()/3600000)*3600000+60000),cron:PUBLIC_WORKER.cron});

test.before(async()=>{dir=mkdtempSync(join(tmpdir(),'lt-admission-'));({out}=await buildWorker(join(dir,'build'),{profile:'public'}));});
test.after(async()=>{for(const mf of instances)await mf.dispose();rmSync(dir,{recursive:true,force:true});});

test('workerd: no D1 binding means no provider request, whatever the route',async()=>{
  const mf=await start('nodb',{d1:false});const n=provider.length;
  for(const p of ['/api/search?q=fixture','/api/observatory?network=solana','/api/dislocation?coin=fixture-coin','/api/equities'])
    {const r=await get(mf,p);assert.equal(r.status,503,p);await r.arrayBuffer();}
  assert.equal(provider.length,n,'zero outbound provider requests');
});

test('workerd: before maintenance initialises the store, live routes answer 503 with no provider request',async()=>{
  const mf=await start('uninit');const n=provider.length;
  const r=await get(mf,'/api/search?q=before');assert.equal(r.status,503);await r.arrayBuffer();
  assert.equal(provider.length,n);
});

test('workerd: concurrent requests never exceed the daily budget (5): exactly 5 admitted and sent, the rest 429',async()=>{
  const mf=await start('concurrent',{perDay:'5'});await maintain(mf);
  const n=provider.length;
  const res=await Promise.all(Array.from({length:24},(_,i)=>get(mf,'/api/search?q=c'+i,'198.51.100.'+(i+30))));
  const statuses=await Promise.all(res.map(async r=>{await r.arrayBuffer();return r.status;}));
  assert.equal(statuses.filter(s=>s===200).length,5,statuses.join(','));
  assert.equal(statuses.filter(s=>s===429).length,19,statuses.join(','));
  assert.equal(provider.length-n,5,'outbound provider requests equal admitted reservations');
  const again=await get(mf,'/api/search?q=after');assert.equal(again.status,429);await again.arrayBuffer();
  assert.equal(provider.length-n,5);
});
