// LT-02-R07: atomic state guard. An append computes its sequence numbers and
// its checkpoint transition from state it read earlier; it may commit only if
// none of that state has changed. The guard validates, inside the committing
// batch, the checkpoint, the failure record, the chain_seq watermark and the
// receipt count, and requires every new sequence number to exceed both the
// watermark and every retained sequence number. Any change makes the append
// retry from current state. Sequence numbers are never reused after retention.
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
const NOW=T0+48*H;
const RET={payloadHours:24,observationHours:24};
const iso=ms=>new Date(ms).toISOString();
const sha=s=>createHash('sha256').update(s).digest('hex');
const rid=i=>String(i).padStart(24,'0');
const entry=(i,at)=>{const data={i},b=JSON.stringify(data);
  return {data,receipt:{id:rid(i),provider:'coingecko-pro',origin:'o',resource:'/api/v3/x'+i,requestedAt:at,receivedAt:at,status:200,bytes:b.length,sha256:sha(b)}};};
const fresh=i=>entry(i,iso(NOW-H/2));
const stale=i=>entry(i,iso(NOW-30*H));// already past the 24 h window

// Engines: node:sqlite and D1 under workerd. Each world gives raw query
// access (q), store factories over a plain and a pausing adapter, and a way to
// run a competitor immediately before the paused append's next receipt batch.
async function sqliteWorld(){
  const db=new DatabaseSync(':memory:');
  return {name:'sqlite',base:sqliteAdapter(db),q:async(sql,p=[])=>db.prepare(sql).all(...p).map(r=>({...r})),close:async()=>{}};
}
let mf=null,mfDir=null,d1n=0;
async function d1World(){
  if(!mf){
    mfDir=mkdtempSync(join(tmpdir(),'lt-seq-d1-'));
    mf=new Miniflare({host:'127.0.0.1',port:0,enableDevRegistry:false,telemetry:{enabled:false},resourcePersistencePath:join(mfDir,'state'),workers:[{config:{
      name:'seq',compatibilityDate:WORKER.compatibilityDate,compatibilityFlags:WORKER.compatibilityFlags,
      manifest:{modulesRoot:mfDir,mainModule:'w.js',modules:{'w.js':{type:'esm',contents:'export default {fetch(){return new Response("")}}'}}},
      env:{T:{type:'d1',id:'seq'}}}}]});
  }
  const d1=await mf.getD1Database('T','seq');
  for(const t of (await d1.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'lt_%'").all()).results)await d1.prepare('DROP TABLE '+t.name).run();
  d1n++;
  return {name:'d1',base:d1Adapter(d1),q:async(sql,p=[])=>(await d1.prepare(sql).bind(...p).all()).results,close:async()=>{}};
}
const ENGINES={sqlite:sqliteWorld,d1:d1World};
test.after(async()=>{if(mf){await mf.dispose();rmSync(mfDir,{recursive:true,force:true});}});

async function world(engine,{keyed}){
  const e=await ENGINES[engine]();
  let before=null;const log=[];
  const paused={...e.base,async batch(list){
    const receipts=list.filter(x=>/^INSERT INTO lt_receipts/.test(x.sql)).map(x=>({id:x.params[0],seq:x.params[1]}));
    if(before&&receipts.length){const f=before;before=null;await f();}
    try{const r=await e.base.batch(list);if(receipts.length)log.push(...receipts);return r;}
    catch(err){throw err;}
  }};
  const w={...e,log,
    open:(key,clock=()=>NOW)=>openStore(e.base,{payloadKey:key,clock,retention:RET}),
    writer:key=>openStore(paused,{payloadKey:key,clock:()=>NOW,retention:RET}),
    pause:f=>{before=f;},
    // Every receipt ever committed (by any writer): id and sequence number.
    committed:[]};
  // Record all committed receipts through the plain adapter as well.
  const plain=e.base;const track={...plain,async batch(list){const r=await plain.batch(list);
    for(const x of list)if(/^INSERT INTO lt_receipts/.test(x.sql))w.committed.push({id:x.params[0],seq:x.params[1]});return r;}};
  const pausedTrack=paused.batch;paused.batch=async list=>{const r=await pausedTrack(list);
    for(const x of list)if(/^INSERT INTO lt_receipts/.test(x.sql))w.committed.push({id:x.params[0],seq:x.params[1]});return r;};
  w.open=(key,clock=()=>NOW)=>openStore(track,{payloadKey:key,clock,retention:RET});
  const s=await w.open(keyed?KEY:null);await s.init();
  for(let i=1;i<=3;i++)await s.appendReceipts([fresh(i)],'r');
  return w;
}
const seqs=async w=>(await w.q('SELECT seq FROM lt_receipts ORDER BY seq')).map(r=>Number(r.seq));
// No sequence number was ever assigned to two different receipts.
function assertNoReuse(w,label){
  const by=new Map();
  for(const {id,seq} of w.committed){const s=Number(seq);if(by.has(s))assert.equal(by.get(s),id,label+': sequence number '+s+' reused');by.set(s,id);}
}

// ══ Exact reproduction ══════════════════════════════════════════════════════
test('R07 reproduction: append → competing append → retention → resumed append never reuses a sequence number',async()=>{
  for(const engine of Object.keys(ENGINES)){
    const w=await world(engine,{keyed:false});let competitor=null;
    w.pause(async()=>{
      await (await w.open(null)).appendReceipts([stale(90)],'r');// competing append, already expired
      competitor=Number((await w.q('SELECT seq FROM lt_receipts WHERE id=?',[rid(90)]))[0].seq);
      const r=await (await w.open(null)).applyRetention();// retention removes it
      assert.equal(r.receipts,1);
    });
    await (await w.writer(null)).appendReceipts([fresh(91)],'r');
    const mine=Number((await w.q('SELECT seq FROM lt_receipts WHERE id=?',[rid(91)]))[0].seq);
    assert.equal(competitor,4,engine);
    assert.notEqual(mine,competitor,engine+': sequence number '+competitor+' reused after retention');
    assert.equal(mine,5,engine);
    assertNoReuse(w,engine);
  }
});

// Sequence numbers increase strictly in commit order across every writer, so
// none is ever reused, whatever has expired in between.
function assertMonotonic(w,label){
  assertNoReuse(w,label);
  const s=w.committed.map(x=>Number(x.seq));
  for(let i=1;i<s.length;i++)assert.ok(s[i]>s[i-1],label+': sequence '+s[i]+' committed after '+s[i-1]);
}
async function assertHealthy(w,label,{keyed}){
  assert.equal((await w.q("SELECT COUNT(*) n FROM lt_meta WHERE key='chain_failure'"))[0].n,0,label+': no failure recorded');
  assert.equal((await w.q('SELECT COUNT(*) n FROM lt_guard'))[0].n,0,label);
  const u=await (await w.open(null)).verifyChain();assert.equal(u.ok,true,label+': '+u.reason);
  if(keyed){const v=await (await w.open(KEY)).verifyChain();assert.equal(v.ok,true,label+' (keyed): '+v.reason);}
}

// Competing operations run while the writer is paused before its commit.
let n=500;
const COMPETITORS={
  'append':(w,key)=>w.open(key).then(s=>s.appendReceipts([fresh(++n)],'r')),
  'expired append':(w,key)=>w.open(key).then(s=>s.appendReceipts([stale(++n)],'r')),
  'multi-batch append':(w,key)=>w.open(key).then(s=>s.appendReceipts(Array.from({length:170},()=>fresh(++n)),'r')),
  'retention':(w,key)=>w.open(key).then(s=>s.applyRetention()),
  'retention after expiry':(w,key)=>w.open(key,()=>NOW+30*H).then(s=>s.applyRetention()),
  'init':(w,key)=>w.open(key).then(s=>s.init())
};

test('R07 every pair of competing operations during a paused append, keyed and keyless, SQLite: strictly increasing sequence numbers',async()=>{
  const names=Object.keys(COMPETITORS);let runs=0;
  for(const keyed of [false,true])for(const a of names)for(const b of names){
    const key=keyed?KEY:null;const w=await world('sqlite',{keyed});const label=(keyed?'keyed':'keyless')+': '+a+' → '+b;
    w.pause(async()=>{await COMPETITORS[a](w,key);await COMPETITORS[b](w,key);});
    const mine=++n;
    await (await w.writer(key)).appendReceipts([fresh(mine)],'r');
    assertMonotonic(w,label);
    assert.ok(w.committed.some(x=>x.id===rid(mine)),label+': the paused append committed after retrying');
    await assertHealthy(w,label,{keyed});
    runs++;
  }
  assert.equal(runs,2*36);
});

test('R07 the same competitors on D1 under workerd, keyed and keyless',async()=>{
  for(const keyed of [false,true])for(const [a,b] of [['expired append','retention'],['append','retention after expiry'],['multi-batch append','retention'],['init','expired append']]){
    const key=keyed?KEY:null;const w=await world('d1',{keyed});const label='d1 '+(keyed?'keyed':'keyless')+': '+a+' → '+b;
    w.pause(async()=>{await COMPETITORS[a](w,key);await COMPETITORS[b](w,key);});
    await (await w.writer(key)).appendReceipts([fresh(++n)],'r');
    assertMonotonic(w,label);await assertHealthy(w,label,{keyed});
  }
});

test('R07 key transitions racing a paused append never reuse numbers or record a false failure',async()=>{
  for(const engine of Object.keys(ENGINES)){
    // Keyless store; the key arrives (keyed init re-checkpoints) while a
    // keyless append is paused: the append retries and releases again.
    {
      const w=await world(engine,{keyed:false});
      w.pause(async()=>{const k=await w.open(KEY);await k.applyRetention();assert.equal(JSON.parse((await w.q("SELECT value FROM lt_meta WHERE key='chain_checkpoint'"))[0].value).state,'receipt');});
      await (await w.writer(null)).appendReceipts([fresh(++n)],'r');
      assertMonotonic(w,engine+' keyless→keyed');await assertHealthy(w,engine+' keyless→keyed',{keyed:true});
    }
    // Keyed store; a keyless writer appends while a keyed append is paused:
    // the keyed append retries and is refused (released), nothing recorded.
    {
      const w=await world(engine,{keyed:true});
      w.pause(()=>COMPETITORS['expired append'](w,null).then(()=>w.open(null)).then(s=>s.applyRetention()));
      await assert.rejects((await w.writer(KEY)).appendReceipts([fresh(++n)],'r'),/released/);
      assertMonotonic(w,engine+' keyed→keyless');await assertHealthy(w,engine+' keyed→keyless',{keyed:true});
      // Maintenance with the key re-checkpoints, and numbering continues.
      await (await w.open(KEY)).applyRetention();
      await (await w.open(KEY)).appendReceipts([fresh(++n)],'r');
      assertMonotonic(w,engine+' re-keyed');await assertHealthy(w,engine+' re-keyed',{keyed:true});
    }
  }
});

test('R07 a keyless store carries a checkpoint record from its first initialisation; the key then arrives through maintenance, never as a false failure',async()=>{
  for(const engine of Object.keys(ENGINES)){
    const w=await world(engine,{keyed:false});
    const cp=JSON.parse((await w.q("SELECT value FROM lt_meta WHERE key='chain_checkpoint'"))[0].value);
    assert.deepEqual([cp.state,cp.seq],['released',3]);
    // Key added: appends wait for maintenance; nothing is recorded.
    await assert.rejects((await w.open(KEY)).appendReceipts([fresh(++n)],'r'),/released/);
    await (await w.open(KEY)).applyRetention();
    await (await w.open(KEY)).appendReceipts([fresh(++n)],'r');
    await assertHealthy(w,engine,{keyed:true});
    // LT-02-R08: a v2 store without any checkpoint record (written by earlier
    // code, or one whose record was removed) is not converted by keyless
    // maintenance, which cannot tell the two apart; with the key it is a
    // failure (fail closed).
    const old=await world(engine,{keyed:false});
    await old.q("DELETE FROM lt_meta WHERE key='chain_checkpoint'");
    await (await old.open(null)).applyRetention();
    assert.equal((await old.q("SELECT COUNT(*) n FROM lt_meta WHERE key='chain_checkpoint'"))[0].n,0,engine+': not converted');
    await (await old.open(KEY)).applyRetention();
    assert.equal((await old.q("SELECT COUNT(*) n FROM lt_meta WHERE key='chain_failure'"))[0].n,1,engine+': fail closed with the key');
    // A checkpoint removed from an initialised keyed store is a failure.
    const t=await world(engine,{keyed:true});
    await t.q("DELETE FROM lt_meta WHERE key='chain_checkpoint'");
    await (await t.open(KEY)).applyRetention();
    assert.equal((await t.q("SELECT COUNT(*) n FROM lt_meta WHERE key='chain_failure'"))[0].n,1,engine+': removal recorded');
    await (await t.open(KEY)).init();
    assert.equal((await (await t.open(KEY)).verifyChain()).ok,false,engine+': never re-bootstrapped');
  }
});

test('R07 healthy concurrent writers all commit with contiguous numbers, alongside retention',async()=>{
  for(const engine of Object.keys(ENGINES))for(const keyed of [false,true]){
    const key=keyed?KEY:null;const w=await world(engine,{keyed});const label=engine+' '+(keyed?'keyed':'keyless');
    const writers=await Promise.all(Array.from({length:12},()=>w.open(key)));
    const ids=Array.from({length:12},()=>++n);
    await Promise.all([...writers.map((s,i)=>s.appendReceipts([fresh(ids[i])],'r')),w.open(key).then(s=>s.applyRetention())]);
    assert.deepEqual(await seqs(w),Array.from({length:15},(_,i)=>i+1),label+': contiguous');
    assertMonotonic(w,label);await assertHealthy(w,label,{keyed});
    if(keyed)assert.equal((await (await w.open(KEY)).verifyChain()).verified,true,label);
  }
});
