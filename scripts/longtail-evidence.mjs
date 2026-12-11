#!/usr/bin/env node
// LT-01 live evidence run. Starts the Long Tail server against the real
// CoinGecko Pro API, exercises every experience through HTTP and a real
// browser at desktop, tablet and mobile widths, verifies provenance, and writes
// a manifest of SHA-256 fingerprints. Requires CG_API_KEY via protected
// injection; the key value is never written.
//   CG_API_KEY=… npm run longtail:evidence -- docs/longtail/evidence/LT-01
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {start} from '../src/longtail/server.mjs';

const out=resolve(process.argv[2]??'data/longtail-evidence');
await mkdir(out,{recursive:true});
const sha=b=>createHash('sha256').update(b).digest('hex');
const key=process.env.CG_API_KEY??'';
const {server,url,client}=await start({env:{...process.env,LT_PORT:'0'}});
const checks=[];const check=(name,ok,detail)=>{checks.push({name,ok:!!ok,detail});if(!ok)console.error('FAIL',name,detail??'');};
const api=async p=>{const r=await fetch(url+p);const t=await r.text();check('no credential in '+p,!key||key.length<8||!t.includes(key));return {status:r.status,body:JSON.parse(t)};};

try{
  const runs={};
  const obs=await api('/api/observatory?network=solana');runs.observatory=obs.body;
  // The pool comes from this run's observation only: no embedded fallback value.
  const pool=obs.body.pools?.find(p=>p.source==='trending'&&p.reserveUsd>100000)?.address??obs.body.pools?.find(p=>p.reserveUsd>0)?.address;
  if(!pool)throw Error('no observed pool with reserve in this run');
  runs.fingerprint=(await api('/api/fingerprint?a=pool:solana:'+pool+'&b=coin:nvidia-xstock&hours=168')).body;
  runs.equityFingerprint=(await api('/api/fingerprint?a=coin:nvidia-xstock&b=coin:nvidia-bstocks&hours=168')).body;
  runs.dislocation=(await api('/api/dislocation?coin=nvidia-xstock&threshold=50')).body;
  runs.equities=(await api('/api/equities')).body;
  for(const [k,d] of Object.entries(runs)){
    check(k+' returned observed data',d.dataClass==='observed'&&!d.error,d.error);
    check(k+' cites provider receipts',d.sources?.length>0);
    check(k+' carries CoinGecko attribution',d.attribution?.name==='CoinGecko');
    for(const s of d.sources??[]){
      const e=(await api('/api/evidence/'+s.id)).body;
      check(k+' receipt '+s.id+' verified',e.verified===true&&e.receipt.sha256===s.sha256&&e.receipt.origin==='https://pro-api.coingecko.com');
    }
  }
  check('observatory has pools',runs.observatory.universe?.pools>0);
  check('fingerprint compared aligned hours',runs.fingerprint.comparison?.alignedHours>0);
  check('dislocation has eligible venues',runs.dislocation.summary?.eligible>1);
  check('dislocation has cross-chain observations',runs.dislocation.chains?.length>0);
  check('equities has multi-wrapper names',runs.equities.multiWrapper>0);

  // Browser qualification.
  const require=createRequire(import.meta.url);
  let playwright;try{playwright=require('playwright');}catch{playwright=require('/opt/node22/lib/node_modules/playwright');}
  const browser=await playwright.chromium.launch();
  const shots=[];
  const viewports={desktop:{width:1440,height:900},tablet:{width:834,height:1112},mobile:{width:390,height:844}};
  for(const [vp,size] of Object.entries(viewports)){
    const page=await browser.newPage({viewport:size,deviceScaleFactor:1});
    const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')errors.push(m.text());});
    const blocked=[];page.on('request',r=>{if(!r.url().startsWith(url))blocked.push(r.url());});
    await page.goto(url+'/#observatory');await page.waitForSelector('#obs-table tbody tr',{timeout:120000});
    const steps=[
      ['observatory',async()=>{}],
      ['fingerprint',async()=>{await page.evaluate(()=>{location.hash='fingerprint';});await page.fill('#fp-a','pool:solana:'+pool);await page.fill('#fp-b','coin:nvidia-xstock');await page.click('#fp-form button[type=submit]');await page.waitForSelector('#fp-table tbody tr',{timeout:120000});}],
      ['dislocation',async()=>{await page.evaluate(()=>{location.hash='dislocation';});await page.click('#dl-form button[type=submit]');await page.waitForSelector('#dl-table tbody tr',{timeout:120000});await page.click('#eq-load');await page.waitForSelector('#eq-table tbody tr',{timeout:120000});}],
      ['evidence',async()=>{await page.evaluate(()=>{location.hash='evidence';});await page.waitForSelector('#ev-table tbody tr.clickable',{timeout:60000});await page.click('#ev-table tbody tr.clickable');await page.waitForFunction(()=>document.getElementById('ev-verified').textContent.includes('verified'),null,{timeout:60000});}]
    ];
    for(const [view,run] of steps){
      await run();await page.waitForTimeout(700);await page.evaluate(()=>window.scrollTo(0,0));
      const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth);
      check(vp+' '+view+' has no horizontal page overflow',overflow<=1,overflow+'px');
      const text=await page.evaluate(()=>document.body.innerText);
      check(vp+' '+view+' shows CoinGecko attribution',/Market data provided by\s+CoinGecko/.test(text));
      if(key.length>=8)check(vp+' '+view+' page has no credential',!(await page.content()).includes(key));
      const file=vp+'-'+view+'.png';
      await page.screenshot({path:join(out,file),fullPage:vp==='desktop'});
      shots.push({file,viewport:vp,view,sha256:sha(await readFile(join(out,file)))});
    }
    check(vp+' no browser errors',errors.length===0,errors.join(' | '));
    check(vp+' no off-origin requests',blocked.length===0,blocked.join(' '));
    await page.close();
  }
  await browser.close();

  const commit=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  const manifest={
    package:'LT-01',product:'aftermarket-longtail',generatedAt:new Date().toISOString(),baseCommit:commit,
    dataClass:'observed',provider:client.status(),browser:'chromium '+browser.version?.()??'chromium',
    checks:{total:checks.length,passed:checks.filter(c=>c.ok).length,failed:checks.filter(c=>!c.ok)},
    analyses:Object.fromEntries(Object.entries(runs).map(([k,d])=>[k,{method:d.method,seal:d.seal,generatedAt:d.generatedAt,sources:d.sources.map(s=>({resource:s.resource,sha256:s.sha256,receivedAt:s.receivedAt}))}])),
    highlights:{
      observatory:{pools:runs.observatory.universe.pools,totalReserveUsd:runs.observatory.universe.totalReserveUsd,venueHhi:runs.observatory.venues.hhi,medianReserveUsd:runs.observatory.liquidity.p50},
      fingerprint:{markets:runs.fingerprint.markets.map(m=>({ref:m.ref,label:m.label,fingerprintId:m.fingerprintId,coverage:m.profile.coverage})),comparison:runs.fingerprint.comparison&&{alignedHours:runs.fingerprint.comparison.alignedHours,returnCorrelation:runs.fingerprint.comparison.returnCorrelation,profileSimilarity:runs.fingerprint.comparison.profileSimilarity}},
      equityWrappers:{markets:runs.equityFingerprint.markets.map(m=>m.label),returnCorrelation:runs.equityFingerprint.comparison?.returnCorrelation},
      dislocation:{coin:runs.dislocation.coin,referenceUsd:runs.dislocation.referenceUsd,summary:runs.dislocation.summary,chains:runs.dislocation.chains.map(c=>({network:c.network,priceUsd:c.priceUsd,deviationBps:c.deviationBps,exclusion:c.exclusion}))},
      equities:{tokens:runs.equities.tokens,underlyings:runs.equities.underlyings,multiWrapper:runs.equities.multiWrapper,medianDispersionBps:runs.equities.medianDispersionBps,top:runs.equities.items.slice(0,5).map(u=>({underlying:u.underlying,wrappers:u.wrappers,dispersionBps:u.dispersionBps}))}
    },
    screenshots:shots,
    attribution:'Market data provided by CoinGecko (https://www.coingecko.com/en/api)'
  };
  await writeFile(join(out,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');
  console.log(JSON.stringify({out,checks:manifest.checks.total,passed:manifest.checks.passed,failed:manifest.checks.failed.length,requests:manifest.provider.stats.requests},null,2));
  if(manifest.checks.failed.length)process.exitCode=1;
}finally{server.close();}
