#!/usr/bin/env node
// Founder-run deployment of a built Long Tail Worker profile through the
// Cloudflare API (LT-RELEASE-01). It exists because of the staging rendering
// defect: asset files uploaded without a part content type are served
// untyped, and with nosniff browsers show the HTML source. Here every asset
// part carries the content type recorded in the build manifest, and the script
// refuses to touch any script other than the profile's own.
//
// Every input (profile metadata, build manifest, file hashes, confirmation,
// account, token and the public profile's D1 and rate-limit ids) is validated
// before the first remote call. Every report, success or failure, states
// whether the deployed state changed (true, false or 'unknown'), the outcome,
// whether a rollback is required and the deployment to roll back to; see
// "Deployment state reporting" below. Asset uploads and reads never change the
// deployed version; the script upload deploys a new one.
//
//   node scripts/build-longtail-worker.mjs --profile public dist/longtail-public-worker
//   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node scripts/deploy-longtail-worker.mjs \
//     --profile public --build dist/longtail-public-worker --d1 <database id> \
//     --rate-limit-namespace <unused namespace id> --confirm aftermarket-longtail-public
//
// Staging (--profile staging) reuses the script's existing non-secret
// bindings. Secrets are never set here: CG_API_KEY and LT_PAYLOAD_KEY are set
// by the founder in the dashboard, and the script reports
// any that are missing. Nothing is printed that contains a credential.
import {readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {PROFILE_WORKERS} from './build-longtail-worker.mjs';

const API='https://api.cloudflare.com/client/v4';
const assetHash=bytes=>createHash('sha256').update(bytes).digest('hex').slice(0,32);
// Served path of each asset file in the build (the Worker routes paths to these names).
const servedPath=file=>'/'+file.replace(/^assets\//,'');

// Required metadata of each profile; checked before any remote call.
const DATE=/^\d{4}-\d{2}-\d{2}$/,NAME=/^[a-z0-9]+(-[a-z0-9]+)*$/,SECRET=/^[A-Z][A-Z0-9_]*$/;
export function validateProfile(worker,profile){
  const bad=m=>{throw Error('profile '+profile+' metadata invalid: '+m);};
  if(!worker||typeof worker!=='object')bad('missing');
  if(worker.profile!==profile)bad('profile');
  if(typeof worker.name!=='string'||!NAME.test(worker.name)||worker.name.length>63)bad('name');
  if(typeof worker.compatibilityDate!=='string'||!DATE.test(worker.compatibilityDate))bad('compatibilityDate');
  if(!Array.isArray(worker.compatibilityFlags)||!worker.compatibilityFlags.every(f=>typeof f==='string'&&f))bad('compatibilityFlags');
  if(typeof worker.cron!=='string'||worker.cron.trim().split(/\s+/).length!==5)bad('cron');
  if(!Array.isArray(worker.secrets)||!worker.secrets.length||!worker.secrets.every(n=>typeof n==='string'&&SECRET.test(n)))bad('secrets');
  if(profile==='public'){
    const rl=worker.rateLimit;
    if(!rl||!Number.isSafeInteger(rl.limit)||rl.limit<1||!Number.isSafeInteger(rl.period)||![10,60].includes(rl.period))bad('rateLimit');
    if(!worker.plain||typeof worker.plain!=='object'||!Object.entries(worker.plain).every(([k,v])=>SECRET.test(k)&&typeof v==='string'))bad('plain');
    if(worker.access!==false||worker.collection!==false)bad('public profile must have no Access and no collection');
  }
  return worker;
}

// Pure: everything that will be sent, from the build directory alone.
export function deploymentPlan(build,{profile}){
  const worker=PROFILE_WORKERS[profile];
  if(!worker)throw Error('unknown profile: '+profile);
  validateProfile(worker,profile);
  const manifest=JSON.parse(readFileSync(join(build,'manifest.json'),'utf8'));
  if(manifest.worker?.name!==worker.name||manifest.worker?.profile!==profile)throw Error('build is not the '+profile+' profile (manifest names '+manifest.worker?.name+')');
  // A build made with other profile metadata (an older build script) is refused.
  if(JSON.stringify(manifest.worker)!==JSON.stringify(worker))throw Error('build metadata differs from the '+profile+' profile: rebuild with the current build script');
  const assets=Object.keys(manifest.files).filter(f=>f.startsWith('assets/')).map(file=>{
    const bytes=readFileSync(join(build,file));
    const sha=createHash('sha256').update(bytes).digest('hex');
    if(sha!==manifest.files[file])throw Error('build file changed after the build: '+file);
    const type=manifest.types?.[file];
    if(!type)throw Error('no content type recorded for '+file+': rebuild with the current build script');
    return {file,path:servedPath(file),hash:assetHash(bytes),size:bytes.length,type,bytes};
  });
  if(!assets.length)throw Error('build has no assets');
  const code=readFileSync(join(build,'worker.js'));
  if(createHash('sha256').update(code).digest('hex')!==manifest.files['worker.js'])throw Error('worker.js changed after the build');
  return {worker,manifest,assets,code};
}

// Multipart body for one upload bucket: each part typed, base64 content.
export function uploadForm(assets){
  const form=new FormData();
  for(const a of assets)form.append(a.hash,new File([a.bytes.toString('base64')],a.hash,{type:a.type}));
  return form;
}

export function bindingsFor(plan,{d1,rateLimitNamespace,existing=null}){
  const {worker}=plan;
  if(existing){
    // Staging: reuse the deployed non-secret bindings unchanged; secrets are kept by keep_bindings.
    return existing.filter(b=>b.type!=='secret_text');
  }
  if(!d1||!rateLimitNamespace)throw Error('--d1 and --rate-limit-namespace are required for a new '+worker.name);
  return [{type:'assets',name:'ASSETS'},{type:'d1',name:'LT_DB',id:d1},
    {type:'ratelimit',name:'LT_RATE_LIMIT',namespace_id:String(rateLimitNamespace),simple:worker.rateLimit},
    ...Object.entries(worker.plain??{}).map(([name,text])=>({type:'plain_text',name,text}))];
}

// Deployment state reporting.
//   stateChanged: true      a write to the deployed Worker (script or schedules) was confirmed
//                 false     no deployment write was attempted, or every attempt was definitively rejected
//                 'unknown' a deployment write was sent and its outcome cannot be established
// A write response is confirmed only by a 2xx JSON body with success:true. A JSON
// rejection with a 4xx status (other than 408) or a 2xx success:false is
// definitive. Anything else after sending a write (no response, an interrupted
// body, a non-JSON or gateway body, 408 or 5xx) is ambiguous: it may have been
// committed. A confirmed change is never downgraded by a later ambiguous one.
//   outcome: 'unchanged' | 'unknown' | 'partial' | 'deployed' | 'deployed-unverified'
//   rollbackRequired: false | true | 'unknown'  (rollbackTarget: the deployment active before the writes)
//   firstDeployment: true only when Cloudflare answered script-not-found (code 10007) for the public profile
//   readback: per check, 'ok' or 'failed: ...' — the script upload and schedules response contracts and the
//             deployments and secrets readbacks. 'deployed' requires every check to pass, including a valid,
//             new active deployment that serves one new version at 100%; otherwise 'deployed-unverified'.
// Prior deployment records are validated in full before any write: malformed, ambiguous or empty records
// (or a 404 that is not script-not-found) refuse the deployment with stateChanged false.
// Asset uploads are content-addressed and never change the deployed version;
// they are reported separately as assetStore: 'none' | 'uploaded' | 'unknown'.
const OUTCOME={false:['unchanged',false],unknown:['unknown','unknown'],true:['partial',true]};
export class DeployError extends Error{
  constructor(message,{step,completed,stateChanged,assetStore='none',rollbackTarget=null,outcome,rollbackRequired}){
    super(message);this.name='DeployError';this.step=step;this.completed=completed;this.stateChanged=stateChanged;this.assetStore=assetStore;this.rollbackTarget=rollbackTarget;
    const [o,r]=OUTCOME[String(stateChanged)]??OUTCOME.unknown;this.outcome=outcome??o;this.rollbackRequired=rollbackRequired??r;
  }
  report(){return {error:this.message,step:this.step,completed:this.completed,stateChanged:this.stateChanged,outcome:this.outcome,rollbackRequired:this.rollbackRequired,rollbackTarget:this.rollbackTarget,assetStore:this.assetStore};}
}
// Classify one HTTP exchange: 'confirmed', 'rejected' (definitive) or 'ambiguous'.
export function classifyResponse(status,body){
  if(!body||typeof body!=='object'||Array.isArray(body))return 'ambiguous'; // non-JSON or gateway body: cannot rule a commit in or out
  if(status>=200&&status<300)return body.success===true?'confirmed':body.success===false?'rejected':'ambiguous';
  if(status>=500||status===408)return 'ambiguous';
  return body.success===false&&status>=400?'rejected':'ambiguous';
}

// ---- Cloudflare response contracts ----
// Each validator checks the complete documented shape of a response it relies on
// and throws a plain Error naming the first violation.
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isObj=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
// The script-not-found error Cloudflare returns for a Worker that does not exist yet.
export const SCRIPT_NOT_FOUND=10007;
// GET /workers/scripts/{name}/deployments: newest first is not relied on; the
// active deployment is the one with the latest created_on and must be unique.
export function parseDeployments(result){
  if(!isObj(result)||!Array.isArray(result.deployments))throw Error('result.deployments is not an array');
  const ids=new Set();
  const list=result.deployments.map((d,i)=>{
    const at='deployments['+i+']';
    if(!isObj(d))throw Error(at+' is not an object');
    if(typeof d.id!=='string'||!UUID.test(d.id))throw Error(at+'.id is not a deployment identifier');
    if(ids.has(d.id))throw Error(at+'.id is duplicated');ids.add(d.id);
    if(typeof d.source!=='string'||!d.source)throw Error(at+'.source is missing');
    if(d.strategy!=='percentage')throw Error(at+'.strategy is not "percentage"');
    if(typeof d.created_on!=='string'||Number.isNaN(Date.parse(d.created_on)))throw Error(at+'.created_on is not a timestamp');
    if(!Array.isArray(d.versions)||!d.versions.length)throw Error(at+'.versions has no version allocation');
    const seen=new Set();let total=0;
    const versions=d.versions.map((v,k)=>{
      const vat=at+'.versions['+k+']';
      if(!isObj(v)||typeof v.version_id!=='string'||!UUID.test(v.version_id))throw Error(vat+'.version_id is not a version identifier');
      if(seen.has(v.version_id))throw Error(vat+'.version_id is duplicated');seen.add(v.version_id);
      if(typeof v.percentage!=='number'||!Number.isFinite(v.percentage)||v.percentage<0.01||v.percentage>100)throw Error(vat+'.percentage is not between 0.01 and 100');
      total+=v.percentage;return {version:v.version_id,percentage:v.percentage};
    });
    if(Math.abs(total-100)>1e-6)throw Error(at+' version percentages total '+total+', not 100');
    return {deployment:d.id,createdOn:d.created_on,versions};
  });
  return list;
}
export function activeDeployment(list){
  if(!list.length)return null;
  const t=d=>Date.parse(d.createdOn);const latest=Math.max(...list.map(t));const top=list.filter(d=>t(d)===latest);
  if(top.length!==1)throw Error('the active deployment is ambiguous: '+top.length+' deployments share the latest created_on');
  return top[0];
}
const target=d=>d&&{deployment:d.deployment,versions:d.versions};
export function parseSettings(result){
  if(!isObj(result)||!Array.isArray(result.bindings))throw Error('result.bindings is not an array');
  result.bindings.forEach((b,i)=>{if(!isObj(b)||typeof b.type!=='string'||!b.type||typeof b.name!=='string'||!b.name)throw Error('bindings['+i+'] has no type and name');});
  return result;
}
export function parseUploadSession(result,assets){
  if(!isObj(result)||typeof result.jwt!=='string'||!result.jwt)throw Error('no upload token');
  const buckets=result.buckets??[];
  if(!Array.isArray(buckets))throw Error('buckets is not an array');
  const known=new Set(assets.map(a=>a.hash)),seen=new Set();
  buckets.forEach((b,i)=>{
    if(!Array.isArray(b)||!b.length)throw Error('buckets['+i+'] is empty');
    for(const h of b){if(typeof h!=='string'||!known.has(h))throw Error('buckets['+i+'] names a file outside the manifest');if(seen.has(h))throw Error('buckets['+i+'] repeats a file');seen.add(h);}
  });
  return {jwt:result.jwt,buckets};
}
export function checkScriptUpload(result,name){
  if(!isObj(result))throw Error('result is not an object');
  if(result.id!==name)throw Error('result.id is not the confirmed script');
  if(typeof result.etag!=='string'||!result.etag)throw Error('result.etag is missing');
  if(result.has_assets!==true)throw Error('result.has_assets is not true');
}
export function checkSchedules(result,cron){
  if(!isObj(result)||!Array.isArray(result.schedules))throw Error('result.schedules is not an array');
  const crons=result.schedules.map((x,i)=>{if(!isObj(x)||typeof x.cron!=='string')throw Error('schedules['+i+'].cron is missing');return x.cron;});
  if(crons.length!==1||crons[0]!==cron)throw Error('schedules are ['+crons.join(', ')+'], not ['+cron+']');
}
export function parseSecrets(result){
  if(!Array.isArray(result))throw Error('result is not an array');
  return result.map((x,i)=>{if(!isObj(x)||typeof x.name!=='string'||!x.name||typeof x.type!=='string')throw Error('secrets['+i+'] has no name and type');return x.name;});
}

export async function deploy({build,profile,accountId,token,confirm,d1,rateLimitNamespace,fetch:f=fetch,log=()=>{}}){
  // ---- validation: nothing is sent unless all of it passes ----
  const plan=deploymentPlan(resolve(build),{profile});
  const name=plan.worker.name;
  if(confirm!==name)throw Error('refused: pass --confirm '+name+' to deploy this script');
  if(typeof accountId!=='string'||!/^[A-Za-z0-9_-]{4,64}$/.test(accountId)||!token)throw Error('CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required');
  if(profile==='public')bindingsFor(plan,{d1,rateLimitNamespace});
  // ---- remote operations ----
  const NOT_FOUND=Symbol('script not found');
  const completed=[];let stateChanged=false,assetStore='none',rollbackTarget=null,inflight=null;
  const state=()=>({completed:[...completed],stateChanged,assetStore,rollbackTarget});
  const err=(message,step,extra)=>new DeployError(message,{step,...state(),...extra});
  // kind: 'read', 'asset' (asset store write) or 'deploy' (deployed Worker write).
  const call=async(step,method,path,{body,auth='Bearer '+token,kind='read',allow404=false}={})=>{
    const ambiguous=()=>{if(kind==='deploy'&&stateChanged!==true)stateChanged='unknown';if(kind==='asset'&&assetStore!=='uploaded')assetStore='unknown';};
    inflight=kind==='read'?null:step;
    let r,text;
    try{r=await f(API+path,{method,headers:{Authorization:auth,...(body&&!(body instanceof FormData)?{'content-type':'application/json'}:{})},body:body instanceof FormData?body:body?JSON.stringify(body):undefined});}
    catch{if(kind!=='read')ambiguous();inflight=null;throw err(step+' failed: transport error (no response)',step);}
    try{text=await r.text();}
    catch{if(kind!=='read')ambiguous();inflight=null;throw err(step+' failed: response interrupted (status '+r.status+')',step);}
    let j=null;try{j=JSON.parse(text);}catch{}
    const verdict=classifyResponse(r.status,j);inflight=null;
    if(verdict!=='confirmed'){
      if(allow404&&r.status===404&&verdict==='rejected'&&j.errors?.some?.(e=>e?.code===SCRIPT_NOT_FOUND))return NOT_FOUND;
      if(verdict==='ambiguous'&&kind!=='read')ambiguous();
      const why=j&&typeof j==='object'&&Array.isArray(j.errors)?j.errors.map(e=>e?.message!==undefined?String(e.message)+(e?.code!==undefined?' (code '+e.code+')':''):e?.code!==undefined?'code '+e.code:JSON.stringify(e)).join('; '):'non-JSON response';
      throw err(step+' failed: HTTP '+r.status+' '+why.slice(0,200)+(verdict==='ambiguous'&&kind!=='read'?' (outcome unknown)':''),step);
    }
    completed.push(step);
    if(kind==='deploy')stateChanged=true;
    if(kind==='asset')assetStore='uploaded';
    return j.result;
  };
  try{
    const base='/accounts/'+accountId+'/workers/scripts/'+name;
    let existing=null,settings=null;
    if(profile==='staging'){settings=await call('read settings','GET',base+'/settings');
      try{parseSettings(settings);}catch(e){throw err('script settings are malformed: '+e.message+': refusing to deploy','read settings');}
      existing=settings.bindings;
      if(!existing.some(b=>b.type==='d1'&&b.name==='LT_DB'))throw err('staging script has no LT_DB binding: refusing to deploy','read settings');}
    const bindings=bindingsFor(plan,{d1,rateLimitNamespace,existing});
    // The deployment active before any write: the rollback target (none for a first deployment).
    // Prior deployment records are validated in full before any write. Only Cloudflare's
    // script-not-found answer confirms a first deployment, and only for the public profile
    // (the staging script was just read). Anything else that cannot establish a rollback
    // target refuses the deployment.
    const before=await call('read rollback target','GET',base+'/deployments',{allow404:profile==='public'});
    let firstDeployment=false,priorList=[];
    if(before===NOT_FOUND)firstDeployment=true;
    else{
      try{priorList=parseDeployments(before);rollbackTarget=target(activeDeployment(priorList));}
      catch(e){throw err('prior deployment records are malformed: '+e.message+': refusing to deploy','read rollback target');}
      if(!rollbackTarget)throw err('the script exists but lists no deployment, so no rollback target can be established: refusing to deploy','read rollback target');
    }
    // 1. Manifest of every served file, 2. typed uploads per bucket (content-addressed; the deployed version is unchanged).
    let session;
    try{session=parseUploadSession(await call('asset upload session','POST',base+'/assets-upload-session',{body:{manifest:Object.fromEntries(plan.assets.map(a=>[a.path,{hash:a.hash,size:a.size}]))}}),plan.assets);} // registers the manifest only: no file is stored
    catch(e){if(e instanceof DeployError)throw e;throw err('asset upload session failed: '+e.message,'asset upload session');}
    // With nothing to upload the session token completes the set; otherwise the last upload returns the completion token.
    let completion=session.buckets.length?null:session.jwt;
    for(const bucket of session.buckets){
      const part=plan.assets.filter(a=>bucket.includes(a.hash));
      const res=await call('asset upload','POST','/accounts/'+accountId+'/workers/assets/upload?base64=true',{body:uploadForm(part),auth:'Bearer '+session.jwt,kind:'asset'});
      if(res!==null&&res!==undefined&&!isObj(res))throw err('asset upload failed: malformed result','asset upload');
      if(res?.jwt!==undefined&&(typeof res.jwt!=='string'||!res.jwt))throw err('asset upload failed: malformed completion token','asset upload');
      if(res?.jwt)completion=res.jwt;
      log('uploaded '+part.map(a=>a.path+' ('+a.type+')').join(', '));
    }
    if(!completion)throw err('asset upload failed: no completion token after the last upload: refusing to deploy','asset upload');
    // 3. Script with the asset set, bindings and the profile's routing configuration: deploys a new version.
    const metadata={main_module:'worker.js',compatibility_date:plan.worker.compatibilityDate,compatibility_flags:plan.worker.compatibilityFlags,
      assets:{jwt:completion,config:{run_worker_first:true}},bindings,keep_bindings:['secret_text'],
      ...(settings?.observability?{observability:settings.observability}:{observability:{enabled:true}})};
    const form=new FormData();
    form.append('metadata',new Blob([JSON.stringify(metadata)],{type:'application/json'}));
    form.append('worker.js',new File([plan.code],'worker.js',{type:'application/javascript+module'}));
    // A confirmed write whose response breaks its contract stays confirmed (stateChanged
    // true) but cannot count towards a verified deployment.
    const readback={};
    const contract=(step,check)=>{try{check();readback[step]='ok';}catch(e){readback[step]='failed: '+step+' response: '+e.message;}};
    const uploaded=await call('script upload','PUT',base,{body:form,kind:'deploy'});
    contract('script upload',()=>checkScriptUpload(uploaded,name));
    const scheduled=await call('schedules','PUT',base+'/schedules',{body:[{cron:plan.worker.cron}],kind:'deploy'});
    contract('schedules',()=>checkSchedules(scheduled,plan.worker.cron));
    // 4. Readback. Every write is confirmed by now: a failed or malformed readback leaves
    // the deployment unverified but never discards the structured report. A verified
    // deployment needs a valid, new active deployment that serves one new version at 100%.
    const read=async(step,path,parse)=>{try{const v=parse(await call(step,'GET',path));readback[step]='ok';return v;}
      catch(e){readback[step]='failed: '+(e instanceof DeployError?e.message:String(e?.message??e));return null;}};
    let active=null;
    await read('read deployments',base+'/deployments',v=>{
      const list=parseDeployments(v);active=activeDeployment(list);
      if(!active)throw Error('no active deployment after the upload');
      if(rollbackTarget&&active.deployment===rollbackTarget.deployment)throw Error('the active deployment is still the prior one');
      if(priorList.some(d=>d.deployment===active.deployment))throw Error('the active deployment is a prior one');
      const prior=new Set(priorList.flatMap(d=>d.versions.map(x=>x.version)));
      if(active.versions.length!==1||active.versions[0].percentage!==100)throw Error('the active deployment does not serve a single version at 100%');
      if(prior.has(active.versions[0].version))throw Error('the active version is a prior version');
      return active;});
    const secrets=await read('read secrets',base+'/secrets',parseSecrets);
    const verified=Object.values(readback).every(v=>v==='ok');
    return {script:name,profile,stateChanged,outcome:verified?'deployed':'deployed-unverified',rollbackRequired:false,rollbackTarget,firstDeployment,assetStore,completed,readback,
      deployment:active?.deployment??null,versions:active?.versions??[],
      assets:plan.assets.map(a=>({path:a.path,type:a.type})),cron:plan.worker.cron,
      missingSecrets:secrets?plan.worker.secrets.filter(s=>!secrets.includes(s)):null,workerSha256:plan.manifest.files['worker.js']};
  }catch(e){
    if(e instanceof DeployError)throw e;
    // Any other failure after remote work began is still reported structurally; a write in flight makes the outcome unknown.
    if(inflight==='script upload'||inflight==='schedules'){if(stateChanged!==true)stateChanged='unknown';}
    else if(inflight&&assetStore!=='uploaded')assetStore='unknown';
    throw err('deployment failed: '+String(e?.message??e).slice(0,200),inflight??'internal');
  }
}

if(process.argv[1]&&resolve(process.argv[1])===new URL(import.meta.url).pathname){
  const opt=n=>{const i=process.argv.indexOf(n);return i>0?process.argv[i+1]:undefined;};
  try{
    const result=await deploy({build:opt('--build'),profile:opt('--profile'),confirm:opt('--confirm'),d1:opt('--d1'),rateLimitNamespace:opt('--rate-limit-namespace'),
      accountId:process.env.CLOUDFLARE_ACCOUNT_ID,token:process.env.CLOUDFLARE_API_TOKEN,log:m=>console.error(m)});
    console.log(JSON.stringify(result,null,1));
    if(result.missingSecrets===null)console.error('Secrets could not be read back: check them before use.');
    else if(result.missingSecrets.length)console.error('Set the missing secrets before use: '+result.missingSecrets.join(', '));
    if(result.outcome==='deployed-unverified'){console.error('Deployed, but readback failed: verify the deployment before use.');process.exitCode=2;}
  }catch(e){
    // Validation errors precede every remote call, so nothing changed; remote failures carry their own state.
    console.error(JSON.stringify(e instanceof DeployError?e.report():{error:e.message,step:'validation',completed:[],stateChanged:false,outcome:'unchanged',rollbackRequired:false,rollbackTarget:null,assetStore:'none'},null,1));
    process.exitCode=1;
  }
}
