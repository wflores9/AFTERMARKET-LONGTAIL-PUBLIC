// LT-02-R06: concurrent write guard.
// An append reads the chain state, then commits in one atomic batch. If
// another writer records an integrity failure in between (without moving the
// checkpoint), the append must not commit: the batch guard requires both an
// unchanged checkpoint and the absence of a recorded failure. The interleaving
// is made deterministic by pausing the append immediately before its commit.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {openStore,sqliteAdapter,d1Adapter} from '../src/longtail/store.mjs';
import {Miniflare} from 'miniflare';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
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

// An adapter that runs `before()` once, immediately before the first batch
// that inserts receipts, i.e. after the append has read the chain state and
// before it commits. Every batch outcome is logged.
function pausing(db){
  const base=sqliteAdapter(db);const log=[];let before=null;
  return {log,pauseNextCommit:f=>{before=f;},adapter:{...base,async batch(list){
    if(before&&list.some(x=>/^INSERT INTO lt_receipts/.test(x.sql))){const f=before;before=null;await f();}
    try{const r=await base.batch(list);log.push({receipts:list.filter(x=>/^INSERT INTO lt_receipts/.test(x.sql)).length,ok:true});return r;}
    catch(e){log.push({receipts:list.filter(x=>/^INSERT INTO lt_receipts/.test(x.sql)).length,ok:false,error:e.message});throw e;}
  }}};
}
const snapshot=db=>({
  receipts:db.prepare('SELECT seq,id,chain FROM lt_receipts ORDER BY seq').all().map(r=>({...r})),
  anchors:db.prepare('SELECT * FROM lt_chain_anchors ORDER BY seq').all().map(r=>({...r})),
  meta:db.prepare("SELECT key,value FROM lt_meta WHERE key<>'chain_failure' ORDER BY key").all().map(r=>({...r})),
  guard:db.prepare('SELECT COUNT(*) n FROM lt_guard').get().n,
  runs:db.prepare('SELECT COUNT(*) n FROM lt_pool_obs').get().n
});

// A keyed store with three fresh receipts; an interior receipt is then
// forged, which a keyed full verification detects but which leaves the
// checkpoint and the newest receipt untouched (so the append's own tail check
// passes and only the recorded failure can stop it).
async function setup(){
  const now=T0+48*H,db=new DatabaseSync(':memory:');
  const k=await openStore(sqliteAdapter(db),{payloadKey:KEY,clock:()=>now,retention:RET});await k.init();
  for(let i=1;i<=3;i++)await k.appendReceipts([entry(i,iso(now-(4-i)*H))],'r');
  db.exec("UPDATE lt_receipts SET resource='/forged' WHERE seq=1");
  const p=pausing(db);
  const writer=key=>openStore(p.adapter,{payloadKey:key,clock:()=>now,retention:RET});
  const other=key=>openStore(sqliteAdapter(db),{payloadKey:key,clock:()=>now,retention:RET});
  return {db,now,p,writer,other};
}
// Ways another writer records a failure without moving the checkpoint.
const RECORDERS={
  'keyed maintenance':async o=>(await o(KEY)).applyRetention(),
  'keyed init':async o=>(await o(KEY)).init(),
  'keyed backup':async o=>(await o(KEY)).backup().catch(()=>{})
};
const failureRecorded=db=>db.prepare("SELECT COUNT(*) n FROM lt_meta WHERE key='chain_failure'").get().n===1;

test('R06 reproduction: an append paused before commit cannot commit after maintenance records a failure (keyed and keyless)',async()=>{
  for(const key of [KEY,null]){
    const w=await setup();
    const cpBefore=w.db.prepare("SELECT value FROM lt_meta WHERE key='chain_checkpoint'").get().value;
    w.p.pauseNextCommit(async()=>{
      await RECORDERS['keyed maintenance'](w.other);
      assert.equal(failureRecorded(w.db),true,'failure recorded during the pause');
      assert.equal(w.db.prepare("SELECT value FROM lt_meta WHERE key='chain_checkpoint'").get().value,cpBefore,'checkpoint unchanged by the recording');
      before=snapshot(w.db);
    });
    let before;
    const r=await (await w.writer(key)).appendReceipts([entry(50,iso(w.now))],'r').then(()=>'committed',e=>e.message);
    const label=key?'keyed':'keyless';
    assert.notEqual(r,'committed',label+' append committed after the failure was recorded');
    assert.match(r,/integrity failure recorded/,label);
    assert.deepEqual(snapshot(w.db),before,label+': no partial write');
    assert.equal(w.p.log.some(b=>b.ok&&b.receipts>0),false,label+': no receipt batch committed');
  }
});

const many=(from,n,at)=>Array.from({length:n},(_,i)=>entry(from+i,at));

test('R06 every failure recorder × keyed and keyless × single and multi-batch appends: the paused append never commits',async()=>{
  for(const [rname,record] of Object.entries(RECORDERS))for(const key of [KEY,null])for(const n of [1,200]){
    const w=await setup();const label=rname+' / '+(key?'keyed':'keyless')+' / '+n+' receipts';
    // The comparison point is the state right after the other writer's own
    // writes, i.e. what is there when the paused append tries to commit.
    let before;
    w.p.pauseNextCommit(async()=>{await record(w.other);assert.equal(failureRecorded(w.db),true,label+': recorded');before=snapshot(w.db);});
    const r=await (await w.writer(key)).appendReceipts(many(1000,n,iso(w.now)),'r').then(()=>'committed',e=>e.message);
    assert.match(r,/integrity failure recorded/,label);
    assert.deepEqual(snapshot(w.db),before,label+': nothing written');
    assert.equal(w.p.log.filter(b=>b.receipts>0).every(b=>!b.ok),true,label);
  }
});

test('R06 a failure recorded between two batches of one append stops the second batch; the first stays whole',async()=>{
  for(const key of [KEY,null]){
    const w=await setup();const label=key?'keyed':'keyless';
    const s=await w.writer(key);
    // Pause before the second receipt batch (the first commits normally).
    let seen=0;const base=w.p.adapter.batch;
    w.p.adapter.batch=async list=>{if(list.some(x=>/^INSERT INTO lt_receipts/.test(x.sql))&&++seen===2)await RECORDERS['keyed maintenance'](w.other);return base(list);};
    const r=await s.appendReceipts(many(2000,200,iso(w.now)),'r').then(()=>'committed',e=>e.message);
    assert.match(r,/integrity failure recorded/,label);
    const rows=w.db.prepare('SELECT seq FROM lt_receipts ORDER BY seq').all().map(x=>Number(x.seq));
    assert.deepEqual(rows,Array.from({length:3+80},(_,i)=>i+1),label+': exactly the first batch of 80 was committed before the failure');
    const cp=JSON.parse(w.db.prepare("SELECT value FROM lt_meta WHERE key='chain_checkpoint'").get().value);
    assert.equal(cp.seq,83,label+': the checkpoint matches the committed batch (no torn state)');
    if(!key)assert.equal(Number(w.db.prepare("SELECT value FROM lt_meta WHERE key='chain_seq'").get().value),83);
    assert.equal(w.db.prepare('SELECT COUNT(*) n FROM lt_guard').get().n,0);
    assert.equal((await (await w.other(KEY)).verifyChain()).ok,false,label+': the failure stands');
  }
});

test('R06 persistRun: a run whose append is rejected writes no receipts and no observations',async()=>{
  for(const key of [KEY,null]){
    const w=await setup();const label=key?'keyed':'keyless';
    let before;
    w.p.pauseNextCommit(async()=>{await RECORDERS['keyed maintenance'](w.other);before=snapshot(w.db);});
    const at=iso(w.now),e=entry(3000,at);
    const obs=[{network:'solana',address:'Q'.repeat(42),observed_at:at,known_at:at,source:'new',reserve_usd:5000,trades1h:0,receipt_id:e.receipt.id}];
    await assert.rejects((await w.writer(key)).persistRun({run:{id:'run-'+label,kind:'t',origin:'test',startedAt:at},entries:[e],obs:{lt_pool_obs:obs}}),/integrity failure recorded/);
    const after=snapshot(w.db);
    assert.deepEqual(after.receipts,before.receipts,label);assert.equal(after.runs,0,label+': no observations');
    assert.equal(w.db.prepare("SELECT status FROM lt_runs WHERE id=?").get('run-'+label).status,'writing',label+': only the run marker, which recover() marks interrupted');
  }
});

test('R06 keyed checkpoint transitions racing a recorded failure write nothing; retention still removes expired data',async()=>{
  // Maintenance with anchoring, paused before its batch.
  {
    const w=await setup();
    w.db.exec("UPDATE lt_receipts SET resource='/api/v3/x1' WHERE seq=1");// intact chain
    let paused=false;const base=w.p.adapter.batch;
    w.p.adapter.batch=async list=>{
      if(!paused&&list.some(x=>/^DELETE FROM lt_receipts/.test(x.sql))){paused=true;
        w.db.prepare("INSERT INTO lt_meta(key,value) VALUES('chain_failure',?)").run(JSON.stringify({state:'failed',reason:'recorded concurrently by another writer'}));}
      return base(list);
    };
    const later=await openStore(w.p.adapter,{payloadKey:KEY,clock:()=>w.now+30*H,retention:RET});
    const r=await later.applyRetention();
    assert.equal(r.receipts,3,'expired rows still removed');
    assert.equal(r.chain.failureRecorded,true);
    assert.equal(w.db.prepare('SELECT COUNT(*) n FROM lt_chain_anchors').get().n,0);
    const cp=JSON.parse(w.db.prepare("SELECT value FROM lt_meta WHERE key='chain_checkpoint'").get().value);
    assert.equal(cp.state,'released','no keyed checkpoint written after the failure');
  }
  // Re-checkpointing a released store, paused before its batch.
  for(const op of ['init','applyRetention']){
    const w=await setup();
    w.db.exec("UPDATE lt_receipts SET resource='/api/v3/x1' WHERE seq=1");// intact
    await (await w.other(null)).appendReceipts([entry(70,iso(w.now))],'r');// released
    const released=w.db.prepare("SELECT value FROM lt_meta WHERE key='chain_checkpoint'").get().value;
    const base=w.p.adapter.batch;let paused=false;
    w.p.adapter.batch=async list=>{
      if(!paused&&list.some(x=>x.sql==='DELETE FROM lt_chain_anchors')){paused=true;
        w.db.prepare("INSERT INTO lt_meta(key,value) VALUES('chain_failure',?)").run(JSON.stringify({state:'failed',reason:'recorded concurrently by another writer'}));}
      return base(list);
    };
    const out=await (await w.writer(KEY))[op]();
    assert.equal(paused,true,op+': the re-checkpoint batch was reached');
    assert.equal(w.db.prepare("SELECT value FROM lt_meta WHERE key='chain_checkpoint'").get().value,released,op+': still released, nothing written');
    if(op==='init')assert.match(out.chainFailure,/concurrently/);
    assert.equal((await (await w.other(KEY)).verifyChain()).ok,false,op);
  }
});

test('R06 control: concurrent writes that record no failure still commit, keyed and keyless',async()=>{
  for(const key of [KEY,null]){
    const w=await setup();const label=key?'keyed':'keyless';
    w.db.exec("UPDATE lt_receipts SET resource='/api/v3/x1' WHERE seq=1");// intact chain
    // (a) maintenance on an intact chain during the pause: nothing recorded, append commits.
    w.p.pauseNextCommit(async()=>{await (await w.other(KEY)).applyRetention();assert.equal(failureRecorded(w.db),false);});
    await (await w.writer(key)).appendReceipts([entry(80,iso(w.now))],'r');
    // (b) another append moves the checkpoint during the pause: the guard
    // aborts, the append retries from the new tail and both commit in order.
    w.p.pauseNextCommit(()=>w.other(key).then(o=>o.appendReceipts([entry(81,iso(w.now))],'r')));
    await (await w.writer(key)).appendReceipts([entry(82,iso(w.now))],'r');
    const rows=w.db.prepare('SELECT seq,id FROM lt_receipts ORDER BY seq').all().map(r=>[Number(r.seq),r.id]);
    assert.deepEqual(rows.slice(3).map(r=>r[1]),[rid(80),rid(81),rid(82)],label);
    assert.deepEqual(rows.map(r=>r[0]),[1,2,3,4,5,6],label+': contiguous');
    assert.equal(failureRecorded(w.db),false,label);
    const v=await (await w.other(KEY)).verifyChain();
    assert.equal(v.ok,true,label+': '+v.reason);
    if(key)assert.equal(v.verified,true,label);
  }
});

// The same interleaving against the real D1 engine (workerd under Miniflare),
// which executes the guard inside its batch transaction.
test('R06 D1: the paused append is rejected after a concurrent failure, keyed and keyless, with no partial write',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'lt-guard-d1-'));
  const mf=new Miniflare({host:'127.0.0.1',port:0,enableDevRegistry:false,telemetry:{enabled:false},resourcePersistencePath:join(dir,'state'),workers:[{config:{
    name:'guard',compatibilityDate:WORKER.compatibilityDate,compatibilityFlags:WORKER.compatibilityFlags,
    manifest:{modulesRoot:dir,mainModule:'w.js',modules:{'w.js':{type:'esm',contents:'export default {fetch(){return new Response("")}}'}}},
    env:{T:{type:'d1',id:'guard'}}}}]});
  try{
    for(const key of [KEY,null]){
      const d1=await mf.getD1Database('T','guard');
      for(const t of (await d1.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'lt_%'").all()).results)await d1.prepare('DROP TABLE '+t.name).run();
      const now=T0+48*H;const base=d1Adapter(d1);
      const k=await openStore(base,{payloadKey:KEY,clock:()=>now,retention:RET});await k.init();
      for(let i=1;i<=3;i++)await k.appendReceipts([entry(i,iso(now-(4-i)*H))],'r');
      await d1.prepare("UPDATE lt_receipts SET resource='/forged' WHERE seq=1").run();
      let before=null,pause=true;
      const paused={...base,async batch(list){
        if(pause&&list.some(x=>/^INSERT INTO lt_receipts/.test(x.sql))){pause=false;
          await (await openStore(base,{payloadKey:KEY,clock:()=>now,retention:RET})).applyRetention();
          before=JSON.stringify([(await d1.prepare('SELECT seq,chain FROM lt_receipts ORDER BY seq').all()).results,(await d1.prepare("SELECT key,value FROM lt_meta WHERE key<>'chain_failure' ORDER BY key").all()).results]);}
        return base.batch(list);}};
      const w=await openStore(paused,{payloadKey:key,clock:()=>now,retention:RET});
      const label=key?'keyed':'keyless';
      await assert.rejects(w.appendReceipts(many(4000,120,iso(now)),'r'),/integrity failure recorded/,label);
      assert.ok(before,label+': interleaving reached');
      assert.equal((await d1.prepare("SELECT COUNT(*) n FROM lt_meta WHERE key='chain_failure'").first()).n,1,label);
      const after=JSON.stringify([(await d1.prepare('SELECT seq,chain FROM lt_receipts ORDER BY seq').all()).results,(await d1.prepare("SELECT key,value FROM lt_meta WHERE key<>'chain_failure' ORDER BY key").all()).results]);
      assert.equal(after,before,label+': nothing written by the rejected append');
      assert.equal((await d1.prepare('SELECT COUNT(*) n FROM lt_guard').first()).n,0,label);
    }
  }finally{await mf.dispose();rmSync(dir,{recursive:true,force:true});}
});
