// LT-02-R04 final defect closure: keyless retention enforcement.
// A store checkpointed with its key and reopened without it must still remove
// every expired provider-derived hash, including the checkpoint's copy of the
// newest link, and must say plainly that the chain is unverified.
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
const dumpStore=async s=>JSON.stringify(await Promise.all((await s.all("SELECT name FROM sqlite_master WHERE type='table'")).map(t=>s.all(`SELECT * FROM ${t.name}`))));
// Every hash derived from the receipts (body hash, previous link, link).
const hashesOf=async s=>(await s.all('SELECT sha256,prev_chain,chain FROM lt_receipts')).flatMap(r=>[r.sha256,r.prev_chain,r.chain]).filter(h=>h!=='0'.repeat(64));
const assertNone=(text,hashes,where)=>{for(const h of hashes)assert.equal(text.includes(h),false,where+' retains expired provider-derived hash '+h.slice(0,12));};

// A keyed store with three receipts, all of which expire 30 hours later.
async function checkpointed(){
  let now=T0+48*H;const db=new DatabaseSync(':memory:');
  const s=await open(db,()=>now,KEY);await s.init();
  for(let i=1;i<=3;i++)await s.appendReceipts([entry(i,iso(now-i*H))],'r');
  assert.equal((await s.verifyChain()).verified,true);
  const hashes=await hashesOf(s);
  return {db,hashes,advance:h=>{now+=h*H;},clock:()=>now};
}

// ══ Reproduction ════════════════════════════════════════════════════════════
test('R04-1 reproduction: keyless maintenance removes the expired checkpoint hash',async()=>{
  const {db,hashes,advance,clock}=await checkpointed();
  advance(30);
  const s=await open(db,clock);// reopened without its key
  const r=await s.applyRetention();
  assert.equal(r.receipts,3);
  assertNone(await dumpStore(s),hashes,'store after keyless maintenance');
  const v=await s.verifyChain();
  assert.equal(v.verified,false);assert.equal(v.tail.status,'unverified');
});

test('R04-1 reproduction: a keyless backup carries no expired checkpoint hash',async()=>{
  const {db,hashes,advance,clock}=await checkpointed();
  advance(30);
  const {body,manifest}=await (await open(db,clock)).backup();// no maintenance first
  assertNone(body,hashes,'keyless backup');
  assert.equal(manifest.chain.verified,false);assert.equal(manifest.chain.tail.status,'unverified');
});

// ══ Lifecycle ═══════════════════════════════════════════════════════════════
test('R04-1 keyless maintenance with partial expiry keeps no expired hash and reports the tail unverified',async()=>{
  let now=T0+48*H;const db=new DatabaseSync(':memory:');
  const k=await open(db,()=>now,KEY);await k.init();
  const ages=[30,2,26,1];// seq 1 and 3 expire; seq 4 (newest) is retained
  for(let i=0;i<ages.length;i++)await k.appendReceipts([entry(i+1,iso(now-ages[i]*H))],'r');
  const expired=(await k.all('SELECT sha256,chain FROM lt_receipts WHERE seq IN (1,3)')).flatMap(r=>[r.sha256,r.chain]);
  const s=await open(db,()=>now);
  await s.applyRetention();
  assert.deepEqual((await s.all('SELECT seq FROM lt_receipts ORDER BY seq')).map(r=>Number(r.seq)),[2,4]);
  // Bounded rule: an expired link survives only as the previous link of the
  // retained receipt that follows it, and leaves with that receipt.
  const retainedRows=await s.all('SELECT * FROM lt_receipts');const carried=new Set(retainedRows.map(r=>r.prev_chain));
  const withoutCarried=JSON.stringify(await Promise.all(['lt_meta','lt_chain_anchors','lt_runs','lt_analyses'].map(t=>s.all(`SELECT * FROM ${t}`))));
  assertNone(withoutCarried,expired,'store outside the retained receipts');
  for(const h of expired.filter(h=>JSON.stringify(retainedRows).includes(h)))assert.ok(carried.has(h),'only as a retained receipt\'s own previous link');
  const v=await s.verifyChain();assert.equal(v.ok,true,v.reason);assert.equal(v.verified,false);assert.equal(v.tail.status,'unverified');
  assert.match(v.tail.reason,/key/);
  // When those receipts expire, nothing derived from seq 1 or 3 remains.
  const later=await open(db,()=>now+25*H);await later.applyRetention();
  assertNone(await dumpStore(later),expired,'store after the carriers expire');
});

test('R04-1 keyless appends release the checkpoint; restoring the key re-checkpoints at maintenance without extending retention',async()=>{
  const {db,hashes,advance,clock}=await checkpointed();
  advance(30);
  // Key removed: maintenance, then an append, both without the key.
  const s=await open(db,clock);
  await s.applyRetention();
  await s.appendReceipts([entry(4,iso(clock()))],'r');
  assert.equal(Number((await s.all('SELECT MAX(seq) s FROM lt_receipts'))[0].s),4,'sequence continues');
  assertNone(await dumpStore(s),hashes,'store after keyless append');
  assert.equal((await s.verifyChain()).verified,false);
  // Key restored: the released tail is stated as unverified, appends wait for
  // maintenance to re-checkpoint, and nothing expired comes back.
  const k=await open(db,clock,KEY);
  let v=await k.verifyChain();
  assert.equal(v.ok,true,v.reason);assert.equal(v.verified,false);assert.equal(v.tail.status,'unverified');assert.match(v.tail.reason,/released/);
  await assert.rejects(k.appendReceipts([entry(5,iso(clock()))],'r'),/chain tail/);
  const m=await k.applyRetention();
  assert.equal(m.chain.recheckpointed,true);
  v=await k.verifyChain();
  assert.equal(v.ok,true,v.reason);assert.equal(v.verified,false,'receipts written without the key are never verified');
  assert.equal(v.legacy.receiptsBeforeCheckpoint,1);
  await k.appendReceipts([entry(5,iso(clock()))],'r');
  assertNone(await dumpStore(k),hashes,'store after key restoration');
  // Once the keyless receipt has expired, the chain is verified again.
  advance(25);await k.applyRetention();
  await k.appendReceipts([entry(6,iso(clock()))],'r');
  v=await k.verifyChain();assert.equal(v.verified,true,v.reason);assert.equal(v.checked,1);
});

test('R04-1 keyless restore of a keyed backup drops expired hashes; a keyed restore of a released backup re-checkpoints as legacy',async()=>{
  const {db,hashes,advance,clock}=await checkpointed();
  const keyed=await (await open(db,clock,KEY)).backup();// taken with the key, before expiry
  advance(30);
  // Restored without a key after every receipt has expired.
  const t=new DatabaseSync(':memory:');const r=await open(t,clock);await r.init();
  const out=await r.restore(keyed.body,keyed.manifest);
  assert.equal(out.chain.verified,false);
  assertNone(await dumpStore(r),hashes,'keyless restore');
  // A keyless backup of a store with retained receipts, restored with the key.
  advance(-30);
  const partial=await (await open(db,clock)).backup();
  const u=new DatabaseSync(':memory:');const k=await open(u,clock,KEY);await k.init();
  const back=await k.restore(partial.body,partial.manifest);
  assert.equal(back.chain.ok,true,back.chain.reason);
  await k.appendReceipts([entry(9,iso(clock()))],'r');
  assert.equal((await k.verifyChain()).ok,true);
});

test('R04-1 authentication being unavailable never extends retention',async()=>{
  const {db,advance,clock}=await checkpointed();
  advance(30);
  const s=await open(db,clock);
  // Even a chain that fails verification loses its expired rows.
  await s.adapter.batch([{sql:"UPDATE lt_receipts SET resource='/forged' WHERE seq=2",params:[]}]);
  await s.applyRetention();
  assert.equal(Number((await s.all('SELECT COUNT(*) n FROM lt_receipts'))[0].n),0);
  assert.equal(Number((await s.all('SELECT COUNT(*) n FROM lt_chain_anchors'))[0].n),0);
  assert.equal((await s.all("SELECT value FROM lt_meta WHERE key='chain_checkpoint'")).every(r=>!/[0-9a-f]{64}/.test(r.value)),true);
});

test('R04-1 a chain that failed verification is released without being laundered into merely unverified',async()=>{
  const {db,hashes,advance,clock}=await checkpointed();
  const k=await open(db,clock,KEY);
  await k.adapter.batch([{sql:"UPDATE lt_receipts SET resource='/forged' WHERE seq=2",params:[]}]);
  assert.equal((await k.verifyChain()).ok,false);
  advance(30);
  const r=await k.applyRetention();
  assert.equal(r.receipts,3,'expired rows removed despite the failure');
  assertNone(await dumpStore(k),hashes,'store');
  const v=await k.verifyChain();
  assert.equal(v.ok,false,'the failure persists after release');assert.match(v.reason,/failed verification/);
  await assert.rejects(k.appendReceipts([entry(7,iso(clock()))],'r'),/chain tail/);
  const again=await k.applyRetention();
  assert.match(again.chain.recheckpointError,/not re-checkpointed/);
  assert.equal((await k.verifyChain()).ok,false);
});
