// LT-02-R08: missing-checkpoint lifecycle. Removing the checkpoint of an
// initialised store, followed by any keyless operation, key restoration and
// receipt expiry, must never bring the chain back to verified. A missing
// checkpoint is a verification failure with the key; a keyless operation
// cannot tell it from a legitimate state and therefore never creates a
// released checkpoint from it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Miniflare} from 'miniflare';
import {openStore,sqliteAdapter,d1Adapter} from '../src/longtail/store.mjs';
import {WORKER} from '../scripts/build-longtail-worker.mjs';

const KEY=Buffer.alloc(32,11).toString('base64');
const H=3600000;
const T0=Date.parse('2026-12-09T00:00:00.000Z');
const RET={payloadHours:24,observationHours:24};
const iso=ms=>new Date(ms).toISOString();
const sha=s=>createHash('sha256').update(s).digest('hex');
const rid=i=>String(i).padStart(24,'0');
const entry=(i,at)=>{const data={i},b=JSON.stringify(data);
  return {data,receipt:{id:rid(i),provider:'coingecko-pro',origin:'o',resource:'/api/v3/x'+i,requestedAt:at,receivedAt:at,status:200,bytes:b.length,sha256:sha(b)}};};

let mf=null,mfDir=null;
async function engine(name){
  if(name==='sqlite'){const db=new DatabaseSync(':memory:');return {adapter:sqliteAdapter(db),fresh:async()=>sqliteAdapter(new DatabaseSync(':memory:'))};}
  if(!mf){
    mfDir=mkdtempSync(join(tmpdir(),'lt-mcp-d1-'));
    mf=new Miniflare({host:'127.0.0.1',port:0,enableDevRegistry:false,telemetry:{enabled:false},resourcePersistencePath:join(mfDir,'state'),workers:[{config:{
      name:'mcp',compatibilityDate:WORKER.compatibilityDate,compatibilityFlags:WORKER.compatibilityFlags,
      manifest:{modulesRoot:mfDir,mainModule:'w.js',modules:{'w.js':{type:'esm',contents:'export default {fetch(){return new Response("")}}'}}},
      env:{A:{type:'d1',id:'mcp-a'},B:{type:'d1',id:'mcp-b'}}}}]});
  }
  const wipe=async d1=>{for(const t of (await d1.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all()).results)await d1.prepare('DROP TABLE '+t.name).run();return d1;};
  const a=await wipe(await mf.getD1Database('A','mcp'));
  return {adapter:d1Adapter(a),fresh:async()=>d1Adapter(await wipe(await mf.getD1Database('B','mcp')))};
}
test.after(async()=>{if(mf){await mf.dispose();rmSync(mfDir,{recursive:true,force:true});}});

// A keyed store with three receipts, then its checkpoint removed.
async function world(name){
  const e=await engine(name);
  const w={now:T0+48*H,adapter:e.adapter,fresh:e.fresh,n:10};
  w.open=key=>openStore(w.adapter,{payloadKey:key,clock:()=>w.now,retention:RET});
  w.q=(sql,p=[])=>w.adapter.all(sql,p);
  w.x=(sql,p=[])=>w.adapter.batch([{sql,params:p}]);
  const k=await w.open(KEY);await k.init();
  for(let i=1;i<=3;i++)await k.appendReceipts([entry(i,iso(w.now-(4-i)*H))],'r');
  assert.equal((await k.verifyChain()).verified,true);
  await w.x("DELETE FROM lt_meta WHERE key='chain_checkpoint'");
  return w;
}
// Keyless operations an attacker or an outage could interpose.
const KEYLESS={
  'keyless maintenance':async w=>(await w.open(null)).applyRetention(),
  'keyless append':async w=>(await w.open(null)).appendReceipts([entry(++w.n,iso(w.now))],'r'),
  'keyless init':async w=>(await w.open(null)).init(),
  'keyless backup, keyless restore':async w=>{const b=await (await w.open(null)).backup();w.adapter=await w.fresh();const t=await w.open(null);await t.init();await t.restore(b.body,b.manifest);},
  'keyless backup, keyed restore':async w=>{const b=await (await w.open(null)).backup();w.adapter=await w.fresh();const t=await w.open(KEY);await t.init();await t.restore(b.body,b.manifest).catch(()=>{});},
  'store version removed, keyed init':async w=>{await w.x("DELETE FROM lt_meta WHERE key='store_version'");await (await w.open(KEY)).init().catch(()=>{});}
};
const attempt=p=>p.then(()=>'done',e=>'refused: '+e.message.slice(0,50));
// Key restoration, maintenance and expiry: never verified again.
async function lifecycle(w,label){
  const steps=[];
  const check=async where=>{const v=await (await w.open(KEY)).verifyChain();assert.equal(v.verified,false,label+' → '+steps.join(' → ')+' → '+where+': verified restored');assert.equal(v.ok,false,label+' → '+where+': missing checkpoint not reported as a failure ('+v.reason+')');};
  await check('key restored');
  steps.push('keyed maintenance '+await attempt((await w.open(KEY)).applyRetention()));await check('maintenance');
  steps.push('keyed init '+await attempt((await w.open(KEY)).init()));await check('init');
  w.now+=30*H;
  steps.push('expiry, keyed maintenance '+await attempt((await w.open(KEY)).applyRetention()));
  steps.push('keyed append '+await attempt((await w.open(KEY)).appendReceipts([entry(++w.n,iso(w.now))],'r')));
  await check('expiry');
  w.now+=30*H;await attempt((await w.open(KEY)).applyRetention());await attempt((await w.open(KEY)).appendReceipts([entry(++w.n,iso(w.now))],'r'));
  await check('second expiry');
}

test('R08 reproduction: missing checkpoint → keyless maintenance → key restored → expiry never returns to verified (SQLite and D1)',async()=>{
  for(const name of ['sqlite','d1']){
    const w=await world(name);
    await KEYLESS['keyless maintenance'](w);
    await lifecycle(w,name+': keyless maintenance');
  }
});

test('R08 every keyless operation after a missing checkpoint, then key restoration and expiry (SQLite and D1)',async()=>{
  for(const name of ['sqlite','d1'])for(const [op,run] of Object.entries(KEYLESS)){
    const w=await world(name);
    await attempt(run(w));
    await lifecycle(w,name+': '+op);
  }
});

test('R08 control: with the checkpoint intact, the same keyless operations still return to verified after key restoration and expiry (SQLite and D1)',async()=>{
  for(const name of ['sqlite','d1'])for(const op of Object.keys(KEYLESS).filter(o=>!/store version/.test(o))){
    const e=await engine(name);
    const w={now:T0+48*H,adapter:e.adapter,fresh:e.fresh,n:10};
    w.open=key=>openStore(w.adapter,{payloadKey:key,clock:()=>w.now,retention:RET});
    const k=await w.open(KEY);await k.init();
    for(let i=1;i<=3;i++)await k.appendReceipts([entry(i,iso(w.now-(4-i)*H))],'r');
    const r=await attempt(KEYLESS[op](w));
    const label=name+': '+op+' ('+r+')';
    await (await w.open(KEY)).applyRetention();
    w.now+=30*H;await (await w.open(KEY)).applyRetention();
    await (await w.open(KEY)).appendReceipts([entry(++w.n,iso(w.now))],'r');
    const v=await (await w.open(KEY)).verifyChain();
    assert.equal(v.verified,true,label+': '+v.reason);
    assert.equal((await w.adapter.all("SELECT COUNT(*) n FROM lt_meta WHERE key='chain_failure'"))[0].n,0,label);
  }
});

test('R08 a fresh store gets its first checkpoint at initialisation; a removed one is never re-created by a later init (SQLite and D1)',async()=>{
  for(const name of ['sqlite','d1']){
    for(const key of [null,KEY]){
      const e=await engine(name);
      const s=await openStore(e.adapter,{payloadKey:key,clock:()=>T0,retention:RET});const r=await s.init();
      const cp=JSON.parse((await e.adapter.all("SELECT value FROM lt_meta WHERE key='chain_checkpoint'"))[0].value);
      assert.equal(cp.state,key?'genesis':'released',name);if(key)assert.equal(r.chainBootstrap.state,'genesis');
      // A second initialisation never re-creates a removed record.
      await e.adapter.batch([{sql:"DELETE FROM lt_meta WHERE key='chain_checkpoint'",params:[]}]);
      await (await openStore(e.adapter,{payloadKey:key,clock:()=>T0,retention:RET})).init();
      assert.equal((await e.adapter.all("SELECT COUNT(*) n FROM lt_meta WHERE key='chain_checkpoint'"))[0].n,0,name+': not re-created');
    }
  }
});
