#!/usr/bin/env node
// LT-02 cross-engine qualification of the Long Tail terminal. Starts the
// research server on the persistent local store with live CoinGecko Pro data
// and drives every view in Chromium, Firefox and WebKit at desktop, tablet and
// mobile widths. Missing engines fail the run. Evidence (screenshots contain
// provider data and are restricted) goes to the given directory with a SHA-256
// manifest. The provider key is injected by the environment and never written.
//   node scripts/longtail-qualify-browsers.mjs docs/longtail/evidence/LT-02
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {start} from '../src/longtail/server.mjs';
import {openLocalStore} from '../src/longtail/local-store.mjs';
import {DIMENSIONS} from '../src/longtail/fingerprint.mjs';
// Dimension table: one row per method dimension plus the four liquidity rows, each with both markets.
const FP_ROWS=DIMENSIONS.length+4;

const out=resolve(process.argv[2]??'data/longtail-qualification');
await mkdir(out,{recursive:true});
const sha=b=>createHash('sha256').update(b).digest('hex');
const key=process.env.CG_API_KEY??'';
const store=await openLocalStore();
const {server,url,client}=await start({env:{...process.env,LT_PORT:'0'},store});
const checks=[];const check=(name,ok,detail)=>{checks.push({name,ok:!!ok,detail:ok?undefined:String(detail??'')});if(!ok)console.error('FAIL',name,detail??'');};
const require=createRequire(import.meta.url);
let playwright;try{playwright=require('playwright');}catch{playwright=require('/opt/node-tools/node_modules/playwright');}
const ENGINES=['chromium','firefox','webkit'];
const VIEWPORTS={desktop:{width:1440,height:900},tablet:{width:834,height:1112},mobile:{width:390,height:844}};
const shots=[],versions={},harness=[];
try{
  for(const engine of ENGINES){
    let browser;
    try{browser=await playwright[engine].launch();}catch(e){check(engine+' engine available',false,e.message.split('\n')[0]);continue;}
    versions[engine]=browser.version();check(engine+' engine available',true);
    for(const [vp,size] of Object.entries(VIEWPORTS)){
      const ctx=await browser.newContext({viewport:size,deviceScaleFactor:1});
      const page=await ctx.newPage();
      const errors=[],offOrigin=[];let capturing=false;
      page.on('pageerror',e=>errors.push(e.message));
      // Playwright's WebKit screenshot path injects a <style> element; this
      // page's CSP refuses it. Such refusals during capture are harness
      // artefacts and are recorded separately; any other error fails.
      page.on('console',m=>{if(m.type()!=='error')return;const t=m.text();if(capturing&&/Refused to apply a stylesheet/.test(t)){harness.push({engine,viewport:vp,message:t});return;}errors.push(t);});
      page.on('request',r=>{if(!r.url().startsWith(url))offOrigin.push(r.url());});
      const tag=engine+' '+vp;
      await page.goto(url+'/#observatory');
      await page.waitForSelector('#obs-table tbody tr',{timeout:120000});
      await page.waitForSelector('#obsh-survival tbody tr',{timeout:60000});
      const steps=[
        ['observatory',async()=>{
          check(tag+' observatory history survival table',await page.locator('#obsh-survival tbody tr').count()===4);
          check(tag+' observatory history sealed',/Seal [0-9a-f]{16}/.test(await page.locator('#obsh-meta').innerText()));
        }],
        // Standalone Market Fingerprint (LT-02-R01): open a pool from the
        // observatory, then add a comparison market; coverage and alignment
        // must be explicit and never negative.
        ['fingerprint',async()=>{
          await page.evaluate(()=>{location.hash='observatory';});
          await page.locator('#obs-table tbody tr').first().click();
          await page.waitForFunction(()=>document.querySelector('#fp-ids .lt-fp-id')||document.querySelector('#fp-ids .lt-error'),null,{timeout:120000});
          let a=await page.locator('#fp-ids').innerText();
          if(/insufficient data/.test(a)){
            // The newest pool can be too young to profile: that state must be explicit, then an established market is used.
            check(tag+' fingerprint young pool reported as insufficient data, not profiled',!/\d+ of \d+ hours/.test(a),a.slice(0,160));
            await page.fill('#fp-a','coin:tesla-xstock');await page.fill('#fp-b','');
            await page.click('#fp-form button[type=submit]');
            await page.waitForFunction(()=>{const t=document.getElementById('fp-ids').textContent;return /tesla|TSLA/i.test(t)&&(document.querySelector('#fp-ids .lt-fp-id')||document.querySelector('#fp-ids .lt-error'));},null,{timeout:120000});
            a=await page.locator('#fp-ids').innerText();
          }
          check(tag+' fingerprint A coverage explicit',/\d+ of \d+ hours, \d+ missing/.test(a)&&!/-\d+ missing/.test(a),a.slice(0,160));
          check(tag+' fingerprint price chart rendered',await page.locator('#fp-price svg').count()>=1);
          await page.fill('#fp-b','coin:nvidia-xstock');
          await page.click('#fp-form button[type=submit]');
          await page.waitForFunction(()=>/shared hours|Single market/.test(document.getElementById('fp-compare').textContent)&&document.querySelectorAll('#fp-ids .lt-fp-id').length===2,null,{timeout:120000});
          const cmp=await page.locator('#fp-compare').innerText();
          check(tag+' fingerprint comparison aligned on shared hours',/\d+ shared hours, \d+ aligned returns/.test(cmp),cmp.slice(0,200));
          const fpRows=await page.locator('#fp-table tbody tr').count(),fpCols=await page.locator('#fp-table thead th').count();
          check(tag+' fingerprint dimension table (rows and A/B columns)',fpRows===FP_ROWS&&fpCols===4,fpRows+' rows, '+fpCols+' columns');
          check(tag+' fingerprint sealed',/Seal [0-9a-f]{16}/.test(await page.locator('#fp-meta').innerText()));
        }],
        ['dislocation',async()=>{
          await page.evaluate(()=>{location.hash='dislocation';});
          await page.click('#dl-form button[type=submit]');
          await page.waitForSelector('#dl-table tbody tr',{timeout:120000});
          await page.waitForFunction(()=>document.querySelectorAll('#dl-rules li').length>=6,null,{timeout:60000});
          await page.waitForFunction(()=>/stored snapshots|no stored snapshots/.test(document.getElementById('dlh-lede').textContent),null,{timeout:60000});
          check(tag+' reference agreement shown',/provider aggregate|aggregate unavailable/.test(await page.locator('#dl-ref-state').innerText()));
          check(tag+' venue-identity cap shown',/per venue identity/.test(await page.locator('#dl-ref').innerText()));
          check(tag+' classification table',await page.locator('#dl-class tbody tr').count()>=1);
          await page.click('#eq-load');
          await page.waitForSelector('#eq-table tbody tr',{timeout:120000});
          await page.waitForFunction(()=>/stored snapshots|unavailable/.test(document.getElementById('eqh-sub').textContent),null,{timeout:60000});
        }],
        ['evidence',async()=>{
          await page.evaluate(()=>{location.hash='evidence';});
          await page.waitForSelector('#ev-table tbody tr.clickable',{timeout:60000});
          await page.waitForFunction(()=>/verified|broken/.test(document.getElementById('ev-store').textContent),null,{timeout:60000});
          check(tag+' receipt chain verified in UI',/✓ verified/.test(await page.locator('#ev-store').innerText()));
          await page.click('#ev-table tbody tr.clickable');
          await page.waitForFunction(()=>/payload/.test(document.getElementById('ev-verified').textContent),null,{timeout:60000});
          check(tag+' stored payload decrypts and verifies',/✓ payload hash verified/.test(await page.locator('#ev-verified').innerText()));
          // A live-sealed analysis (receipted payloads) must reproduce. A history analysis must either reproduce or
          // answer expired: under the 24h cut-off a window clipped at the floor expires once the floor moves.
          const recompute=async kindRe=>{
            const row=page.locator('#ev-analyses tbody tr').filter({has:page.locator('td:first-child',{hasText:kindRe})}).first();
            if(!(await row.count()))return null;
            await row.locator('button',{hasText:'Recompute'}).click();
            const out=row.locator('.recompute');
            await out.filter({hasText:/✓|✗|○/}).waitFor({timeout:60000});
            return out.innerText();
          };
          const live=await recompute(/^(observatory|dislocation|equities)$/);
          check(tag+' recompute reproduces a live-sealed analysis',live!==null&&/reproduced/.test(live),String(live));
          const hist=await recompute(/-history$/);
          check(tag+' history recompute reproduces or reports expiry, never mismatch',hist!==null&&/reproduced|expired/.test(hist)&&!/mismatch/.test(hist),String(hist));
        }]
      ];
      for(const [view,run] of steps){
        await run();
        await page.waitForTimeout(500);await page.evaluate(()=>window.scrollTo(0,0));
        const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth);
        check(tag+' '+view+' no horizontal page overflow',overflow<=1,overflow+'px');
        const text=await page.evaluate(()=>document.body.innerText);
        check(tag+' '+view+' shows "Powered by CoinGecko"',/Powered by CoinGecko/.test(text));
        // Accessibility baseline: labelled controls, named buttons, one h1 in the visible view, scoped headers.
        const a11y=await page.evaluate(()=>{
          const vis=e=>!!(e.offsetWidth||e.offsetHeight||e.getClientRects().length);
          const unlabeled=[...document.querySelectorAll('input,select')].filter(vis).filter(e=>!e.labels?.length&&!e.getAttribute('aria-label')).length;
          const unnamed=[...document.querySelectorAll('button')].filter(vis).filter(b=>!(b.textContent.trim()||b.getAttribute('aria-label'))).length;
          const h1=[...document.querySelectorAll('h1')].filter(vis).length;
          const th=[...document.querySelectorAll('th')].filter(vis).filter(t=>t.getAttribute('scope')!=='col').length;
          return {lang:document.documentElement.lang,unlabeled,unnamed,h1,th,skip:!!document.querySelector('a.skip[href="#main"]')};
        });
        check(tag+' '+view+' accessibility baseline',a11y.lang==='en'&&!a11y.unlabeled&&!a11y.unnamed&&a11y.h1===1&&!a11y.th&&a11y.skip,JSON.stringify(a11y));
        if(key.length>=8)check(tag+' '+view+' page has no credential',!(await page.content()).includes(key));
        const file=engine+'-'+vp+'-'+view+'.png';
        // caret:'initial' — the default caret hiding injects a <style> element, which this CSP correctly refuses.
        capturing=true;
        await page.screenshot({path:join(out,file),fullPage:vp==='desktop'&&engine==='chromium',caret:'initial'});
        await page.waitForTimeout(100);capturing=false;
        shots.push({file,engine,viewport:vp,view,sha256:sha(await readFile(join(out,file)))});
      }
      // Keyboard-first navigation: number keys switch views.
      await page.locator('body').click({position:{x:2,y:2}}).catch(()=>{});
      await page.keyboard.press('1');await page.waitForTimeout(200);
      check(tag+' keyboard navigation',await page.evaluate(()=>!document.getElementById('observatory').hidden));
      check(tag+' no browser errors',errors.length===0,errors.join(' | '));
      check(tag+' no off-origin requests',offOrigin.length===0,offOrigin.join(' '));
      await ctx.close();
    }
    await browser.close();
  }
  const commit=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  // Tracked files only: a clean tree proves the screenshots came from exactly the candidate commit.
  const dirty=execFileSync('git',['status','--porcelain','--untracked-files=no'],{encoding:'utf8'}).trim();
  const manifest={package:process.env.LT_PACKAGE??'LT-02-R01',kind:'cross-engine browser qualification',generatedAt:new Date().toISOString(),candidateCommit:commit,treeClean:dirty==='',
    dataClass:'observed (live CoinGecko Pro + persistent local store)',engines:versions,viewports:VIEWPORTS,
    store:await store.counts(),chain:await store.verifyChain(),provider:client?.status()??null,
    checks:{total:checks.length,passed:checks.filter(c=>c.ok).length,failed:checks.filter(c=>!c.ok)},
    harnessExclusions:{count:harness.length,reason:'CSP refusal of the stylesheet Playwright injects while capturing WebKit screenshots (not raised by the application; no refusal occurs outside capture).',sample:harness.slice(0,3)},
    screenshots:shots,attribution:'Powered by CoinGecko',restricted:'Screenshots contain CoinGecko data: private repository only (docs/longtail/DATA-RIGHTS.md).'};
  await writeFile(join(out,'browser-manifest.json'),JSON.stringify(manifest,null,1)+'\n');
  console.log(JSON.stringify({out,engines:versions,checks:manifest.checks.total,passed:manifest.checks.passed,failed:manifest.checks.failed.length}));
  if(manifest.checks.failed.length||Object.keys(versions).length!==3)process.exitCode=1;
}finally{server.close();}
