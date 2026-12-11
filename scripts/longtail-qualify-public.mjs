#!/usr/bin/env node
// LT-RELEASE-01 qualification of the public research profile as built. Runs
// the built public Worker under workerd (Miniflare) with its own empty local
// D1, the production rate limit (60 per minute per client) and live CoinGecko
// Pro reached through the environment's proxy, then drives the four research
// experiences anonymously in Chromium, Firefox and WebKit at desktop, tablet
// and mobile widths. Each browser context is a distinct client address, as
// behind Cloudflare. Missing engines fail the run. Screenshots contain
// provider data and are restricted: write them outside the repository.
//   NODE_USE_ENV_PROXY=1 CG_API_KEY=<injected> node scripts/longtail-qualify-public.mjs <out-dir>
import {mkdir,writeFile,readFile,rm,mkdtemp} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {Miniflare} from 'miniflare';
import {buildWorker,PUBLIC_WORKER} from './build-longtail-worker.mjs';
import {STATIC,typeOf} from '../src/longtail/router.mjs';

const out=resolve(process.argv[2]??'data/longtail-public-qualification');
await mkdir(out,{recursive:true});
const sha=b=>createHash('sha256').update(b).digest('hex');
const key=process.env.CG_API_KEY??'';
if(!key)throw Error('CG_API_KEY must be provided by the environment');
const work=await mkdtemp(join(tmpdir(),'lt-public-q-'));
const {out:build}=await buildWorker(join(work,'build'),{profile:'public'});
const text=v=>({type:'text',value:v});
const provider={requests:0,hosts:new Set()};
const mf=new Miniflare({host:'127.0.0.1',port:0,enableDevRegistry:false,telemetry:{enabled:false},resourcePersistencePath:join(work,'state'),workers:[{config:{
  name:PUBLIC_WORKER.name,compatibilityDate:PUBLIC_WORKER.compatibilityDate,compatibilityFlags:PUBLIC_WORKER.compatibilityFlags,
  manifest:{modulesRoot:build,mainModule:'worker.js',modules:{'worker.js':{type:'esm',contents:readFileSync(join(build,'worker.js'),'utf8')}}},
  env:{CG_API_KEY:text(key),LT_PAYLOAD_KEY:text(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64')),
    ...Object.fromEntries(Object.entries(PUBLIC_WORKER.plain).map(([k,v])=>[k,text(v)])),
    LT_DB:{type:'d1',id:'lt-public-q'},LT_RATE_LIMIT:{type:'rate-limit',namespace:'5400',simple:PUBLIC_WORKER.rateLimit},ASSETS:{type:'assets'}},
  assets:{directory:join(build,'assets'),hasUserWorker:true,runWorkerFirst:true}},
  // Outbound requests leave through the host network (and its proxy); only the provider origin is permitted.
  dev:{outboundService:{type:'fetcher',handler:async request=>{
    const u=new URL(request.url);provider.hosts.add(u.host);
    if(u.origin!=='https://pro-api.coingecko.com')return new Response('{"error":"host not permitted"}',{status:599});
    provider.requests++;return fetch(request.url,{headers:request.headers});
  }}}}]});
const url=(await mf.ready).toString().replace(/\/$/,'');
const checks=[];const check=(name,ok,detail)=>{checks.push({name,ok:!!ok,detail:ok?undefined:String(detail??'')});if(!ok)console.error('FAIL',name,detail??'');};
const require=createRequire(import.meta.url);
let playwright;try{playwright=require('playwright');}catch{playwright=require('/opt/node-tools/node_modules/playwright');}
const ENGINES=['chromium','firefox','webkit'];
const VIEWPORTS={desktop:{width:1440,height:900},tablet:{width:834,height:1112},mobile:{width:390,height:844}};
const shots=[],versions={},harness=[];let client=0;
try{
  // Transport: every routed file has its extension type, CSP and nosniff; no write or admin route.
  for(const [path,file] of Object.entries(STATIC)){
    const r=await fetch(url+path,{headers:{'CF-Connecting-IP':'192.0.2.1'}});await r.arrayBuffer();
    check('transport '+path+' '+typeOf(file),r.status===200&&r.headers.get('content-type')===typeOf(file)&&r.headers.get('x-content-type-options')==='nosniff'&&/default-src 'none'|default-src 'self'/.test(r.headers.get('content-security-policy')??''),r.status+' '+r.headers.get('content-type'));
  }
  for(const [m,p] of [['POST','/api/admin/init'],['POST','/api/admin/collect'],['POST','/api/observatory'],['PUT','/api/store'],['DELETE','/api/store']]){
    const r=await fetch(url+p,{method:m,headers:{'CF-Connecting-IP':'192.0.2.1','x-longtail-admin':'1'}});await r.arrayBuffer();
    check('refused '+m+' '+p,r.status===403||r.status===405,r.status);
  }
  // First hourly maintenance initialises the empty store; it never collects.
  const before=provider.requests;
  await (await mf.getWorker(PUBLIC_WORKER.name)).scheduled({scheduledTime:new Date(Math.floor(Date.now()/3600000)*3600000+60000),cron:PUBLIC_WORKER.cron});
  check('maintenance makes no provider request',provider.requests===before,provider.requests-before);
  const store=await (await fetch(url+'/api/store',{headers:{'CF-Connecting-IP':'192.0.2.1'}})).json();
  check('retention fixed to the 24 h provider cache window',store.retention?.mode==='provider-cache-24h',JSON.stringify(store.retention));
  check('collection disabled',store.collection==='disabled',store.collection);
  // DATA-RIGHTS R3 fallback: a payload key is bound, but payload retention is not approved, so no raw payload is stored.
  const health=await (await mf.dispatchFetch('http://127.0.0.1/api/health')).json();
  check('raw provider payloads not retained (no written permission)',health.store?.payloads==='not-retained',health.store?.payloads);
  for(const engine of ENGINES){
    let browser;
    try{browser=await playwright[engine].launch();}catch(e){check(engine+' engine available',false,e.message.split('\n')[0]);continue;}
    versions[engine]=browser.version();check(engine+' engine available',true);
    for(const [vp,size] of Object.entries(VIEWPORTS)){
      const ctx=await browser.newContext({viewport:size,deviceScaleFactor:1,extraHTTPHeaders:{'CF-Connecting-IP':'198.51.100.'+(++client)}});
      const page=await ctx.newPage();
      const errors=[],offOrigin=[],limited=[];let capturing=false;
      page.on('pageerror',e=>errors.push(e.message));
      page.on('console',m=>{if(m.type()!=='error')return;const t=m.text();if(capturing&&/Refused to apply a stylesheet/.test(t)){harness.push({engine,viewport:vp,message:t});return;}
        // A 429 from the per-client limit is a correct server answer, recorded separately and shown by the UI.
        if(/429|Too Many Requests/.test(t)){limited.push(t);return;}errors.push(t);});
      page.on('request',r=>{if(!r.url().startsWith(url))offOrigin.push(r.url());});
      page.on('response',r=>{if(r.status()===429)limited.push(r.url());});
      const tag=engine+' '+vp;
      const res=await page.goto(url+'/#observatory');
      check(tag+' document served as HTML',/^text\/html/.test(res.headers()['content-type']??''),res.headers()['content-type']);
      check(tag+' document rendered (not source text)',await page.locator('nav, main').count()>=1&&!/<!doctype/i.test(await page.evaluate(()=>document.body.innerText.slice(0,200))));
      await page.waitForSelector('#obs-table tbody tr',{timeout:120000});
      const steps=[
        ['observatory',async()=>{
          check(tag+' live observatory rows',await page.locator('#obs-table tbody tr').count()>=1);
          // A fresh public store has no history: that must be stated, not filled in.
          await page.waitForSelector('#obsh-survival tbody tr',{timeout:60000});
          const hist=await page.locator('#observatory').innerText();
          // Empty history: zero stored observations, survival shown as a dash, the chart states why it is empty.
          check(tag+' observatory missing history explicit',/Fewer than two stored hourly snapshots yet/.test(hist)&&/STORED OBSERVATIONS\s*0|Stored observations\s*0/i.test(hist),hist.slice(-600));
        }],
        ['fingerprint',async()=>{
          await page.evaluate(()=>{location.hash='fingerprint';});
          await page.fill('#fp-a','coin:tesla-xstock');await page.fill('#fp-b','coin:nvidia-xstock');
          await page.click('#fp-form button[type=submit]');
          await page.waitForFunction(()=>document.querySelectorAll('#fp-ids .lt-fp-id').length===2||document.querySelector('#fp-ids .lt-error'),null,{timeout:120000});
          const a=await page.locator('#fp-ids').innerText();
          check(tag+' fingerprint coverage explicit',/\d+ of \d+ hours, \d+ missing/.test(a)&&!/-\d+ missing/.test(a),a.slice(0,160));
          check(tag+' fingerprint price chart rendered',await page.locator('#fp-price svg').count()>=1);
          check(tag+' fingerprint sealed',/Seal [0-9a-f]{16}/.test(await page.locator('#fp-meta').innerText()));
        }],
        ['dislocation',async()=>{
          await page.evaluate(()=>{location.hash='dislocation';});
          await page.click('#dl-form button[type=submit]');
          await page.waitForSelector('#dl-table tbody tr',{timeout:120000});
          check(tag+' venue-identity cap shown',/per venue identity/.test(await page.locator('#dl-ref').innerText()));
          await page.click('#eq-load');
          await page.waitForSelector('#eq-table tbody tr',{timeout:120000});
        }],
        ['evidence',async()=>{
          await page.evaluate(()=>{location.hash='evidence';});
          await page.waitForSelector('#ev-table tbody tr.clickable',{timeout:60000});
          await page.click('#ev-table tbody tr.clickable');
          await page.waitForFunction(()=>/payload/.test(document.getElementById('ev-verified').textContent),null,{timeout:60000});
          const v=await page.locator('#ev-verified').innerText(),pl=await page.locator('#ev-payload').innerText();
          // Only the response hash is kept: the payload state is explicit and no provider content is shown.
          check(tag+' public evidence: hash only, payload not retained, no provider content',/payload unavailable/.test(v)&&/not retained/.test(pl)&&!/[{\[]/.test(pl),v+' | '+pl.slice(0,200));
        }]
      ];
      for(const [view,run] of steps){
        await run();
        await page.waitForTimeout(500);await page.evaluate(()=>window.scrollTo(0,0));
        const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth);
        check(tag+' '+view+' no horizontal page overflow',overflow<=1,overflow+'px');
        const body=await page.evaluate(()=>document.body.innerText);
        check(tag+' '+view+' shows "Powered by CoinGecko"',/Powered by CoinGecko/.test(body));
        check(tag+' '+view+' CoinGecko attribution links to coingecko.com',await page.locator('a[href^="https://www.coingecko.com"]').count()>=1);
        check(tag+' '+view+' page has no credential',!(await page.content()).includes(key));
        const file=engine+'-'+vp+'-'+view+'.png';
        capturing=true;
        await page.screenshot({path:join(out,file),fullPage:vp==='desktop'&&engine==='chromium',caret:'initial'});
        await page.waitForTimeout(100);capturing=false;
        shots.push({file,engine,viewport:vp,view,sha256:sha(await readFile(join(out,file)))});
      }
      await page.goto(url+'/legal');
      const legal=await page.evaluate(()=>document.body.innerText);
      check(tag+' legal page renders terms, privacy and attribution',/Terms of use/.test(legal)&&/Privacy/.test(legal)&&/Powered by CoinGecko/.test(legal));
      check(tag+' no browser errors',errors.length===0,errors.join(' | '));
      check(tag+' no off-origin requests',offOrigin.length===0,offOrigin.join(' '));
      if(limited.length)check(tag+' rate-limited responses (informational, counted)',true);
      checks.at(-1).limited=limited.length;
      await ctx.close();
    }
    await browser.close();
  }
  check('outbound requests only to the provider origin',[...provider.hosts].every(h=>h==='pro-api.coingecko.com'),[...provider.hosts].join(' '));
  const finalStore=await (await fetch(url+'/api/store',{headers:{'CF-Connecting-IP':'192.0.2.1'}})).json();
  const commit=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  const dirty=execFileSync('git',['status','--porcelain','--untracked-files=no'],{encoding:'utf8'}).trim();
  const manifest={package:'LT-RELEASE-01',kind:'public profile cross-engine qualification (built Worker under workerd)',generatedAt:new Date().toISOString(),candidateCommit:commit,treeClean:dirty==='',
    worker:{name:PUBLIC_WORKER.name,profile:'public',rateLimit:PUBLIC_WORKER.rateLimit,perDay:PUBLIC_WORKER.plain.LT_CG_PER_DAY},
    dataClass:'observed (live CoinGecko Pro); fresh empty public store',engines:versions,viewports:VIEWPORTS,providerRequests:provider.requests,
    store:{retention:finalStore.retention,collection:finalStore.collection,budget:finalStore.budget??null},
    checks:{total:checks.length,passed:checks.filter(c=>c.ok).length,failed:checks.filter(c=>!c.ok)},
    harnessExclusions:{count:harness.length,reason:'CSP refusal of the stylesheet Playwright injects while capturing WebKit screenshots.'},
    screenshots:shots,attribution:'Powered by CoinGecko',restricted:'Screenshots contain CoinGecko data: keep private (docs/longtail/DATA-RIGHTS.md).'};
  await writeFile(join(out,'public-manifest.json'),JSON.stringify(manifest,null,1)+'\n');
  console.log(JSON.stringify({engines:versions,checks:manifest.checks.total,passed:manifest.checks.passed,failed:manifest.checks.failed.length,providerRequests:provider.requests}));
  if(manifest.checks.failed.length||Object.keys(versions).length!==3)process.exitCode=1;
}finally{await mf.dispose();await rm(work,{recursive:true,force:true});}
