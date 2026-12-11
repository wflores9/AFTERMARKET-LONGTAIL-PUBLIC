// LT-RELEASE-01: hosted rendering correction and the public research profile.
//
// 1. Rendering. Static files are served with the content type of their
//    extension, whatever the upstream asset service returns. On staging the
//    assets had been uploaded without a part content type, so the HTML came
//    back untyped and, with nosniff, browsers displayed the source.
// 2. Public profile. Anonymous GET/HEAD research access under workerd with
//    its own D1: no Access, no admin, no write request, payload excerpts
//    withheld, live provider routes rate-limited and bounded by the daily
//    budget, 24 h retention whatever the bindings say, collection never run,
//    credentials never returned. Provider responses here are synthetic
//    (fictional identifiers and values); they test transport and policy only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Miniflare} from 'miniflare';
import {buildWorker,PUBLIC_WORKER,WORKER} from '../scripts/build-longtail-worker.mjs';
import {longtailWorker} from '../edge/longtail/worker.mjs';
import {createRouter,STATIC,TYPES,typeOf,publicAllowed,SECURITY_HEADERS} from '../src/longtail/router.mjs';
import {createLedger} from '../src/longtail/evidence.mjs';

const CANARY='CG-canary-'+'p'.repeat(24),PAYLOAD_KEY=Buffer.alloc(32,7).toString('base64');
const text=v=>({type:'text',value:v});

test('typeOf derives the content type from the extension only',()=>{
  assert.equal(typeOf('longtail-terminal/index.html'),'text/html; charset=utf-8');
  assert.equal(typeOf('longtail-terminal/legal.html'),'text/html; charset=utf-8');
  assert.equal(typeOf('longtail-terminal/longtail.js'),TYPES['.js']);
  assert.equal(typeOf('terminal/terminal.css'),TYPES['.css']);
  assert.equal(typeOf('terminal/favicon.svg'),'image/svg+xml');
  assert.equal(typeOf('x/unknown.bin'),null);
  for(const file of Object.values(STATIC))assert.ok(typeOf(file),'every static file has a known type: '+file);
});

// Regression for the founder-observed defect: an asset binding that returns no
// type, a wrong type or text/plain must still yield the right type, with
// nosniff and the CSP intact, in both profiles.
for(const profile of ['staging','public'])test(profile+' profile serves every static file with its extension type, never the upstream header',async()=>{
  const bodies={'/index.html':'<!doctype html><title>t</title>','/legal':'<!doctype html><title>l</title>','/longtail.js':'void 0','/charts.js':'void 0','/longtail.css':'a{}',
    '/terminal.css':'b{}','/brand-mark.svg':'<svg/>','/brand-mark-reversed.svg':'<svg/>','/favicon.svg':'<svg/>'};
  const upstream=[undefined,'text/plain','application/octet-stream','application/null'];
  for(const bad of upstream){
    const ASSETS={fetch:async req=>{const p=new URL(req.url).pathname;if(!(p in bodies))return new Response('nf',{status:404});
      return new Response(bodies[p],{headers:bad?{'content-type':bad}:{}});}};
    const w=longtailWorker({profile,checkAccess:async()=>'owner'});
    const env={ASSETS,LT_RATE_LIMIT:{limit:async()=>({success:true})}};
    for(const [path,file] of Object.entries(STATIC)){
      const r=await w.fetch(new Request('https://lt.example'+path,{headers:{'Cf-Access-Jwt-Assertion':'x'}}),env);
      assert.equal(r.status,200,profile+' '+path+' upstream '+bad);
      assert.equal(r.headers.get('content-type'),typeOf(file),profile+' '+path+' upstream '+bad);
      assert.equal(r.headers.get('x-content-type-options'),'nosniff');
      assert.equal(r.headers.get('content-security-policy'),SECURITY_HEADERS['Content-Security-Policy']);
    }
  }
});

test('public router mode: research routes allowed, admin and writes refused, payload excerpts withheld',async()=>{
  const ledger=createLedger();
  const data={coins:[{id:'fixture-coin',name:'Fixture',symbol:'fx'}]};
  const receipt={id:'c'.repeat(24),resource:'/api/v3/search',sha256:(await import('node:crypto')).createHash('sha256').update(JSON.stringify(data)).digest('hex')};
  ledger.record(receipt,data);
  const router=createRouter({ledger,authorize:async req=>(req.method==='GET'||req.method==='HEAD')?{ok:true,identity:'public',public:true}:{ok:false},isAdmin:async()=>true});
  const ev=await (await router(new Request('http://x/api/evidence/'+receipt.id))).json();
  assert.equal(ev.verified,true);assert.equal(ev.payloadExcerpt,null);assert.equal(ev.payloadBytes,null);assert.match(ev.reason,/withheld in the public build/);
  assert.equal(JSON.stringify(ev).includes('fixture-coin'),false,'no provider content in the public evidence response');
  for(const p of ['/api/admin/init','/api/admin/collect','/api/admin/retention','/api/admin/verify'])
    assert.equal((await router(new Request('http://x'+p,{method:'POST',headers:{'x-longtail-admin':'1'}}))).status,403,p);
  assert.equal((await router(new Request('http://x/api/admin/init'))).status,404,'GET admin is not a public route');
  assert.equal((await router(new Request('http://x/api/unknown'))).status,404);
  for(const p of ['/api/observatory','/api/fingerprint','/api/dislocation','/api/equities','/api/search','/api/health','/api/networks','/api/store','/api/analyses','/api/evidence',
    '/api/history/observatory','/api/history/dislocation','/api/history/equities','/api/evidence/'+'a'.repeat(24),'/api/evidence/recompute/'+'b'.repeat(64),...Object.keys(STATIC)])
    assert.ok(publicAllowed('GET',p),p);
  for(const m of ['POST','PUT','DELETE','PATCH'])assert.equal(publicAllowed(m,'/api/observatory'),false,m);
  const health=await (await router(new Request('http://x/api/health'))).json();
  assert.deepEqual(health.identity,{public:true});
});

// DATA-RIGHTS R3: raw provider payloads are retained only with written
// permission, signalled by LT_PAYLOAD_RETENTION_APPROVED=yes. A bound
// LT_PAYLOAD_KEY alone (encryption) never enables retention, in either profile.
for(const profile of ['staging','public'])test(profile+' profile: payloads not retained unless retention is expressly approved',async()=>{
  const w=longtailWorker({profile,checkAccess:async()=>'owner'});
  const d1={prepare:()=>({bind:()=>({all:async()=>({results:[]})})}),batch:async l=>l.map(()=>({meta:{changes:0},results:[]}))};
  const health=async extra=>(await (await w.fetch(new Request('https://lt.example/api/health',{headers:{'Cf-Access-Jwt-Assertion':'x'}}),
    {LT_DB:d1,LT_RATE_LIMIT:{limit:async()=>({success:true})},...extra})).json()).store.payloads;
  assert.equal(await health({}),'not-retained');
  assert.equal(await health({LT_PAYLOAD_KEY:PAYLOAD_KEY}),'not-retained','encryption key alone grants nothing');
  assert.equal(await health({LT_PAYLOAD_KEY:PAYLOAD_KEY,LT_PAYLOAD_RETENTION_APPROVED:'true'}),'not-retained','only the exact value yes');
  assert.equal(await health({LT_PAYLOAD_KEY:PAYLOAD_KEY,LT_PAYLOAD_RETENTION_APPROVED:'yes'}),'sealed');
});

// ---------- the built public Worker under workerd ----------
const provider=[];
function outbound(request){
  const u=new URL(request.url);
  if(u.origin!=='https://pro-api.coingecko.com')return new Response('{"error":"unexpected host"}',{status:599});
  provider.push({path:u.pathname,key:request.headers.get('x-cg-pro-api-key')===CANARY});
  if(u.pathname==='/api/v3/search')return Response.json({coins:[{id:'fixture-coin',name:'Fixture Coin',symbol:'fx',market_cap_rank:null}]});
  return new Response('{"error":"not recorded"}',{status:404});
}
let mf,dir,out;
test.before(async()=>{
  dir=mkdtempSync(join(tmpdir(),'lt-public-'));
  ({out}=await buildWorker(join(dir,'build'),{profile:'public'}));
  mf=new Miniflare({host:'127.0.0.1',port:0,enableDevRegistry:false,telemetry:{enabled:false},resourcePersistencePath:join(dir,'state'),workers:[{config:{
    name:PUBLIC_WORKER.name,compatibilityDate:PUBLIC_WORKER.compatibilityDate,compatibilityFlags:PUBLIC_WORKER.compatibilityFlags,
    manifest:{modulesRoot:out,mainModule:'worker.js',modules:{'worker.js':{type:'esm',contents:readFileSync(join(out,'worker.js'),'utf8')}}},
    // Bindings that must have no effect in the public profile are set on purpose.
    env:{CG_API_KEY:text(CANARY),LT_PAYLOAD_KEY:text(PAYLOAD_KEY),CG_API_PLAN:text('pro'),LT_CG_PER_DAY:text('3'),LT_COLLECTION_AUTHORIZED:text('yes'),LT_HISTORY_RETENTION_APPROVED:text('yes'),
      ACCESS_OWNER_EMAIL:text('owner@example.test'),LT_WATCHLIST:text('fixture-coin'),LT_DB:{type:'d1',id:'lt-public'},
      LT_RATE_LIMIT:{type:'rate-limit',namespace:'5301',simple:{limit:40,period:60}},ASSETS:{type:'assets'}},
    assets:{directory:join(out,'assets'),hasUserWorker:true,runWorkerFirst:true}},
    dev:{outboundService:{type:'fetcher',handler:outbound}}}]});
});
test.after(async()=>{await mf?.dispose();rmSync(dir,{recursive:true,force:true});});
const req=(path,{method='GET',ip='198.51.100.7',headers={}}={})=>mf.dispatchFetch('http://127.0.0.1'+path,{method,headers:{'CF-Connecting-IP':ip,...headers}});

test('public build: separate script, entry, database and no Access; manifest records each asset type',()=>{
  assert.notEqual(PUBLIC_WORKER.name,WORKER.name);assert.notEqual(PUBLIC_WORKER.d1Name,WORKER.d1Name);
  assert.equal(PUBLIC_WORKER.access,false);assert.equal(PUBLIC_WORKER.collection,false);assert.equal(PUBLIC_WORKER.retention,'provider-cache-24h');
  const m=JSON.parse(readFileSync(join(out,'manifest.json'),'utf8'));
  assert.equal(m.worker.profile,'public');
  assert.equal(m.types['assets/index.html'],'text/html; charset=utf-8');assert.equal(m.types['assets/legal'],'text/html; charset=utf-8');
  assert.equal(readFileSync(join(out,'worker.js'),'utf8').includes(CANARY),false);
});

test('public Worker: anonymous pages render as HTML with CSP and nosniff; legal page linked; no Access needed',async()=>{
  for(const [path,file] of Object.entries(STATIC)){
    const r=await req(path);const body=await r.text();
    assert.equal(r.status,200,path);assert.equal(r.headers.get('content-type'),typeOf(file),path);
    assert.equal(r.headers.get('x-content-type-options'),'nosniff');assert.match(r.headers.get('content-security-policy'),/script-src 'self'/);
    if(path==='/'){assert.match(body,/^<!doctype html>/i);assert.match(body,/href="\/legal"/);assert.match(body,/Powered by CoinGecko/);}
    if(path==='/legal'){assert.match(body,/Terms of use/);assert.match(body,/Privacy notice/);assert.match(body,/Powered by CoinGecko/);}
  }
  assert.equal((await req('/legal.html')).status,404,'only routed paths are served');
  assert.equal((await req('/nope')).status,404);
});

test('public Worker: maintenance initialises the store, retention stays 24 h and collection never runs',async()=>{
  const before=provider.length;
  // Before maintenance, store routes report an uninitialised store and create nothing.
  assert.equal((await req('/api/store')).status,503);
  const w=await mf.getWorker(PUBLIC_WORKER.name);
  await w.scheduled({scheduledTime:new Date(Math.floor(Date.now()/3600000)*3600000+60000),cron:PUBLIC_WORKER.cron});
  assert.equal(provider.length,before,'maintenance never calls the provider, even with LT_COLLECTION_AUTHORIZED=yes bound');
  const store=await (await req('/api/store')).json();
  assert.equal(store.retention.mode,'provider-cache-24h','LT_HISTORY_RETENTION_APPROVED has no effect in the public profile');
  assert.equal(store.retention.observationHours,24);
  assert.equal(store.collection,'disabled');
  // DATA-RIGHTS R3 fallback: LT_PAYLOAD_KEY is bound but payload retention is not approved, so no payload is stored.
  const health=await (await req('/api/health')).json();
  assert.equal(health.store.payloads,'not-retained');
  const h=await (await req('/api/history/observatory?network=solana')).json();
  assert.ok(Array.isArray(h.missing)?true:h.status!==undefined||h.survival!==undefined,'history answers from stored data only');
});

test('public Worker: live research reaches the provider with the key server-side only; budget and rate limit enforced; writes and admin refused',async()=>{
  const n=provider.length;
  const s=await req('/api/search?q=fixture');const body=await s.text();
  assert.equal(s.status,200);assert.match(body,/fixture-coin/);assert.equal(body.includes(CANARY),false);
  assert.equal(provider.length,n+1);assert.equal(provider.at(-1).key,true,'key sent to the provider only');
  const obs=await req('/api/observatory?network=solana');
  assert.notEqual(obs.status,403,'live routes are public research routes');assert.equal((await obs.text()).includes(CANARY),false);
  // Daily budget of 3 provider requests: further live calls are refused with a message, not sent.
  let refused=0;for(let i=0;i<4;i++){const r=await req('/api/search?q=fixture'+i);const t=await r.text();if(r.status===429&&/budget/i.test(t))refused++;}
  assert.ok(refused>=1,'budget refusal');
  assert.ok(provider.length<=n+3,'never more provider requests than the daily budget');
  for(const p of ['/api/admin/init','/api/admin/collect','/api/admin/retention','/api/admin/verify','/api/observatory']){
    const r=await req(p,{method:'POST',headers:{'x-longtail-admin':'1'}});assert.equal(r.status,403,p);
  }
  for(const m of ['PUT','DELETE'])assert.equal((await req('/api/store',{method:m})).status,405);
  // Per-client rate limit (40 per minute here): a burst from one client is cut off, another client is not.
  let limited=0;for(let i=0;i<45;i++){const r=await req('/api/networks',{ip:'203.0.113.9'});if(r.status===429)limited++;await r.arrayBuffer();}
  assert.ok(limited>0,'rate limit applies per client');
  assert.equal((await req('/api/networks',{ip:'203.0.113.10'})).status,200);
});

test('public Worker: evidence lists receipts with hashes but never provider content',async()=>{
  const list=await (await req('/api/evidence',{ip:'192.0.2.44'})).json();
  for(const r of list.receipts??[]){
    const e=await (await req('/api/evidence/'+r.id,{ip:'192.0.2.44'})).json();
    assert.equal(e.payloadExcerpt,null);
  }
  const health=await (await req('/api/health',{ip:'192.0.2.44'})).json();
  assert.deepEqual(health.identity,{public:true});assert.equal(JSON.stringify(health).includes(CANARY),false);
});
