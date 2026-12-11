// LT-02-R02 R02: authorization before initialization, under workerd (Miniflare)
// with its own cold D1 database. Denied and read-only qualification requests
// must cause zero database mutations, zero provider requests and zero budget
// reservations, on an empty database and on an initialized one. The schema is
// created only by an explicitly authorized maintenance operation: the
// scheduled maintenance slot or the owner's POST /api/admin/init.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {generateKeyPairSync,sign,createHash} from 'node:crypto';
import {Miniflare} from 'miniflare';
import {buildWorker,WORKER} from '../scripts/build-longtail-worker.mjs';

const CANARY='CG-canary-'+'q'.repeat(24);
const team='qualification.cloudflareaccess.com',audience='d'.repeat(64),owner='owner@example.test',qualId='fedcba9876543210fedcba9876543210.access';
const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const jwk={...publicKey.export({format:'jwk'}),kid:'lt-init',alg:'RS256',use:'sig'};
const b64=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
const signed=claims=>{const epoch=Math.floor(Date.now()/1000);const msg=b64({alg:'RS256',kid:jwk.kid})+'.'+b64({iss:'https://'+team,aud:[audience],exp:epoch+600,iat:epoch-1,type:'app',...claims});
  return msg+'.'+sign('RSA-SHA256',Buffer.from(msg),privateKey).toString('base64url');};
const ownerJwt=()=>signed({sub:'fixture',email:owner});
const qualJwt=()=>signed({sub:'',common_name:qualId});
const provider=[];
function outbound(request){
  const u=new URL(request.url);
  if(u.href==='https://'+team+'/cdn-cgi/access/certs')return Response.json({keys:[jwk]});
  if(u.origin==='https://pro-api.coingecko.com')provider.push(u.pathname);
  return new Response('{"error":"not recorded"}',{status:404});
}
let mf,dir;
const text=v=>({type:'text',value:v});
test.before(async()=>{
  dir=mkdtempSync(join(tmpdir(),'lt-init-'));
  const {out}=await buildWorker(join(dir,'build'));
  mf=new Miniflare({host:'127.0.0.1',port:0,enableDevRegistry:false,telemetry:{enabled:false},resourcePersistencePath:join(dir,'state'),workers:[{config:{
    name:WORKER.name,compatibilityDate:WORKER.compatibilityDate,compatibilityFlags:WORKER.compatibilityFlags,
    manifest:{modulesRoot:out,mainModule:'worker.js',modules:{'worker.js':{type:'esm',contents:readFileSync(join(out,'worker.js'),'utf8')}}},
    // Collection is not authorized here, as on staging; the provider key is set so any provider attempt would be visible.
    env:{ACCESS_QUAL_CLIENT_ID:text(qualId),ACCESS_TEAM_HOST:text(team),ACCESS_AUD:text(audience),ACCESS_OWNER_EMAIL:text(owner),CG_API_KEY:text(CANARY),
      LT_WATCHLIST:text('nvidia-xstock'),LT_DB:{type:'d1',id:'lt-cold'},LT_RATE_LIMIT:{type:'rate-limit',namespace:'5299',simple:{limit:1000,period:60}},ASSETS:{type:'assets'}},
    assets:{directory:join(out,'assets'),hasUserWorker:true,runWorkerFirst:true}},
    dev:{outboundService:{type:'fetcher',handler:outbound}}}]});
});
test.after(async()=>{await mf?.dispose();rmSync(dir,{recursive:true,force:true});});

// Every schema object and the content of every table, internal tables excluded.
async function digest(db){
  const objects=(await db.prepare("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type,name").all()).results;
  const tables={};
  for(const o of objects.filter(o=>o.type==='table')){
    const rows=(await db.prepare(`SELECT * FROM "${o.name}" ORDER BY rowid`).all()).results;
    tables[o.name]={rows:rows.length,sha256:createHash('sha256').update(JSON.stringify(rows)).digest('hex')};
  }
  return {objects:objects.map(o=>o.type+':'+o.name),schema:createHash('sha256').update(JSON.stringify(objects)).digest('hex'),tables};
}
const req=(path,{method='GET',jwt,admin}={})=>mf.dispatchFetch('http://127.0.0.1'+path,{method,headers:{...(jwt?{'Cf-Access-Jwt-Assertion':jwt}:{}),...(admin?{'x-longtail-admin':'1'}:{})}});
const READS=['/','/longtail.js','/api/health','/api/networks','/api/store','/api/analyses','/api/evidence','/api/history/observatory?network=solana',
  '/api/history/dislocation?coin=nvidia-xstock','/api/history/equities','/api/evidence/'+'a'.repeat(24),'/api/evidence/recompute/'+'b'.repeat(64)];
const LIVE=['/api/observatory?network=solana','/api/equities','/api/dislocation?coin=nvidia-xstock','/api/fingerprint?a=coin:nvidia-xstock','/api/search?q=nvidia'];
const ADMIN=['/api/admin/init','/api/admin/retention','/api/admin/verify','/api/admin/collect'];
async function sweep(){
  const statuses={};
  // Anonymous: every read, live and admin route is refused.
  for(const p of [...READS,...LIVE])statuses['anon GET '+p]=(await req(p)).status;
  for(const p of ADMIN)statuses['anon POST '+p]=(await req(p,{method:'POST',admin:true})).status;
  // A forged assertion is refused like an anonymous request.
  statuses['forged GET /api/store']=(await req('/api/store',{jwt:qualJwt().slice(0,-4)+'AAAA'})).status;
  // Read-only qualification identity: allowlisted reads, refused live and admin routes.
  for(const p of READS){const r=await req(p,{jwt:qualJwt()});statuses['qual GET '+p]=r.status;await r.arrayBuffer();}
  for(const p of LIVE)statuses['qual GET '+p]=(await req(p,{jwt:qualJwt()})).status;
  for(const p of ADMIN)statuses['qual POST '+p]=(await req(p,{method:'POST',jwt:qualJwt(),admin:true})).status;
  return statuses;
}

test('R02 cold database: denied and qualification requests create no table, no row, no provider request, no budget',async()=>{
  const db=await mf.getD1Database('LT_DB',WORKER.name);
  const before=await digest(db);
  assert.deepEqual(before.objects,[],'database starts empty');
  // A single anonymous request, refused, must leave the database untouched.
  assert.equal((await req('/api/health')).status,403);
  assert.deepEqual(await digest(db),before,'anonymous request created no schema or rows');
  const s=await sweep();
  for(const [k,v] of Object.entries(s)){
    if(k.startsWith('anon')||k.startsWith('forged'))assert.equal(v,403,k);
    else if(/^qual (GET \/api\/(observatory|equities|dislocation|fingerprint|search)|POST)/.test(k))assert.equal(v,403,k);
    else if(/^qual GET \/(longtail\.js)?$/.test(k)||/^qual GET \/api\/(health|networks)$/.test(k))assert.equal(v,200,k);
    else assert.equal(v,503,k+' (store not initialised: reported, never created)');
  }
  assert.deepEqual(await digest(db),before,'zero schema objects and zero rows created');
  assert.equal(provider.length,0,'zero provider requests');
  // An owner read does not initialise either.
  const r=await req('/api/store',{jwt:ownerJwt()});assert.equal(r.status,503);assert.match((await r.json()).error,/not initiali[sz]ed/);
  assert.deepEqual(await digest(db),before);
});

test('R02 initialisation happens only through an authorized maintenance operation',async()=>{
  const db=await mf.getD1Database('LT_DB',WORKER.name);
  const empty=await digest(db);
  // The owner without the admin header, or with GET, cannot initialise.
  assert.equal((await req('/api/admin/init',{method:'POST',jwt:ownerJwt()})).status,403);
  assert.equal((await req('/api/admin/init',{jwt:ownerJwt()})).status,404);
  assert.deepEqual(await digest(db),empty);
  const ok=await req('/api/admin/init',{method:'POST',jwt:ownerJwt(),admin:true});
  assert.equal(ok.status,200);const body=await ok.json();assert.equal(body.initialized,true);
  const after=await digest(db);
  assert.ok(after.objects.includes('table:lt_receipts')&&after.objects.includes('table:lt_chain_anchors')&&!after.objects.includes('table:lt_chain_gaps'));
  // store_version, and (LT-02-R07) the released checkpoint marker that a
  // keyless store always carries: sequence 0, no hash.
  assert.equal(after.tables.lt_meta.rows,2);
  const cp=JSON.parse((await db.prepare("SELECT value FROM lt_meta WHERE key='chain_checkpoint'").first()).value);
  assert.deepEqual({state:cp.state,seq:cp.seq,hash:/[0-9a-f]{64}/.test(JSON.stringify(cp))},{state:'released',seq:0,hash:false});
  // Idempotent: a second call changes nothing.
  assert.equal((await (await req('/api/admin/init',{method:'POST',jwt:ownerJwt(),admin:true})).json()).initialized,false);
  assert.deepEqual(await digest(db),after);
  assert.equal(provider.length,0);
});

test('R02 initialized database: denied and qualification requests mutate nothing and reserve no budget',async()=>{
  const db=await mf.getD1Database('LT_DB',WORKER.name);
  const before=await digest(db);assert.ok(before.objects.length>0);
  const s=await sweep();
  for(const [k,v] of Object.entries(s)){
    if(k.startsWith('anon')||k.startsWith('forged'))assert.equal(v,403,k);
    else if(/^qual (GET \/api\/(observatory|equities|dislocation|fingerprint|search)|POST)/.test(k))assert.equal(v,403,k);
    else if(/\/api\/evidence\/a{24}$/.test(k))assert.equal(v,404,k);
    else if(/recompute/.test(k))assert.equal(v,200,k);
    else assert.equal(v,200,k);
  }
  assert.deepEqual(await digest(db),before,'zero mutations, budget ledger included');
  assert.equal(before.tables.lt_budget.rows,0);
  assert.equal(provider.length,0,'zero provider requests');
});

test('R02 scheduled maintenance initialises a cold database without the provider and without collecting',async()=>{
  const dir2=mkdtempSync(join(tmpdir(),'lt-init2-'));
  try{
    const {out}=await buildWorker(join(dir2,'build'));
    const mf2=new Miniflare({host:'127.0.0.1',port:0,enableDevRegistry:false,telemetry:{enabled:false},resourcePersistencePath:join(dir2,'state'),workers:[{config:{
      name:WORKER.name,compatibilityDate:WORKER.compatibilityDate,compatibilityFlags:WORKER.compatibilityFlags,
      manifest:{modulesRoot:out,mainModule:'worker.js',modules:{'worker.js':{type:'esm',contents:readFileSync(join(out,'worker.js'),'utf8')}}},
      env:{ACCESS_TEAM_HOST:text(team),ACCESS_AUD:text(audience),ACCESS_OWNER_EMAIL:text(owner),CG_API_KEY:text(CANARY),LT_DB:{type:'d1',id:'lt-cold-2'}}},
      dev:{outboundService:{type:'fetcher',handler:outbound}}}]});
    try{
      const db=await mf2.getD1Database('LT_DB',WORKER.name);
      const w=await mf2.getWorker(WORKER.name);
      await w.scheduled({scheduledTime:new Date(Date.now()-((Date.now()/60000)%60)*60000+60000),cron:WORKER.cron});
      const d=await digest(db);
      assert.ok(d.objects.includes('table:lt_receipts'),'maintenance slot initialised the schema');
      assert.equal(d.tables.lt_receipts.rows,0);assert.equal(d.tables.lt_runs.rows,0,'no collection run');
      assert.equal(provider.length,0);
    }finally{await mf2.dispose();}
  }finally{rmSync(dir2,{recursive:true,force:true});}
});
