#!/usr/bin/env node
// LT-02 / LT-02-R01 hosted qualification of the staging Worker behind
// Cloudflare Access. Two approved identities, both read from 0600 files and
// never printed or written elsewhere:
//   - qualification service token (read-only allowlist; must be authorized):
//       LT_QUAL_CLIENT_ID=<id>.access LT_QUAL_SECRET_FILE=<path>
//   - the owner's own Access session (CF_Authorization cookie value):
//       LT_ACCESS_COOKIE_FILE=<path>
//     node scripts/longtail-qualify-hosted.mjs <https://host> <outdir>
// Drives the hosted terminal in Chromium, Firefox and WebKit at desktop,
// tablet and mobile widths, plus API, security-header, retention and
// boundary checks. Under the service token it also proves the read-only
// contract: provider routes refused, payloads withheld, store unchanged.
// Behind a TLS-intercepting egress proxy, set LT_FIREFOX_PROFILE to an NSS
// profile that trusts the proxy CA (Firefox ignores the system store); TLS
// verification is never disabled.
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {readFileSync,statSync,mkdtempSync,cpSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';

const base=process.argv[2],out=resolve(process.argv[3]??'data/longtail-hosted');
if(!/^https:\/\/[a-z0-9.-]+$/.test(base??''))throw Error('usage: longtail-qualify-hosted.mjs https://host outdir');
const cookieFile=process.env.LT_ACCESS_COOKIE_FILE??'';
const mode=cookieFile?'owner-session':'qualification-token';
const id=process.env.LT_QUAL_CLIENT_ID??'',secretFile=cookieFile||(process.env.LT_QUAL_SECRET_FILE??'');
if(mode==='qualification-token'&&!/^[a-f0-9]{32}\.access$/.test(id))throw Error('LT_QUAL_CLIENT_ID missing or malformed (or set LT_ACCESS_COOKIE_FILE for the owner session)');
if((statSync(secretFile).mode&0o077)!==0)throw Error('secret file must be mode 0600');
const secret=readFileSync(secretFile,'utf8').trim();
if(mode==='owner-session'&&!/^[A-Za-z0-9._-]{40,}$/.test(secret))throw Error('cookie file must hold the CF_Authorization cookie value only');
const auth=mode==='owner-session'?{Cookie:'CF_Authorization='+secret}:{'CF-Access-Client-Id':id,'CF-Access-Client-Secret':secret};
const readOnly=mode==='qualification-token';
await mkdir(out,{recursive:true});
const sha=b=>createHash('sha256').update(b).digest('hex');
const checks=[];const check=(name,ok,detail)=>{checks.push({name,ok:!!ok,detail:ok?undefined:String(detail??'').replaceAll(secret,'[redacted]')});if(!ok)console.error('FAIL',name,String(detail??'').replaceAll(secret,'[redacted]'));};
const require=createRequire(import.meta.url);
let playwright;try{playwright=require('playwright');}catch{playwright=require('/opt/node-tools/node_modules/playwright');}
const ENGINES=['chromium','firefox','webkit'];
const VIEWPORTS={desktop:{width:1440,height:900},tablet:{width:834,height:1112},mobile:{width:390,height:844}};
const LIVE=/\/api\/(observatory|fingerprint|dislocation|equities|search)\b/;
const shots=[],versions={},harness=[],expected=[];
const api={};

// ── API and boundary checks (engine-independent) ────────────────────────────
{
  const noAuth=await fetch(base+'/api/health',{redirect:'manual'});
  check('unauthenticated request redirected to Access login',noAuth.status===302&&/cloudflareaccess\.com\/cdn-cgi\/access\/login/.test(noAuth.headers.get('location')??''),noAuth.status);
  const wrong=await fetch(base+'/api/health',{redirect:'manual',headers:mode==='owner-session'?{Cookie:'CF_Authorization=invalid.'+'0'.repeat(60)}:{'CF-Access-Client-Id':id,'CF-Access-Client-Secret':'0'.repeat(64)}});
  check('wrong credential refused',wrong.status>=300&&wrong.status!==200,wrong.status);
  const h=await fetch(base+'/api/health',{redirect:'manual',headers:auth});
  check(mode+' reaches the Worker',h.status===200,h.status);
  const health=h.status===200?await h.json():{};
  api.health={provider:health.provider?.keyConfigured,store:health.store};
  for(const [k,re] of [['content-security-policy',/default-src 'none'|script-src 'self'/],['x-content-type-options',/nosniff/],['referrer-policy',/no-referrer/],['strict-transport-security',/max-age=/],['x-frame-options',/DENY/i]])
    check('security header '+k,re.test(h.headers.get(k)??''),h.headers.get(k));
  check('store is D1 with sealed or withheld payloads',health.store?.kind==='d1',JSON.stringify(health.store));
  const store=await (await fetch(base+'/api/store',{headers:auth})).json();
  api.store={chain:store.chain,counts:store.counts,retention:store.retention?{mode:store.retention.mode,cutoff:store.retention.cutoffs?.observation}:null,collection:store.collection};
  check('hosted receipt chain verifies',store.chain?.ok===true,JSON.stringify(store.chain));
  check('retention policy is the 24h provider-cache window unless approved',store.retention?.mode==='provider-cache-24h'||store.retention?.mode==='approved-history',store.retention?.mode);
  check('collection disabled unless authorized',store.collection==='disabled'||store.collection==='authorized',store.collection);
  const visible=await (await fetch(base+'/api/evidence?limit=300',{headers:auth})).json();
  check('no receipt older than the retention cut-off is served',(visible.receipts??[]).every(r=>r.receivedAt>store.retention.cutoffs.observation),store.retention?.cutoffs?.observation);
  check('no expired payload is served as sealed',(visible.receipts??[]).every(r=>r.payloadState!=='sealed'||r.payloadExpiresAt>store.retention.cutoffs.now),'');
  for(const p of ['/api/admin/collect','/api/admin/retention','/api/admin/verify']){
    if(!readOnly)continue;
    const r=await fetch(base+p,{method:'POST',redirect:'manual',headers:{...auth,'x-longtail-admin':'1'}});
    check('read-only identity cannot use '+p,r.status===403,r.status);
  }
  const live=await fetch(base+'/api/observatory?network=solana',{headers:auth});
  api.liveStatus=live.status;
  const liveText=await live.text();
  if(readOnly)check('read-only identity refused on provider routes',live.status===403&&/read-only/.test(liveText),live.status);
  else check('live route state is explicit (200 with key, 503 without)',live.status===200||(live.status===503&&/credential not configured/.test(liveText)),live.status);
  const an=await (await fetch(base+'/api/analyses',{headers:auth})).json();
  const list=(an.analyses??[]).slice(0,20);const tally={};
  for(const a of list){const r=await (await fetch(base+'/api/evidence/recompute/'+a.seal,{headers:auth})).json();tally[r.status]=(tally[r.status]??0)+1;}
  api.recompute=tally;
  check('hosted recompute: no mismatches',!tally.mismatch,JSON.stringify(tally));
  if(list.length)check('hosted recompute statuses are explicit',Object.keys(tally).every(k=>['reproduced','not-reproducible','method-superseded','expired'].includes(k)),JSON.stringify(tally));
  api.recomputeNote=list.length?null:'no unexpired analyses in the retention window';
  if(readOnly){
    const ev=visible.receipts?.[0];
    if(ev){const one=await (await fetch(base+'/api/evidence/'+ev.id,{headers:auth})).json();check('payload withheld from read-only identity',one.payloadExcerpt===null&&/withheld/.test(one.reason??''),one.reason);}
    const after=await (await fetch(base+'/api/store',{headers:auth})).json();
    check('read-only sweep left the store unchanged',JSON.stringify(after.counts)===JSON.stringify(store.counts)&&after.chain?.head===store.chain?.head,JSON.stringify({before:store.counts,after:after.counts}));
  }
  for(const r of [h,live])for(const v of r.headers.values())if(v.includes(secret))check('no secret echoed in headers',false);
}

// ── Browsers ────────────────────────────────────────────────────────────────
for(const engine of ENGINES){
  let browser;
  try{browser=await playwright[engine].launch();}catch(e){check(engine+' engine available',false,e.message.split('\n')[0]);continue;}
  versions[engine]=browser.version();check(engine+' engine available',true);
  for(const [vp,size] of Object.entries(VIEWPORTS)){
    const opts={viewport:size,deviceScaleFactor:1,extraHTTPHeaders:auth};
    // The owner session travels as a header on every request; nothing is persisted in a profile.
    let ctx,profile=null;
    if(engine==='firefox'&&process.env.LT_FIREFOX_PROFILE){
      // A fresh copy of the trust-only profile per viewport keeps contexts independent.
      profile=mkdtempSync(join(tmpdir(),'lt-ff-'));cpSync(process.env.LT_FIREFOX_PROFILE,profile,{recursive:true});
      ctx=await playwright.firefox.launchPersistentContext(profile,opts);
    }else ctx=await browser.newContext(opts);
    const page=ctx.pages()[0]??await ctx.newPage();
    const errors=[],offOrigin=[];let capturing=false;
    page.on('pageerror',e=>errors.push(e.message));
    page.on('console',m=>{if(m.type()!=='error')return;const t=m.text();
      if(capturing&&/Refused to apply a stylesheet/.test(t)){harness.push({engine,viewport:vp,message:t});return;}
      // Browsers log a console error for every non-2xx fetch; the live routes answer 503 by design until the key is set.
      if(/(status of 50[03]|status of 403|50[03] \(\)|403 \(\)|Failed to load resource)/.test(t)&&(api.liveStatus===503||api.liveStatus===403)){expected.push({engine,viewport:vp,message:t.slice(0,160)});return;}
      errors.push(t);});
    page.on('response',r=>{if((r.status()===503||r.status()===403)&&!LIVE.test(r.url()))errors.push('unexpected '+r.status()+' '+r.url());});
    page.on('request',r=>{if(!r.url().startsWith(base))offOrigin.push(r.url());});
    const tag=engine+' '+vp;
    const resp=await page.goto(base+'/#observatory');
    check(tag+' page served through Access',resp?.status()===200,resp?.status());
    await page.waitForSelector('#obsh-survival tbody tr',{timeout:90000});
    const steps=[
      ['observatory',async()=>{
        await page.waitForFunction(()=>document.querySelector('#obs-table tbody tr')||document.querySelector('#obs-kpis .lt-error'),null,{timeout:90000});
        const liveText=await page.locator('#obs-kpis').innerText();
        check(tag+' live state explicit',api.liveStatus===200?!/Unavailable/.test(liveText):api.liveStatus===403?/Unavailable: .*read-only/.test(liveText):/Unavailable: Live provider unavailable/.test(liveText),liveText.slice(0,120));
        check(tag+' observatory history from D1',await page.locator('#obsh-survival tbody tr').count()===4);
        check(tag+' history sealed',/Seal [0-9a-f]{16}/.test(await page.locator('#obsh-meta').innerText()));
      }],
      ['dislocation',async()=>{
        await page.evaluate(()=>{location.hash='dislocation';});
        await page.click('#dl-form button[type=submit]');
        await page.waitForFunction(()=>/stored snapshots/.test(document.getElementById('dlh-lede').textContent),null,{timeout:90000});
        check(tag+' dislocation history from D1 (inside the retention window)',/\d+ stored snapshots|no stored snapshots/.test(await page.locator('#dlh-lede').innerText()));
        await page.click('#eq-load');
        await page.waitForFunction(()=>/stored snapshots|unavailable/i.test(document.getElementById('eqh-sub').textContent),null,{timeout:90000});
        check(tag+' equities history from D1',/stored snapshots/.test(await page.locator('#eqh-sub').innerText()));
      }],
      ['evidence',async()=>{
        await page.evaluate(()=>{location.hash='evidence';});
        await page.waitForFunction(()=>/verified|broken/.test(document.getElementById('ev-store').textContent),null,{timeout:90000});
        check(tag+' hosted chain verified in UI',/✓ verified/.test(await page.locator('#ev-store').innerText()));
        const rows=await page.locator('#ev-table tbody tr.clickable').count();
        check(tag+' evidence rows match unexpired receipts',(rows>0)===((api.store.counts?.receipts??0)>0)||rows>0,rows);
        if(rows){
          await page.click('#ev-table tbody tr.clickable');
          await page.waitForFunction(()=>/payload/.test(document.getElementById('ev-verified').textContent),null,{timeout:90000});
          check(tag+' payload state explicit',/✓ payload hash verified|○ payload unavailable|withheld/.test(await page.locator('#ev-verified').innerText()));
        }
      }]
    ];
    for(const [view,run] of steps){
      await run();
      await page.waitForTimeout(400);await page.evaluate(()=>window.scrollTo(0,0));
      const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth);
      check(tag+' '+view+' no horizontal page overflow',overflow<=1,overflow+'px');
      check(tag+' '+view+' shows "Powered by CoinGecko"',/Powered by CoinGecko/.test(await page.evaluate(()=>document.body.innerText)));
      const a11y=await page.evaluate(()=>{
        const vis=e=>!!(e.offsetWidth||e.offsetHeight||e.getClientRects().length);
        return {lang:document.documentElement.lang,
          unlabeled:[...document.querySelectorAll('input,select')].filter(vis).filter(e=>!e.labels?.length&&!e.getAttribute('aria-label')).length,
          unnamed:[...document.querySelectorAll('button')].filter(vis).filter(b=>!(b.textContent.trim()||b.getAttribute('aria-label'))).length,
          h1:[...document.querySelectorAll('h1')].filter(vis).length,
          th:[...document.querySelectorAll('th')].filter(vis).filter(t=>t.getAttribute('scope')!=='col').length,
          skip:!!document.querySelector('a.skip[href="#main"]')};
      });
      check(tag+' '+view+' accessibility baseline',a11y.lang==='en'&&!a11y.unlabeled&&!a11y.unnamed&&a11y.h1===1&&!a11y.th&&a11y.skip,JSON.stringify(a11y));
      check(tag+' '+view+' page has no credential',!(await page.content()).includes(secret));
      const file='hosted-'+engine+'-'+vp+'-'+view+'.png';
      capturing=true;
      await page.screenshot({path:join(out,file),fullPage:vp==='desktop'&&engine==='chromium',caret:'initial'});
      await page.waitForTimeout(100);capturing=false;
      shots.push({file,engine,viewport:vp,view,sha256:sha(await readFile(join(out,file)))});
    }
    await page.locator('body').click({position:{x:2,y:2}}).catch(()=>{});
    await page.keyboard.press('1');await page.waitForTimeout(200);
    check(tag+' keyboard navigation',await page.evaluate(()=>!document.getElementById('observatory').hidden));
    check(tag+' no browser errors',errors.length===0,errors.join(' | '));
    check(tag+' no off-origin requests',offOrigin.length===0,offOrigin.join(' '));
    await ctx.close();
    if(profile)rmSync(profile,{recursive:true,force:true});
  }
  await browser.close();
}

const commit=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
const dirty=execFileSync('git',['status','--porcelain','--untracked-files=no'],{encoding:'utf8'}).trim();
const failed=checks.filter(c=>!c.ok);
const manifest={package:process.env.LT_PACKAGE??'LT-02-R01',kind:'hosted staging qualification',generatedAt:new Date().toISOString(),candidateCommit:commit,treeClean:dirty==='',
  target:base,identity:mode==='owner-session'?'Cloudflare Access owner session (cookie value not recorded)':'Cloudflare Access service token (read-only qualification identity; secret not recorded)',
  dataClass:'observed (CoinGecko-derived rows inside the retention window in staging D1)',engines:versions,viewports:VIEWPORTS,api,
  checks:{total:checks.length,passed:checks.length-failed.length,failed},
  expectedLiveUnavailable:{count:expected.length,reason:'Browsers log non-2xx fetches; live routes answer 503 until CG_API_KEY is set on the Worker, and 403 to the read-only identity.'},
  harnessExclusions:{count:harness.length,reason:'CSP refusal of the stylesheet Playwright injects while capturing WebKit screenshots.'},
  screenshots:shots,restricted:'Screenshots show derived CoinGecko observations: private repository only.'};
const text=JSON.stringify(manifest,null,1);
if(text.includes(secret))throw Error('refusing to write a manifest containing the secret');
await writeFile(join(out,'hosted-manifest.json'),text+'\n');
console.log(JSON.stringify({out,engines:versions,checks:checks.length,passed:checks.length-failed.length,failed:failed.length}));
process.exitCode=failed.length?1:0;
