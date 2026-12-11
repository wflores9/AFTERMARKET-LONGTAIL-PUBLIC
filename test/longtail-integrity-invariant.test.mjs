// LT-02-R05 invariant 1: integrity failures cannot be erased.
// Once the chain has failed verification, no sequence of appends, maintenance,
// initialisation, migration, backup, restore or key transitions may return it
// to verified, or even to merely unverified.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {openStore,sqliteAdapter} from '../src/longtail/store.mjs';

const KEY=Buffer.alloc(32,11).toString('base64');
const H=3600000;
const T0=Date.parse('2026-12-09T00:00:00.000Z');
const RET={payloadHours:24,observationHours:24};
const iso=ms=>new Date(ms).toISOString();
const sha=s=>createHash('sha256').update(s).digest('hex');
const rid=i=>String(i).padStart(24,'0');
const entry=(i,at)=>{const data={i},b=JSON.stringify(data);
  return {data,receipt:{id:rid(i),provider:'coingecko-pro',origin:'o',resource:'/api/v3/x'+i,requestedAt:at,receivedAt:at,status:200,bytes:b.length,sha256:sha(b)}};};
const open=(db,clock,key)=>openStore(sqliteAdapter(db),{payloadKey:key??null,clock,retention:RET});

// A keyed store with three receipts (1, 2 and 3 hours old).
async function world(){
  const w={now:T0+48*H,db:new DatabaseSync(':memory:'),n:0};
  w.clock=()=>w.now;w.open=key=>open(w.db,w.clock,key);
  w.append=async key=>(await w.open(key)).appendReceipts([entry(++w.n+100,iso(w.now))],'r');
  const s=await w.open(KEY);await s.init();
  for(let i=1;i<=3;i++)await s.appendReceipts([entry(++w.n,iso(w.now-(4-i)*H))],'r');
  assert.equal((await s.verifyChain()).verified,true);
  return w;
}
const tamper=(w,sql="UPDATE lt_receipts SET resource='/forged' WHERE seq=2")=>w.db.exec(sql);
// The integrity status as the keyed store reports it.
const status=async w=>(await w.open(KEY)).verifyChain();

// ══ Exact reproduction ══════════════════════════════════════════════════════
test('R05-1 reproduction: a recorded failure survives a keyless append, key restoration, maintenance and expiry',async()=>{
  const w=await world();
  tamper(w);
  w.now+=30*H;
  const m=await (await w.open(KEY)).applyRetention();// records the failure
  assert.equal(m.receipts,3);
  assert.equal((await status(w)).ok,false,'failure recorded');
  // Key unavailable: a keyless append must not erase the recorded failure.
  await w.append(null).catch(()=>{});
  assert.equal((await status(w)).ok,false,'after the keyless append');
  const k=await w.open(KEY);
  await k.applyRetention();
  assert.equal((await status(w)).ok,false,'after keyed maintenance');
  w.now+=25*H;await k.applyRetention();
  await k.appendReceipts([entry(999,iso(w.now))],'r').catch(()=>{});
  const v=await status(w);
  assert.equal(v.ok,false,'after expiry');assert.equal(v.verified,false);
});

// ══ Operations ══════════════════════════════════════════════════════════════
// Each operation may legitimately be refused; none may clear a failure.
const OPS={
  'keyless append':w=>w.append(null),
  'keyed append':w=>w.append(KEY),
  'keyless maintenance':async w=>(await w.open(null)).applyRetention(),
  'keyed maintenance':async w=>(await w.open(KEY)).applyRetention(),
  'keyed init':async w=>(await w.open(KEY)).init(),
  'keyless init':async w=>(await w.open(null)).init(),
  'expiry (25 h)':async w=>{w.now+=25*H;},
  'keyless backup, keyed restore':async w=>restoreInto(w,null,KEY),
  'keyed backup, keyless restore':async w=>restoreInto(w,KEY,null),
  'keyed backup, keyed restore':async w=>restoreInto(w,KEY,KEY)
};
// Back up with one key state, restore into a fresh store with another; the
// world continues on the restored store whether or not the restore succeeds.
async function restoreInto(w,fromKey,toKey){
  const b=await (await w.open(fromKey)).backup();
  w.db=new DatabaseSync(':memory:');
  const t=await w.open(toKey);await t.init();
  await t.restore(b.body,b.manifest);
}
const run=async(w,name)=>{try{await OPS[name](w);return 'done';}catch(e){return 'refused: '+e.message.slice(0,60);}};
const NAMES=Object.keys(OPS);
const sequences=n=>n===0?[[]]:sequences(n-1).flatMap(s=>NAMES.map(o=>[...s,o]));

// Ways a failure comes to be recorded.
const ORIGINS={
  'keyed maintenance after expiry':async w=>{tamper(w);w.now+=30*H;await (await w.open(KEY)).applyRetention();},
  'keyed maintenance before expiry':async w=>{tamper(w);await (await w.open(KEY)).applyRetention();},
  'keyed append':async w=>{tamper(w,"UPDATE lt_receipts SET resource='/forged' WHERE seq=3");await w.append(KEY).catch(()=>{});},
  'keyed init':async w=>{tamper(w);await (await w.open(KEY)).init();},
  'keyed backup':async w=>{tamper(w);await (await w.open(KEY)).backup().catch(()=>{});},
  'released prior':async w=>{tamper(w);await w.append(null);await (await w.open(KEY)).applyRetention();},
  'LT-02-R04 inline marker':async w=>{w.db.prepare("UPDATE lt_meta SET value=? WHERE key='chain_checkpoint'").run(JSON.stringify({state:'released',seq:3,note:'x',failure:'chain failed verification before maintenance: link hash mismatch'}));}
};
async function assertFailed(w,where){
  const v=await status(w);
  assert.equal(v.ok,false,where+': keyed status');assert.equal(v.verified,false,where);
  const u=await (await w.open(null)).verifyChain();
  assert.equal(u.ok,false,where+': keyless status');
  const rec=(await w.open(null)).all("SELECT value FROM lt_meta WHERE key='chain_failure'");
  return rec;
}

test('R05-1 every origin of a recorded failure is recorded once and survives every operation',async()=>{
  for(const [origin,make] of Object.entries(ORIGINS)){
    const w=await world();await make(w);
    if(origin!=='LT-02-R04 inline marker')assert.equal((await w.open(null).then(s=>s.all("SELECT value FROM lt_meta WHERE key='chain_failure'"))).length,1,origin+': recorded');
    await assertFailed(w,origin);
    for(const name of NAMES){
      const r=await run(w,name);
      await assertFailed(w,origin+' → '+name+' ('+r+')');
      if(/append/.test(name))assert.match(r,/refused/,origin+' → '+name+' is refused');
    }
  }
});

test('R05-1 no sequence of three operations erases a recorded failure (all '+NAMES.length**3+' sequences)',async()=>{
  let count=0;
  for(const seq of sequences(3)){
    const w=await world();await ORIGINS['keyed maintenance before expiry'](w);
    const log=[];
    for(const name of seq){log.push(name+' ('+await run(w,name)+')');await assertFailed(w,log.join(' → '));}
    // and a final keyed maintenance after everything has expired
    w.now+=30*H;await run(w,'keyed maintenance');await run(w,'keyed append');
    await assertFailed(w,log.join(' → ')+' → expiry → keyed maintenance');
    count++;
  }
  assert.equal(count,NAMES.length**3);
});

test('R05-1 control: the same sequences on an intact chain never record a failure',async()=>{
  for(const seq of sequences(3)){
    const w=await world();const log=[];
    for(const name of seq){
      log.push(name+' ('+await run(w,name)+')');
      const v=await status(w);
      assert.equal(v.ok,true,log.join(' → ')+': '+v.reason);
      assert.equal((await (await w.open(null)).all("SELECT value FROM lt_meta WHERE key='chain_failure'")).length,0,log.join(' → '));
    }
    // Keyed maintenance always brings an intact chain back to verified once
    // everything written without the key has expired.
    await run(w,'keyed init');await run(w,'keyed maintenance');w.now+=30*H;await run(w,'keyed maintenance');await run(w,'keyed append');
    const v=await status(w);assert.equal(v.verified,true,log.join(' → ')+' → recovery: '+v.reason);
  }
});

// ══ Failures not yet recorded when the key became unavailable ═══════════════
test('R05-1 keyless writes cannot hide tampering that happened while the key was present',async()=>{
  const cases=[
    ['newest receipt forged',"UPDATE lt_receipts SET resource='/forged' WHERE seq=3"],
    ['interior receipt forged',"UPDATE lt_receipts SET resource='/forged' WHERE seq=2"],
    ['newest link rewritten',"UPDATE lt_receipts SET chain='"+'f'.repeat(64)+"' WHERE seq=3"],
    ['newest receipt deleted','DELETE FROM lt_receipts WHERE seq=3']
  ];
  const windows={
    'keyless append':async w=>{await w.append(null);},
    'keyless append and maintenance':async w=>{await w.append(null);await (await w.open(null)).applyRetention();},
    'keyless backup and keyed restore':async w=>{await w.append(null);await restoreInto(w,null,KEY).catch(()=>{});}
  };
  for(const [name,sql] of cases)for(const [wname,keyless] of Object.entries(windows)){
    const w=await world();tamper(w,sql);
    await keyless(w);
    const where=name+' / '+wname;
    assert.equal((await status(w)).ok,false,where+': reported with the key before maintenance');
    await run(w,'keyed maintenance');
    await assertFailed(w,where+' after keyed maintenance');
    w.now+=30*H;await run(w,'keyed maintenance');await run(w,'keyed append');
    await assertFailed(w,where+' after expiry');
  }
});

test('R05-1 a recorded failure is never replaced and a restore cannot overwrite it',async()=>{
  const w=await world();await ORIGINS['keyed maintenance before expiry'](w);
  const first=(await (await w.open(null)).all("SELECT value FROM lt_meta WHERE key='chain_failure'"))[0].value;
  tamper(w,"UPDATE lt_receipts SET resource='/other' WHERE seq=3");
  await run(w,'keyed init');await run(w,'keyed append');await run(w,'keyed maintenance');
  assert.equal((await (await w.open(null)).all("SELECT value FROM lt_meta WHERE key='chain_failure'"))[0].value,first,'first record kept');
  // A clean backup restored into a store with a recorded failure.
  const clean=await world();const b=await (await clean.open(KEY)).backup();
  const t=new DatabaseSync(':memory:');const ts=await open(t,clean.clock,KEY);await ts.init();
  t.prepare("INSERT INTO lt_meta(key,value) VALUES('chain_failure',?)").run(first);
  await assert.rejects(ts.restore(b.body,b.manifest),/failed verification/);
  assert.equal(t.prepare("SELECT value FROM lt_meta WHERE key='chain_failure'").get().value,first);
  assert.equal((await ts.verifyChain()).ok,false);
});

test('R05-1 migration: an LT-02-R04 inline failure becomes the sticky record on init, with or without the key',async()=>{
  for(const key of [null,KEY]){
    const w=await world();await ORIGINS['LT-02-R04 inline marker'](w);
    await (await w.open(key)).init();
    const rec=await (await w.open(null)).all("SELECT value FROM lt_meta WHERE key='chain_failure'");
    assert.equal(rec.length,1);assert.match(JSON.parse(rec[0].value).reason,/link hash mismatch/);
    await w.append(null).catch(()=>{});w.now+=30*H;await run(w,'keyed maintenance');
    await assertFailed(w,'migrated '+(key?'with':'without')+' the key');
  }
});
