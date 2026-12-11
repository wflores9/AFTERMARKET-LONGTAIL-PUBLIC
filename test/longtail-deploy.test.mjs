import {spawnSync} from 'node:child_process';
// LT-RELEASE-01 rendering root cause: assets uploaded without a part content
// type are served untyped. The deploy script must type every part from the
// build manifest, refuse any other script, and never set or print secrets.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildWorker,PUBLIC_WORKER,WORKER} from '../scripts/build-longtail-worker.mjs';
import {deploy,deploymentPlan,uploadForm,bindingsFor} from '../scripts/deploy-longtail-worker.mjs';
import {STATIC,typeOf} from '../src/longtail/router.mjs';

// Identifiers in the shape Cloudflare returns (UUIDs).
const DEP0='00000000-0000-4000-8000-0000000000d0',VER0='00000000-0000-4000-8000-0000000000a0';
const DEP1='00000000-0000-4000-8000-0000000000d1',VER1='00000000-0000-4000-8000-0000000000a1';
const dep=(id,ver,at,extra={})=>({id,source:'api',strategy:'percentage',created_on:at,versions:[{version_id:ver,percentage:100}],...extra});
let dir,pub,stg;
test.before(async()=>{dir=mkdtempSync(join(tmpdir(),'lt-deploy-'));pub=(await buildWorker(join(dir,'p'),{profile:'public'})).out;stg=(await buildWorker(join(dir,'s'))).out;});
test.after(()=>rmSync(dir,{recursive:true,force:true}));

test('plan: every served asset has the type of its routed file, verified against the build hashes',()=>{
  const plan=deploymentPlan(pub,{profile:'public'});
  const byPath=Object.fromEntries(plan.assets.map(a=>[a.path,a.type]));
  assert.equal(byPath['/index.html'],'text/html; charset=utf-8');
  assert.equal(byPath['/legal'],'text/html; charset=utf-8');
  for(const file of Object.values(STATIC)){const name=file.endsWith('index.html')?'/index.html':file.endsWith('legal.html')?'/legal':'/'+file.split('/').pop();
    assert.equal(byPath[name],typeOf(file),name);}
  assert.throws(()=>deploymentPlan(pub,{profile:'staging'}),/not the staging profile/);
  writeFileSync(join(pub,'assets','longtail.css'),'tampered');
  assert.throws(()=>deploymentPlan(pub,{profile:'public'}),/changed after the build/);
});

test('upload form: one typed part per file, base64 content',async()=>{
  const plan=deploymentPlan(stg,{profile:'staging'});
  const form=uploadForm(plan.assets);
  for(const a of plan.assets){const part=form.get(a.hash);assert.equal(part.type,a.type,a.path);assert.equal(await part.text(),a.bytes.toString('base64'));}
});

test('bindings: new public script gets its own D1, rate limit and plain settings; staging reuses non-secret bindings',()=>{
  const plan=deploymentPlan(stg,{profile:'staging'});
  const existing=[{type:'secret_text',name:'CG_API_KEY'},{type:'plain_text',name:'ACCESS_AUD',text:'a'},{type:'d1',name:'LT_DB',id:'x'}];
  assert.deepEqual(bindingsFor(plan,{existing}),existing.slice(1));
  const pplan={worker:PUBLIC_WORKER};
  assert.throws(()=>bindingsFor(pplan,{}),/required/);
  const b=bindingsFor(pplan,{d1:'db',rateLimitNamespace:5401});
  assert.deepEqual(b.find(x=>x.name==='LT_RATE_LIMIT'),{type:'ratelimit',name:'LT_RATE_LIMIT',namespace_id:'5401',simple:{limit:60,period:60}});
  assert.ok(!b.some(x=>x.type==='secret_text'||/ACCESS/.test(x.name)),'no secrets and no Access settings on the public script');
});

test('deploy: refuses without the exact script confirmation; sends typed parts, keeps secrets, reports missing ones',async()=>{
  const fresh=(await buildWorker(join(dir,'p2'),{profile:'public'})).out;
  const calls=[];const TOKEN='t'.repeat(40);let deps=0;
  const fetch=async(url,init)=>{
    const u=new URL(url);calls.push({method:init.method,path:u.pathname+u.search,auth:init.headers.Authorization,body:init.body});
    const ok=r=>new Response(JSON.stringify({success:true,result:r}),{headers:{'content-type':'application/json'}});
    if(u.pathname.endsWith('/assets-upload-session'))return ok({jwt:'upload-jwt',buckets:[Object.values(JSON.parse(init.body).manifest).map(m=>m.hash)]});
    if(u.pathname.endsWith('/assets/upload'))return ok({jwt:'completion-jwt'});
    if(u.pathname.endsWith('/secrets'))return ok([{name:'CG_API_KEY',type:'secret_text'}]);
    if(u.pathname.endsWith('/schedules'))return ok({schedules:JSON.parse(init.body)});
    if(u.pathname.endsWith('/deployments'))return deps++===0?new Response(JSON.stringify({success:false,errors:[{code:10007,message:'This Worker does not exist'}]}),{status:404})
      :ok({deployments:[{id:DEP1,source:'api',strategy:'percentage',created_on:'2026-12-10T12:00:00Z',versions:[{version_id:VER1,percentage:100}]}]});
    return ok({id:PUBLIC_WORKER.name,etag:'e1',has_assets:true});
  };
  const args={build:fresh,profile:'public',accountId:'acct',token:TOKEN,d1:'db',rateLimitNamespace:5401,fetch};
  await assert.rejects(deploy({...args,confirm:WORKER.name}),/refused/);
  await assert.rejects(deploy({...args,confirm:'example-production-e'}),/refused/);
  assert.equal(calls.length,0,'nothing sent before confirmation');
  const r=await deploy({...args,confirm:PUBLIC_WORKER.name});
  assert.ok(calls.every(c=>c.path.startsWith('/client/v4/accounts/acct/workers/')),'only this account and Workers endpoints');
  assert.ok(calls.filter(c=>/\/workers\/scripts\//.test(c.path)).every(c=>c.path.includes('/scripts/'+PUBLIC_WORKER.name)),'only the profile script');
  const upload=calls.find(c=>c.path.includes('/assets/upload'));
  assert.equal(upload.auth,'Bearer upload-jwt');
  const types=[...upload.body.values()].map(p=>p.type);
  assert.ok(types.length===Object.keys(STATIC).length&&types.every(t=>t&&t!=='application/octet-stream'),types.join(','));
  const put=calls.find(c=>c.method==='PUT'&&c.path.endsWith('/scripts/'+PUBLIC_WORKER.name));
  const meta=JSON.parse(await put.body.get('metadata').text());
  assert.equal(meta.assets.jwt,'completion-jwt');assert.deepEqual(meta.assets.config,{run_worker_first:true});
  assert.deepEqual(meta.keep_bindings,['secret_text']);
  assert.equal(JSON.stringify(meta).includes(TOKEN),false);
  assert.deepEqual(r.missingSecrets,[],'public profile needs only CG_API_KEY: payloads are not retained');
  assert.equal(JSON.stringify(r).includes(TOKEN),false);
  assert.equal(r.assets.find(a=>a.path==='/index.html').type,'text/html; charset=utf-8');
  assert.equal(r.outcome,'deployed');assert.equal(r.firstDeployment,true);
});

// ---------- LT-RELEASE-01 closure, finding 2: deployment transport ----------
// Every profile's metadata is validated before any remote call; both profiles
// return a usable result; a failure part-way reports whether state changed.
import {validateProfile,DeployError} from '../scripts/deploy-longtail-worker.mjs';
import {PROFILE_WORKERS} from '../scripts/build-longtail-worker.mjs';

const ACCT='acct',TOK='k'.repeat(40);
const reply=r=>new Response(JSON.stringify({success:true,result:r}),{headers:{'content-type':'application/json'}});
const refuse=m=>new Response(JSON.stringify({success:false,errors:[{message:m}]}),{status:400,headers:{'content-type':'application/json'}});
// A mocked Cloudflare API: every call is recorded; `failAt` makes one step fail.
// how: 'api' (definitive 400 JSON rejection), 'transport' (no response), '502json'
// (gateway JSON error), '502html' (non-JSON gateway page), '200text' (2xx non-JSON),
// 'interrupted' (headers then a broken body), 'malformed' (2xx success with a malformed result).
const FAIL={
  api:s=>refuse('simulated '+s+' failure'),
  transport:()=>{throw Error('socket hang up');},
  '502json':()=>new Response(JSON.stringify({success:false,errors:[{code:10013,message:'bad gateway'}]}),{status:502,headers:{'content-type':'application/json'}}),
  '502html':()=>new Response('<html><body>502 Bad Gateway</body></html>',{status:502,headers:{'content-type':'text/html'}}),
  '200text':()=>new Response('ok',{status:200}),
  interrupted:()=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('{"success":tr'));c.error(Error('connection reset'));}}),{status:200}),
  malformed:()=>reply({unexpected:true}),
};
function cloudflare({failAt=null,how='api',secrets=null,staging=true,firstDeploy=false,prior=null,after=null,upload=null,schedules=null,session=null,assetJwt='completion-jwt'}={}){
  const calls=[];let deps=0;
  const step=(m,p)=>p.endsWith('/settings')?'read settings':p.endsWith('/assets-upload-session')?'asset upload session':p.includes('/assets/upload')?'asset upload':
    p.endsWith('/schedules')?'schedules':p.endsWith('/deployments')?(deps++===0?'read rollback target':'read deployments'):p.endsWith('/secrets')?'read secrets':m==='PUT'?'script upload':'other';
  const fetch=async(url,init)=>{
    const u=new URL(url),s=step(init.method,u.pathname);calls.push({method:init.method,path:u.pathname,step:s,body:init.body});
    if(s===failAt)return FAIL[how](s);
    if(s==='read settings')return reply({bindings:[{type:'plain_text',name:'CG_API_PLAN',text:'pro'},{type:'d1',name:'LT_DB',id:'d1-id'},{type:'secret_text',name:'CG_API_KEY'},{type:'assets',name:'ASSETS'}],observability:{enabled:true}});
    if(s==='read rollback target')return firstDeploy?new Response(JSON.stringify({success:false,errors:[{code:10007,message:'This Worker does not exist'}]}),{status:404,headers:{'content-type':'application/json'}})
      :reply(prior??{deployments:[dep(DEP0,VER0,'2026-12-01T00:00:00Z')]});
    if(s==='asset upload session'){const hashes=Object.values(JSON.parse(init.body).manifest).map(m=>m.hash);return reply(session?session(hashes):{jwt:'upload-jwt',buckets:[hashes]});}
    if(s==='asset upload')return reply(assetJwt===null?{}:{jwt:assetJwt});
    if(s==='schedules')return reply(schedules??{schedules:JSON.parse(init.body).map(x=>({cron:x.cron,created_on:'2026-12-10T12:00:00Z'}))});
    if(s==='read deployments')return reply(after??{deployments:[dep(DEP1,VER1,'2026-12-10T12:00:00Z'),dep(DEP0,VER0,'2026-12-01T00:00:00Z')]});
    if(s==='read secrets')return reply((secrets??PROFILE_WORKERS[staging?'staging':'public'].secrets).map(name=>({name,type:'secret_text'})));
    return reply(upload===false?null:upload??{id:PROFILE_WORKERS[staging?'staging':'public'].name,etag:'etag-1',has_assets:true,startup_time_ms:5});
  };
  return {calls,fetch,mutations:()=>calls.filter(c=>c.step==='script upload'||c.step==='schedules').length};
}
const argsFor=(profile,build,fetch)=>({build,profile,accountId:ACCT,token:TOK,confirm:PROFILE_WORKERS[profile].name,fetch,...(profile==='public'?{d1:'db',rateLimitNamespace:5401}:{})});

test('profile metadata: both profiles validate; missing secrets, name, cron or rate limit are refused',()=>{
  for(const p of ['staging','public'])assert.equal(validateProfile(PROFILE_WORKERS[p],p),PROFILE_WORKERS[p]);
  assert.deepEqual(PROFILE_WORKERS.staging.secrets,['ACCESS_OWNER_EMAIL','CG_API_KEY']);assert.deepEqual(PROFILE_WORKERS.public.secrets,['CG_API_KEY']);
  const without=(p,k)=>{const w={...PROFILE_WORKERS[p]};delete w[k];return w;};
  assert.throws(()=>validateProfile(without('staging','secrets'),'staging'),/secrets/);
  assert.throws(()=>validateProfile({...PROFILE_WORKERS.staging,secrets:[]},'staging'),/secrets/);
  assert.throws(()=>validateProfile(without('staging','cron'),'staging'),/cron/);
  assert.throws(()=>validateProfile({...PROFILE_WORKERS.staging,name:'Bad Name'},'staging'),/name/);
  assert.throws(()=>validateProfile(without('public','rateLimit'),'public'),/rateLimit/);
  assert.throws(()=>validateProfile({...PROFILE_WORKERS.public,access:true},'public'),/no Access/);
  assert.throws(()=>validateProfile(PROFILE_WORKERS.public,'staging'),/profile/);
});

for(const profile of ['staging','public'])test(profile+' deploy (mocked API): usable result with version, secrets check and state change',async()=>{
  const build=(await buildWorker(join(dir,'ok-'+profile),{profile})).out;
  const cf=cloudflare({staging:profile==='staging'});
  const r=await deploy(argsFor(profile,build,cf.fetch));
  assert.equal(r.script,PROFILE_WORKERS[profile].name);assert.equal(r.stateChanged,true);
  assert.equal(r.outcome,'deployed');assert.equal(r.rollbackRequired,false);assert.equal(r.assetStore,'uploaded');
  assert.deepEqual(r.rollbackTarget,{deployment:DEP0,versions:[{version:VER0,percentage:100}]});assert.equal(r.firstDeployment,false);
  assert.deepEqual(r.readback,{'script upload':'ok',schedules:'ok','read deployments':'ok','read secrets':'ok'});
  assert.equal(r.deployment,DEP1);assert.deepEqual(r.versions,[{version:VER1,percentage:100}]);
  assert.deepEqual(r.missingSecrets,[]);assert.equal(r.cron,PROFILE_WORKERS[profile].cron);
  assert.ok(r.completed.includes('script upload')&&r.completed.includes('schedules'));
  assert.equal(JSON.stringify(r).includes(TOK),false);
  const meta=JSON.parse(await cf.calls.find(c=>c.step==='script upload').body.get('metadata').text());
  assert.ok(!meta.bindings.some(b=>b.type==='secret_text'),'secrets never sent, kept by keep_bindings');
  if(profile==='staging'){assert.ok(meta.bindings.some(b=>b.name==='LT_DB'));assert.equal(cf.calls[0].step,'read settings');}
  // Missing secrets are reported, not fatal.
  const cf2=cloudflare({staging:profile==='staging',secrets:['CG_API_KEY']});
  const r2=await deploy(argsFor(profile,build,cf2.fetch));
  assert.deepEqual(r2.missingSecrets,PROFILE_WORKERS[profile].secrets.filter(s=>s!=='CG_API_KEY'));
});

test('validation precedes every remote call: stale build metadata, missing ids, bad confirmation or credentials send nothing',async()=>{
  const build=(await buildWorker(join(dir,'stale'))).out;
  const mpath=join(build,'manifest.json'),m=JSON.parse(readFileSync(mpath,'utf8'));
  delete m.worker.secrets;writeFileSync(mpath,JSON.stringify(m));
  const cf=cloudflare();
  await assert.rejects(deploy(argsFor('staging',build,cf.fetch)),/rebuild with the current build script/);
  const pub=(await buildWorker(join(dir,'pub-ids'),{profile:'public'})).out;
  await assert.rejects(deploy({...argsFor('public',pub,cf.fetch),d1:undefined}),/required/);
  await assert.rejects(deploy({...argsFor('public',pub,cf.fetch),token:''}),/required/);
  await assert.rejects(deploy({...argsFor('public',pub,cf.fetch),accountId:'../x'}),/required/);
  await assert.rejects(deploy({...argsFor('public',pub,cf.fetch),confirm:PROFILE_WORKERS.staging.name}),/refused/);
  assert.equal(cf.calls.length,0,'no remote call at all');
});

test('partial remote failures report the failed step, the deployed state, the outcome and the rollback state',async()=>{
  const build=(await buildWorker(join(dir,'partial'))).out;
  // [step, how, stateChanged, outcome, rollbackRequired, assetStore]
  const cases=[
    ['read settings','api',false,'unchanged',false,'none'],['read settings','502html',false,'unchanged',false,'none'],
    ['read rollback target','502json',false,'unchanged',false,'none'],['read rollback target','transport',false,'unchanged',false,'none'],
    ['asset upload session','api',false,'unchanged',false,'none'],['asset upload session','502html',false,'unchanged',false,'none'],
    ['asset upload','api',false,'unchanged',false,'none'],['asset upload','transport',false,'unchanged',false,'unknown'],
    // A definitive rejection of the script rules a change out; every ambiguous answer leaves it unknown.
    ['script upload','api',false,'unchanged',false,'uploaded'],
    ['script upload','transport','unknown','unknown','unknown','uploaded'],
    ['script upload','502json','unknown','unknown','unknown','uploaded'],
    ['script upload','502html','unknown','unknown','unknown','uploaded'],
    ['script upload','200text','unknown','unknown','unknown','uploaded'],
    ['script upload','interrupted','unknown','unknown','unknown','uploaded'],
    // Once the script upload is confirmed the change is never downgraded: a partial deployment needs a rollback.
    ['schedules','api',true,'partial',true,'uploaded'],
    ['schedules','transport',true,'partial',true,'uploaded'],
    ['schedules','502html',true,'partial',true,'uploaded'],
    ['schedules','interrupted',true,'partial',true,'uploaded']];
  for(const [step,how,changed,outcome,rollback,assets] of cases){
    const cf=cloudflare({failAt:step,how});const tag=step+' / '+how;
    const e=await deploy(argsFor('staging',build,cf.fetch)).then(()=>null,x=>x);
    assert.ok(e instanceof DeployError,tag+': '+e?.message);
    assert.equal(e.step,step,tag);assert.equal(e.stateChanged,changed,tag);assert.equal(e.outcome,outcome,tag);
    assert.equal(e.rollbackRequired,rollback,tag);assert.equal(e.assetStore,assets,tag);
    assert.equal(e.completed.includes('script upload'),step==='schedules',tag);
    assert.deepEqual(e.rollbackTarget,['read settings','read rollback target'].includes(step)?null:{deployment:DEP0,versions:[{version:VER0,percentage:100}]},tag);
    const rep=e.report();assert.equal(rep.stateChanged,changed);assert.equal(rep.outcome,outcome);assert.equal(JSON.stringify(rep).includes(TOK),false);
    assert.equal(e.message.includes(TOK),false);
    // Nothing is attempted after the failing step.
    assert.equal(cf.calls.at(-1).step,step,tag+' is the last call');
    // stateChanged false is reported only where no deployment write was sent or it was definitively refused.
    if(changed===false)assert.ok(cf.mutations()===0||(step==='script upload'&&how==='api'),tag);
  }
  // A staging script without its D1 binding is refused before any mutation.
  const cf=cloudflare();const real=cf.fetch;
  const noDb=async(url,init)=>new URL(url).pathname.endsWith('/settings')?reply({bindings:[{type:'assets',name:'ASSETS'}]}):real(url,init);
  const e=await deploy(argsFor('staging',build,noDb)).then(()=>null,x=>x);
  assert.equal(e.stateChanged,false);assert.match(e.message,/no LT_DB/);
});

test('post-write readback failures keep the structured report: deployed-unverified, never stateChanged false',async()=>{
  const build=(await buildWorker(join(dir,'readback'))).out;
  for(const [step,how] of [['read deployments','502html'],['read deployments','transport'],['read deployments','malformed'],['read deployments','interrupted'],
    ['read secrets','malformed'],['read secrets','transport'],['read secrets','502json'],['read secrets','200text']]){
    const cf=cloudflare({failAt:step,how});const tag=step+' / '+how;
    const r=await deploy(argsFor('staging',build,cf.fetch));
    assert.equal(r.stateChanged,true,tag);assert.equal(r.outcome,'deployed-unverified',tag);assert.equal(r.rollbackRequired,false,tag);
    assert.match(r.readback[step],/^failed: /,tag);
    const other=step==='read deployments'?'read secrets':'read deployments';assert.equal(r.readback[other],'ok',tag+': the other readback still runs');
    if(step==='read secrets')assert.equal(r.missingSecrets,null,tag+': unknown, not "none missing"');
    else{assert.equal(r.deployment,null);assert.deepEqual(r.missingSecrets,[]);}
    assert.ok(r.completed.includes('script upload')&&r.completed.includes('schedules'),tag);
  }
});

test('a first deployment has no rollback target; an unexpected internal failure during a write is reported as unknown',async()=>{
  const pub=(await buildWorker(join(dir,'first'),{profile:'public'})).out;
  const cf=cloudflare({staging:false,firstDeploy:true});
  const r=await deploy(argsFor('public',pub,cf.fetch));
  assert.equal(r.outcome,'deployed');assert.equal(r.rollbackTarget,null);
  // A fetch that returns something that is not a Response while the script is sent.
  const cf2=cloudflare({staging:false});const real=cf2.fetch;
  const odd=async(url,init)=>init.method==='PUT'&&!new URL(url).pathname.endsWith('/schedules')?{status:200}:real(url,init);
  const e=await deploy(argsFor('public',pub,odd)).then(()=>null,x=>x);
  assert.ok(e instanceof DeployError);assert.equal(e.stateChanged,'unknown');assert.equal(e.outcome,'unknown');assert.equal(e.rollbackRequired,'unknown');
});

test('response classification: only a 2xx JSON success confirms; 4xx JSON rejections are definitive; everything else is ambiguous',async()=>{
  const {classifyResponse}=await import('../scripts/deploy-longtail-worker.mjs');
  assert.equal(classifyResponse(200,{success:true}),'confirmed');
  assert.equal(classifyResponse(200,{success:false}),'rejected');
  assert.equal(classifyResponse(400,{success:false}),'rejected');
  assert.equal(classifyResponse(403,{success:false}),'rejected');
  for(const [st,b] of [[200,null],[200,{}],[200,[]],[502,{success:false}],[503,null],[504,{success:true}],[408,{success:false}],[400,null],[403,{}],[301,null],[0,null]])
    assert.equal(classifyResponse(st,b),'ambiguous',st+' '+JSON.stringify(b));
});

test('the CLI prints a structured report for validation and remote failures',()=>{
  const out=spawnSync(process.execPath,['scripts/deploy-longtail-worker.mjs','--profile','public','--build','/nonexistent','--confirm','x'],{encoding:'utf8',env:{...process.env,CLOUDFLARE_ACCOUNT_ID:'',CLOUDFLARE_API_TOKEN:''}});
  assert.equal(out.status,1);const rep=JSON.parse(out.stderr.slice(out.stderr.indexOf('{')));
  assert.equal(rep.step,'validation');assert.equal(rep.stateChanged,false);assert.equal(rep.outcome,'unchanged');assert.equal(rep.rollbackRequired,false);
});

// ---------- Final deployment execution: deployment record integrity ----------
// Prior records are validated in full before any mutation; only Cloudflare's
// script-not-found answer is a first deployment; 'deployed' needs a valid, new
// active deployment serving one new version at 100%; every response the helper
// relies on is checked against its documented contract.
const notFound=(code=10007)=>new Response(JSON.stringify({success:false,errors:[{code,message:'not found'}]}),{status:404,headers:{'content-type':'application/json'}});
const T0='2026-12-01T00:00:00Z',T1='2026-12-10T12:00:00Z';
const D2='00000000-0000-4000-8000-0000000000d2',V2='00000000-0000-4000-8000-0000000000a2';

test('prior deployment records are validated before any mutation: malformed or ambiguous records refuse the deployment',async()=>{
  const build=(await buildWorker(join(dir,'prior'))).out;
  const bad={
    'not an array':{deployments:'x'},'missing list':{},'entry not an object':{deployments:[null]},
    'missing id':{deployments:[{...dep(DEP0,VER0,T0),id:undefined}]},'non-UUID id':{deployments:[dep('dep-0',VER0,T0)]},
    'duplicate id':{deployments:[dep(DEP0,VER0,T0),dep(DEP0,V2,T1)]},'missing source':{deployments:[dep(DEP0,VER0,T0,{source:undefined})]},
    'unknown strategy':{deployments:[dep(DEP0,VER0,T0,{strategy:'all'})]},'bad created_on':{deployments:[dep(DEP0,VER0,'yesterday')]},
    'no versions':{deployments:[dep(DEP0,VER0,T0,{versions:[]})]},'non-UUID version':{deployments:[dep(DEP0,'ver-0',T0)]},
    'allocation below 100':{deployments:[dep(DEP0,VER0,T0,{versions:[{version_id:VER0,percentage:50}]})]},
    'allocation above 100':{deployments:[dep(DEP0,VER0,T0,{versions:[{version_id:VER0,percentage:60},{version_id:V2,percentage:60}]})]},
    'zero percentage':{deployments:[dep(DEP0,VER0,T0,{versions:[{version_id:VER0,percentage:100},{version_id:V2,percentage:0}]})]},
    'string percentage':{deployments:[dep(DEP0,VER0,T0,{versions:[{version_id:VER0,percentage:'100'}]})]},
    'duplicate version':{deployments:[dep(DEP0,VER0,T0,{versions:[{version_id:VER0,percentage:50},{version_id:VER0,percentage:50}]})]},
    'ambiguous active':{deployments:[dep(DEP0,VER0,T1),dep(D2,V2,T1)]},
    'script with no deployment':{deployments:[]},
  };
  for(const [tag,prior] of Object.entries(bad)){
    const cf=cloudflare({prior});
    const e=await deploy(argsFor('staging',build,cf.fetch)).then(()=>null,x=>x);
    assert.ok(e instanceof DeployError,tag+': '+e?.message);
    assert.equal(e.step,'read rollback target',tag);assert.equal(e.stateChanged,false,tag);assert.equal(e.outcome,'unchanged',tag);
    assert.match(e.message,/refusing to deploy/,tag);assert.equal(e.rollbackTarget,null,tag);
    assert.equal(cf.calls.at(-1).step,'read rollback target',tag+': no upload session, asset upload or write follows');
  }
  // A 404 is a first deployment only with Cloudflare's script-not-found code, and never for staging (its script was just read).
  const pubBuild=(await buildWorker(join(dir,'prior-pub'),{profile:'public'})).out;
  for(const [tag,res,profile,b] of [['404 without script-not-found code',()=>notFound(10000),'public',pubBuild],['404 non-JSON',()=>new Response('Not Found',{status:404}),'public',pubBuild],
    ['staging 404',()=>notFound(),'staging',build]]){
    const cf=cloudflare({staging:profile==='staging'});const real=cf.fetch;let n=0;
    const f=async(url,init)=>new URL(url).pathname.endsWith('/deployments')&&n++===0?(cf.calls.push({step:'read rollback target'}),res()):real(url,init);
    const e=await deploy(argsFor(profile,b,f)).then(()=>null,x=>x);
    assert.ok(e instanceof DeployError,tag);assert.equal(e.step,'read rollback target',tag);assert.equal(e.stateChanged,false,tag);assert.equal(cf.mutations(),0,tag);
  }
});

test('a confirmed first deployment is distinguished from malformed records and still verified',async()=>{
  const pubBuild=(await buildWorker(join(dir,'first2'),{profile:'public'})).out;
  const cf=cloudflare({staging:false,firstDeploy:true,after:{deployments:[dep(DEP1,VER1,T1)]}});
  const r=await deploy(argsFor('public',pubBuild,cf.fetch));
  assert.equal(r.firstDeployment,true);assert.equal(r.rollbackTarget,null);assert.equal(r.outcome,'deployed');assert.equal(r.deployment,DEP1);
});

test('verified deployment requires a valid new active deployment and allocation; otherwise deployed-unverified',async()=>{
  const build=(await buildWorker(join(dir,'integrity'))).out;
  const after={
    'prior deployment still active':{deployments:[dep(DEP0,VER0,T0)]},
    'no deployment':{deployments:[]},
    'malformed list':{deployments:{}},
    'non-UUID active id':{deployments:[dep('dep-1',VER1,T1),dep(DEP0,VER0,T0)]},
    'missing active id':{deployments:[{...dep(DEP1,VER1,T1),id:undefined},dep(DEP0,VER0,T0)]},
    'split allocation':{deployments:[dep(DEP1,VER1,T1,{versions:[{version_id:VER1,percentage:50},{version_id:VER0,percentage:50}]}),dep(DEP0,VER0,T0)]},
    'allocation not 100':{deployments:[dep(DEP1,VER1,T1,{versions:[{version_id:VER1,percentage:90}]}),dep(DEP0,VER0,T0)]},
    'prior version re-served':{deployments:[dep(DEP1,VER0,T1),dep(DEP0,VER0,T0)]},
    'ambiguous active':{deployments:[dep(DEP1,VER1,T1),dep(D2,V2,T1),dep(DEP0,VER0,T0)]},
    'older entry malformed':{deployments:[dep(DEP1,VER1,T1),{id:DEP0}]},
  };
  for(const [tag,a] of Object.entries(after)){
    const cf=cloudflare({after:a});
    const r=await deploy(argsFor('staging',build,cf.fetch));
    assert.equal(r.stateChanged,true,tag);assert.equal(r.outcome,'deployed-unverified',tag);assert.equal(r.rollbackRequired,false,tag);
    assert.match(r.readback['read deployments'],/^failed: /,tag);assert.equal(r.readback['read secrets'],'ok',tag);
    assert.deepEqual(r.rollbackTarget,{deployment:DEP0,versions:[{version:VER0,percentage:100}]},tag);
  }
  // The newest deployment is found by created_on, not by array position.
  const cf=cloudflare({after:{deployments:[dep(DEP0,VER0,T0),dep(DEP1,VER1,T1)]}});
  const r=await deploy(argsFor('staging',build,cf.fetch));assert.equal(r.outcome,'deployed');assert.equal(r.deployment,DEP1);
});

test('write responses are checked against their contracts: a confirmed write with a broken response is deployed-unverified',async()=>{
  const build=(await buildWorker(join(dir,'contracts'))).out;const name=PROFILE_WORKERS.staging.name;
  for(const [tag,opt,key] of [
    ['upload: other script',{upload:{id:'example-production-e',etag:'e',has_assets:true}},'script upload'],['upload: no etag',{upload:{id:name,has_assets:true}},'script upload'],
    ['upload: assets not attached',{upload:{id:name,etag:'e',has_assets:false}},'script upload'],['upload: no result',{upload:false},'script upload'],
    ['schedules: empty',{schedules:{schedules:[]}},'schedules'],['schedules: other cron',{schedules:{schedules:[{cron:'* * * * *'}]}},'schedules'],
    ['schedules: extra cron',{schedules:{schedules:[{cron:PROFILE_WORKERS.staging.cron},{cron:'0 0 * * *'}]}},'schedules'],['schedules: malformed',{schedules:{}},'schedules'],
    ['secrets: entry without type',{secrets:null,after:undefined},'read secrets']]){
    const cf=cloudflare(opt);const real=cf.fetch;
    const f=tag.startsWith('secrets')?async(url,init)=>new URL(url).pathname.endsWith('/secrets')?reply([{name:'CG_API_KEY'}]):real(url,init):real;
    const r=await deploy(argsFor('staging',build,f));
    assert.equal(r.stateChanged,true,tag);assert.equal(r.outcome,'deployed-unverified',tag);assert.match(r.readback[key],/^failed: /,tag);
    assert.ok(r.completed.includes('script upload')&&r.completed.includes('schedules'),tag);
  }
});

test('settings, upload session and upload responses are validated before the script is written',async()=>{
  const build=(await buildWorker(join(dir,'pre'))).out;
  for(const [tag,opt,step,assets] of [
    ['session: no token',{session:h=>({buckets:[h]})},'asset upload session','none'],
    ['session: unknown file',{session:h=>({jwt:'j',buckets:[[...h,'f'.repeat(32)]]})},'asset upload session','none'],
    ['session: repeated file',{session:h=>({jwt:'j',buckets:[h,[h[0]]]})},'asset upload session','none'],
    ['session: empty bucket',{session:h=>({jwt:'j',buckets:[[]]})},'asset upload session','none'],
    ['session: buckets not a list',{session:h=>({jwt:'j',buckets:'all'})},'asset upload session','none'],
    ['upload: no completion token',{assetJwt:null},'asset upload','uploaded'],
    ['upload: malformed token',{assetJwt:42},'asset upload','uploaded']]){
    const cf=cloudflare(opt);
    const e=await deploy(argsFor('staging',build,cf.fetch)).then(()=>null,x=>x);
    assert.ok(e instanceof DeployError,tag+': '+e?.message);assert.equal(e.step,step,tag);
    assert.equal(e.stateChanged,false,tag);assert.equal(e.outcome,'unchanged',tag);assert.equal(e.assetStore,assets,tag);assert.equal(cf.mutations(),0,tag);
  }
  // Nothing left to upload: the session token completes the asset set.
  const cf=cloudflare({session:()=>({jwt:'session-jwt',buckets:[]})});
  const r=await deploy(argsFor('staging',build,cf.fetch));assert.equal(r.outcome,'deployed');assert.equal(r.assetStore,'none');
  assert.equal(JSON.parse(await cf.calls.find(c=>c.step==='script upload').body.get('metadata').text()).assets.jwt,'session-jwt');
  // Malformed settings are refused before anything else.
  const cf2=cloudflare();const real=cf2.fetch;
  const f=async(url,init)=>new URL(url).pathname.endsWith('/settings')?reply({bindings:[{type:'d1'}]}):real(url,init);
  const e=await deploy(argsFor('staging',build,f)).then(()=>null,x=>x);
  assert.equal(e.step,'read settings');assert.equal(e.stateChanged,false);assert.match(e.message,/malformed/);
});
