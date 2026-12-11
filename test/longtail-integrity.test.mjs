// LT-02-R03 targeted integrity closure: receipt chain tail integrity.
// Reproduces the independently demonstrated defect (changing the final expired
// link's hash left verifyChain() reporting ok:true) and covers the
// authenticated checkpoint that replaces hash-only link records.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {openStore,sqliteAdapter} from '../src/longtail/store.mjs';

const KEY=Buffer.alloc(32,7).toString('base64');
const OTHER_KEY=Buffer.alloc(32,8).toString('base64');
const H=3600000;
const T0=Date.parse('2026-12-09T00:00:00.000Z');
const iso=ms=>new Date(ms).toISOString();
const sha=s=>createHash('sha256').update(s).digest('hex');
const rid=i=>String(i).padStart(24,'0');
const entry=(i,at)=>{const data={i},b=JSON.stringify(data);
  return {data,receipt:{id:rid(i),provider:'coingecko-pro',origin:'o',resource:'/api/v3/x'+i,requestedAt:at,receivedAt:at,status:200,bytes:b.length,sha256:sha(b)}};};
const RET={payloadHours:24,observationHours:24};
async function newStore({clock,key=KEY,db=new DatabaseSync(':memory:')}={}){
  const s=await openStore(sqliteAdapter(db),{payloadKey:key,clock,retention:RET});await s.init();return {s,db};
}
const tables=async s=>new Set((await s.all("SELECT name FROM sqlite_master WHERE type='table'")).map(r=>r.name));
const run=async(s,list)=>s.adapter.batch(list.map(([sql,params=[]])=>({sql,params})));
const F='f'.repeat(64);
// Tamper with the record that holds the final (newest) link of an expired
// region: the hash-only gap record in the pre-R03 design, the checkpoint now.
async function tamperExpiredTail(s){
  const t=await tables(s);
  if(t.has('lt_chain_gaps'))await run(s,[['UPDATE lt_chain_gaps SET chain=? WHERE seq=(SELECT MAX(seq) FROM lt_chain_gaps)',[F]]]);
  const [cp]=await s.all("SELECT value FROM lt_meta WHERE key='chain_checkpoint'");
  if(cp){const v=JSON.parse(cp.value);v.chain=F;await run(s,[["UPDATE lt_meta SET value=? WHERE key='chain_checkpoint'",[JSON.stringify(v)]]]);}
}

// ══ Reproduction ════════════════════════════════════════════════════════════
test('R03-1 reproduction: changing the final expired link hash is detected',async()=>{
  const now=T0+48*H;const {s}=await newStore({clock:()=>now});
  await s.appendReceipts([entry(1,iso(now-2*H))],'r');   // retained
  await s.appendReceipts([entry(2,iso(now-30*H))],'r');  // final link, expired
  await s.applyRetention();
  assert.equal((await s.verifyChain()).ok,true,'untampered store verifies');
  await tamperExpiredTail(s);
  const v=await s.verifyChain();
  assert.equal(v.ok,false,'tampered final link must not verify');
  assert.equal(v.verified,false);
});

test('R03-1 reproduction: an append after expiration never chains from an unverifiable link',async()=>{
  let now=T0+48*H;const {s}=await newStore({clock:()=>now});
  await s.appendReceipts([entry(1,iso(now-30*H))],'r');
  await s.applyRetention();
  await tamperExpiredTail(s);
  await assert.rejects(s.appendReceipts([entry(2,iso(now))],'r'),/chain tail/,'append refused on a tampered tail');
  assert.equal(Number((await s.all('SELECT COUNT(*) n FROM lt_receipts'))[0].n),0);
});

// ══ Tampering ═══════════════════════════════════════════════════════════════
test('R03-1 final retained link tampering: content, chain, and chain+checkpoint rewrites are all detected',async()=>{
  const now=T0+48*H;
  for(const mutate of [
    ['UPDATE lt_receipts SET resource=? WHERE seq=3',['/forged']],
    ['UPDATE lt_receipts SET chain=? WHERE seq=3',[F]],
    ['DELETE FROM lt_receipts WHERE seq=3']
  ]){
    const {s}=await newStore({clock:()=>now});
    for(let i=1;i<=3;i++)await s.appendReceipts([entry(i,iso(now-i*H))],'r');
    assert.equal((await s.verifyChain()).verified,true);
    await run(s,[mutate]);
    const v=await s.verifyChain();
    assert.equal(v.ok,false,mutate[0]);
    await assert.rejects(s.appendReceipts([entry(9,iso(now))],'r'),/chain tail/,'append refused: '+mutate[0]);
  }
  // Recomputing the final receipt's hash consistently still fails: the
  // checkpoint is authenticated with a key held outside the database.
  const {s}=await newStore({clock:()=>now});
  for(let i=1;i<=3;i++)await s.appendReceipts([entry(i,iso(now-i*H))],'r');
  const [r]=await s.all('SELECT * FROM lt_receipts WHERE seq=3');
  const {chainLink}=await import('../src/longtail/store.mjs');
  const forged=chainLink(r.prev_chain,{id:r.id,sha256:r.sha256,receivedAt:r.received_at,resource:'/forged'});
  const [cp]=await s.all("SELECT value FROM lt_meta WHERE key='chain_checkpoint'");
  const v=JSON.parse(cp.value);v.chain=forged;
  await run(s,[['UPDATE lt_receipts SET resource=?,chain=? WHERE seq=3',['/forged',forged]],["UPDATE lt_meta SET value=? WHERE key='chain_checkpoint'",[JSON.stringify(v)]]]);
  const out=await s.verifyChain();
  assert.equal(out.ok,false);assert.match(out.reason,/checkpoint/);
});

test('R03-1 interior link tampering across a retention gap is detected, including consistent rewrites',async()=>{
  const now=T0+48*H;
  const build=async()=>{const {s}=await newStore({clock:()=>now});
    const ages=[2,30,26,3,40,1];// seq 2,3 and 5 expire
    for(let i=0;i<ages.length;i++)await s.appendReceipts([entry(i+1,iso(now-ages[i]*H))],'r');
    await s.applyRetention();return s;};
  let s=await build();
  let v=await s.verifyChain();
  assert.equal(v.ok,true,v.reason);assert.equal(v.verified,true);assert.equal(v.checked,3);assert.equal(v.gapsAuthenticated,2);
  // Retained receipt after a gap: prev_chain and chain rewritten consistently.
  const {chainLink}=await import('../src/longtail/store.mjs');
  const [r]=await s.all('SELECT * FROM lt_receipts WHERE seq=4');
  await run(s,[['UPDATE lt_receipts SET prev_chain=?,chain=? WHERE seq=4',[F,chainLink(F,{id:r.id,sha256:r.sha256,receivedAt:r.received_at,resource:r.resource})]]]);
  v=await s.verifyChain();assert.equal(v.ok,false);assert.equal(v.brokenAt,4);
  // An anchor rewritten to match is rejected by its authentication code.
  s=await build();
  await run(s,[['UPDATE lt_chain_anchors SET prev_chain=? WHERE seq=4',[F]]]);
  v=await s.verifyChain();assert.equal(v.ok,false);assert.match(v.reason,/anchor/);
  // Deleting a retained (unexpired) interior receipt is not passed off as retention.
  s=await build();
  await run(s,[['DELETE FROM lt_receipts WHERE seq=4']]);
  v=await s.verifyChain();assert.equal(v.ok,false);
  // Moving an anchor's gap start (claiming more was removed) is rejected.
  s=await build();
  await run(s,[['UPDATE lt_chain_anchors SET from_seq=from_seq-1 WHERE seq=4']]);
  assert.equal((await s.verifyChain()).ok,false);
  // A store opened with a different key cannot authenticate the chain.
  const db=new DatabaseSync(':memory:');const a=await newStore({clock:()=>now,db});
  await a.s.appendReceipts([entry(1,iso(now-1*H))],'r');
  const b=await openStore(sqliteAdapter(db),{payloadKey:OTHER_KEY,clock:()=>now,retention:RET});
  v=await b.verifyChain();assert.equal(v.ok,false);assert.match(v.reason,/checkpoint/);
});

// ══ Expiration ══════════════════════════════════════════════════════════════
test('R03-1 complete expiration leaves no provider-derived hash and an authenticated empty tail',async()=>{
  let now=T0+48*H;const {s}=await newStore({clock:()=>now});
  const hashes=[];
  for(let i=1;i<=4;i++){await s.appendReceipts([entry(i,iso(now-i*H))],'r');}
  for(const r of await s.all('SELECT sha256,prev_chain,chain FROM lt_receipts'))hashes.push(r.sha256,r.prev_chain,r.chain);
  now+=30*H;
  const ret=await s.applyRetention();
  assert.equal(ret.receipts,4);
  assert.equal(Number((await s.all('SELECT COUNT(*) n FROM lt_receipts'))[0].n),0);
  assert.equal(Number((await s.all('SELECT COUNT(*) n FROM lt_chain_anchors'))[0].n),0,'anchors are removed with their receipts');
  assert.equal((await tables(s)).has('lt_chain_gaps'),false,'no hash-only link table');
  // No hash derived from an expired receipt survives anywhere in the store.
  const dump=JSON.stringify(await Promise.all([...(await tables(s))].map(t=>s.all(`SELECT * FROM ${t}`))));
  for(const h of hashes.filter(h=>h!=='0'.repeat(64)))assert.equal(dump.includes(h),false,'expired hash retained: '+h.slice(0,12));
  const v=await s.verifyChain();
  assert.equal(v.ok,true,v.reason);assert.equal(v.verified,true);assert.equal(v.checked,0);assert.equal(v.tail.status,'checkpointed');assert.equal(v.tail.state,'epoch');
});

test('R03-1 appends after expiration start an authenticated epoch and keep the sequence',async()=>{
  let now=T0+48*H;const {s}=await newStore({clock:()=>now});
  for(let i=1;i<=3;i++)await s.appendReceipts([entry(i,iso(now-i*H))],'r');
  const expiredChains=new Set((await s.all('SELECT chain FROM lt_receipts')).map(r=>r.chain));
  now+=30*H;await s.applyRetention();
  await s.appendReceipts([entry(4,iso(now)),entry(5,iso(now))],'r');
  const rows=await s.all('SELECT seq,prev_chain FROM lt_receipts ORDER BY seq');
  assert.deepEqual(rows.map(r=>Number(r.seq)),[4,5],'sequence continues');
  assert.equal(expiredChains.has(rows[0].prev_chain),false,'the new epoch does not derive from expired data');
  let v=await s.verifyChain();
  assert.equal(v.ok,true,v.reason);assert.equal(v.verified,true);assert.equal(v.checked,2);
  // Partial expiry of the new epoch and further appends.
  now+=12*H;await s.appendReceipts([entry(6,iso(now))],'r');
  now+=13*H;await s.applyRetention();
  v=await s.verifyChain();
  assert.equal(v.ok,true,v.reason);assert.equal(v.verified,true);assert.equal(v.checked,1);
  await s.appendReceipts([entry(7,iso(now))],'r');
  v=await s.verifyChain();assert.equal(v.verified,true,v.reason);assert.equal(v.checked,2);
});

test('R03-1 mixed-age receipts: every combination of expired positions verifies and survives later appends',async()=>{
  const now=T0+48*H;
  for(let mask=0;mask<32;mask++){
    const {s}=await newStore({clock:()=>now});
    const ages=[0,1,2,3,4].map(i=>(mask>>i)&1?30:i+1);
    for(let i=0;i<5;i++)await s.appendReceipts([entry(i+1,iso(now-ages[i]*H))],'r');
    await s.applyRetention();
    const kept=ages.filter(a=>a<24).length;
    let v=await s.verifyChain();
    assert.equal(v.ok,true,'mask '+mask+': '+v.reason);assert.equal(v.verified,true);assert.equal(v.checked,kept);
    await s.appendReceipts([entry(6,iso(now))],'r');
    v=await s.verifyChain();
    assert.equal(v.verified,true,'mask '+mask+' after append: '+v.reason);assert.equal(v.checked,kept+1);
  }
});

// ══ Backup, restore and interruption ════════════════════════════════════════
test('R03-1 backup and restore carry the authenticated checkpoint and apply retention at restore time',async()=>{
  let now=T0+48*H;const {s}=await newStore({clock:()=>now});
  const ages=[30,2,20,1];
  for(let i=0;i<ages.length;i++)await s.appendReceipts([entry(i+1,iso(now-ages[i]*H))],'r');
  const {body,manifest}=await s.backup();
  assert.equal(manifest.chain.verified,true);
  assert.equal(body.includes('lt_chain_gaps'),false);
  // Restored later: seq 3 (20h old) has expired in the meantime.
  now+=6*H;
  const t=await newStore({clock:()=>now});
  const out=await t.s.restore(body,manifest);
  assert.equal(out.chain.verified,true,out.chain.reason);assert.equal(out.chain.checked,2);
  assert.deepEqual((await t.s.all('SELECT seq FROM lt_receipts ORDER BY seq')).map(r=>Number(r.seq)),[2,4]);
  await t.s.appendReceipts([entry(5,iso(now))],'r');
  assert.equal((await t.s.verifyChain()).verified,true);
  // A tampered backup (consistent body and manifest hash) is rejected.
  const forgedBody=body.replace(/"resource":"\/api\/v3\/x4"/,'"resource":"/forged"');
  const forged={...manifest,sha256:sha(forgedBody)};
  await assert.rejects((await newStore({clock:()=>now})).s.restore(forgedBody,forged),/chain/);
  // A backup restored under a different key cannot be authenticated.
  await assert.rejects((await newStore({clock:()=>now,key:OTHER_KEY})).s.restore(body,manifest),/chain|checkpoint/);
  // A backup with every receipt expired restores to an authenticated empty tail.
  now+=48*H;const e=await newStore({clock:()=>now});
  const r=await e.s.restore(body,manifest);
  assert.equal(r.chain.verified,true,r.chain.reason);assert.equal(r.chain.checked,0);
  await e.s.appendReceipts([entry(6,iso(now))],'r');
  assert.equal((await e.s.verifyChain()).verified,true);
});

test('R03-1 interrupted checkpoint updates roll back atomically and a torn state fails closed',async()=>{
  const now=T0+48*H;const {s,db}=await newStore({clock:()=>now});
  await s.appendReceipts([entry(1,iso(now-1*H))],'r');
  // A batch failing after the receipt insert (before the checkpoint update) leaves nothing behind.
  const real=s.adapter.batch;let fail=true;
  s.adapter.batch=async list=>{if(fail&&list.some(x=>/chain_checkpoint/.test(x.sql)&&/INSERT OR REPLACE|UPDATE/.test(x.sql))){
    const cut=list.findIndex(x=>/chain_checkpoint/.test(x.sql));return real([...list.slice(0,cut),{sql:'INSERT INTO lt_guard(ok) VALUES(0)',params:[]}]);}return real(list);};
  await assert.rejects(s.appendReceipts([entry(2,iso(now))],'r'));
  fail=false;s.adapter.batch=real;
  assert.equal(Number((await s.all('SELECT COUNT(*) n FROM lt_receipts'))[0].n),1,'interrupted append rolled back');
  assert.equal((await s.verifyChain()).verified,true);
  // Retention interrupted the same way rolls back.
  const s2=(await newStore({clock:()=>now+30*H,db})).s;
  s2.adapter.batch=async list=>{if(list.some(x=>/DELETE FROM lt_receipts/.test(x.sql)))return real([...list,{sql:'INSERT INTO lt_guard(ok) VALUES(0)',params:[]}]);return real(list);};
  await assert.rejects(s2.applyRetention());
  s2.adapter.batch=real;
  assert.equal(Number((await s2.all('SELECT COUNT(*) n FROM lt_receipts'))[0].n),1,'interrupted retention rolled back');
  // Torn states (non-atomic writer): receipts beyond the checkpoint, or a
  // checkpoint ahead of the receipts, fail verification and block appends.
  const torn=await newStore({clock:()=>now});
  await torn.s.appendReceipts([entry(1,iso(now))],'r');
  const [cp]=await torn.s.all("SELECT value FROM lt_meta WHERE key='chain_checkpoint'");
  await torn.s.appendReceipts([entry(2,iso(now))],'r');
  await run(torn.s,[["UPDATE lt_meta SET value=? WHERE key='chain_checkpoint'",[cp.value]]]);// checkpoint rolled back one step
  let v=await torn.s.verifyChain();assert.equal(v.ok,false);assert.match(v.reason,/beyond the checkpoint/);
  await assert.rejects(torn.s.appendReceipts([entry(3,iso(now))],'r'),/chain tail/);
  // Recovery reports the failure instead of repairing it.
  assert.equal((await torn.s.recover()).chain.ok,false);
});

test('R03-1 a store without a key classifies its tail as unverified and never chains from an expired link',async()=>{
  let now=T0+48*H;const db=new DatabaseSync(':memory:');
  const s=await openStore(sqliteAdapter(db),{clock:()=>now,retention:RET});await s.init();
  await s.appendReceipts([entry(1,iso(now-1*H))],'r');
  await s.appendReceipts([entry(2,iso(now-30*H))],'r');
  const [r2]=await s.all('SELECT chain FROM lt_receipts WHERE seq=2');
  let v=await s.verifyChain();
  assert.equal(v.ok,true);assert.equal(v.verified,false);assert.equal(v.tail.status,'unverified');
  await s.applyRetention();
  v=await s.verifyChain();assert.equal(v.verified,false);assert.equal(v.tail.status,'unverified');
  await s.appendReceipts([entry(3,iso(now))],'r');
  const [r3]=await s.all('SELECT seq,prev_chain FROM lt_receipts WHERE id=?',[rid(3)]);
  assert.equal(Number(r3.seq),3,'sequence continues past the expired head');
  assert.notEqual(r3.prev_chain,r2.chain,'the append does not chain from the expired link');
  assert.equal(JSON.stringify(await s.all('SELECT * FROM lt_meta')).includes(r2.chain),false,'no expired link hash retained');
  assert.equal((await s.verifyChain()).verified,false,'keyless tails are never reported verified');
});

// ══ v1 upgrade ══════════════════════════════════════════════════════════════
// A v1 store: hash-only link records in lt_chain_gaps, no checkpoint.
async function legacyStore(now){
  const db=new DatabaseSync(':memory:');
  const {s}=await newStore({clock:()=>now,db});
  for(let i=1;i<=5;i++)await s.appendReceipts([entry(i,iso(now-i*H))],'r');
  await run(s,[["DELETE FROM lt_meta WHERE key IN ('chain_checkpoint','chain_seq')"],["UPDATE lt_meta SET value='longtail-store-v1' WHERE key='store_version'"],
    // The v1 schema had neither the anchor nor the guard table (LT-02-R08:
    // their absence is what identifies a store that may be bootstrapped).
    ['DROP TABLE lt_chain_anchors'],['DROP TABLE lt_guard'],
    ['CREATE TABLE lt_chain_gaps(seq INTEGER PRIMARY KEY,prev_chain TEXT NOT NULL,chain TEXT NOT NULL,removed_at TEXT NOT NULL)'],
    ['INSERT INTO lt_chain_gaps SELECT seq,prev_chain,chain,? FROM lt_receipts WHERE seq=2',[iso(now)]],['DELETE FROM lt_receipts WHERE seq=2'],
    ['INSERT INTO lt_chain_gaps VALUES(6,?,?,?)',['a'.repeat(64),'b'.repeat(64),iso(now)]],['INSERT INTO lt_chain_gaps VALUES(7,?,?,?)',['b'.repeat(64),'c'.repeat(64),iso(now)]]]);
  return db;
}
test('R03-1 v1 upgrade: link records are dropped, the chain is checkpointed as legacy and never reported verified early',async()=>{
  let now=T0+48*H;const db=await legacyStore(now);
  const s=await openStore(sqliteAdapter(db),{payloadKey:KEY,clock:()=>now,retention:RET});
  assert.equal(await s.initialized(),false,'a v1 store reports uninitialised until authorised maintenance');
  const r=await s.init();
  assert.equal(r.chainBootstrap.seq,7);assert.equal(r.chainBootstrap.state,'epoch');
  assert.equal((await tables(s)).has('lt_chain_gaps'),false,'hash-only link records removed');
  let v=await s.verifyChain();
  assert.equal(v.ok,true,v.reason);assert.equal(v.verified,false);assert.equal(v.legacy.receiptsBeforeCheckpoint,4);
  // Appends continue after the highest legacy sequence number.
  await s.appendReceipts([entry(8,iso(now))],'r');
  assert.equal(Number((await s.all('SELECT MAX(seq) s FROM lt_receipts'))[0].s),8);
  v=await s.verifyChain();assert.equal(v.ok,true,v.reason);assert.equal(v.verified,false);
  // Legacy rows leave with the retention window; the chain is then verified.
  now+=30*H;await s.applyRetention();
  await s.appendReceipts([entry(9,iso(now))],'r');
  v=await s.verifyChain();assert.equal(v.verified,true,v.reason);assert.equal(v.checked,1);
});

test('R03-1 v1 upgrade refuses to checkpoint an inconsistent legacy chain and appends stay blocked',async()=>{
  const now=T0+48*H;const db=await legacyStore(now);
  db.prepare("UPDATE lt_receipts SET resource='/forged' WHERE seq=4").run();
  const s=await openStore(sqliteAdapter(db),{payloadKey:KEY,clock:()=>now,retention:RET});
  await assert.rejects(s.init(),/legacy chain inconsistent at seq 4/);
  assert.equal(await s.initialized(),false);
  await assert.rejects(s.appendReceipts([entry(8,iso(now))],'r'),/chain tail/);
  // LT-02-R05: the inconsistency is recorded, so no later run, keyless write or
  // expiry checkpoints the legacy chain.
  assert.equal(db.prepare("SELECT COUNT(*) n FROM lt_meta WHERE key='chain_failure'").get().n,1);
  const u=await openStore(sqliteAdapter(db),{clock:()=>now+30*H,retention:RET});
  await assert.rejects(u.appendReceipts([entry(8,iso(now))],'r'),/integrity failure recorded/);
  await u.applyRetention();
  const again=await openStore(sqliteAdapter(db),{payloadKey:KEY,clock:()=>now+30*H,retention:RET});
  await again.init();await again.applyRetention();
  assert.equal((await again.verifyChain()).ok,false);
});

test('R03-1 a v1 backup with link records restores as legacy without retaining them',async()=>{
  const now=T0+48*H;const db=await legacyStore(now);
  const rows=t=>db.prepare(`SELECT * FROM ${t}`).all().map(r=>({...r}));
  const lines=[...rows('lt_meta').map(row=>({t:'lt_meta',row})),...rows('lt_receipts').map(row=>({t:'lt_receipts',row})),...rows('lt_chain_gaps').map(row=>({t:'lt_chain_gaps',row}))].map(l=>JSON.stringify(l));
  const body=lines.join('\n')+'\n';
  const t=await newStore({clock:()=>now});
  // The manifest a v1 store wrote (LT-02-R09: the store version is explicit
  // and the table counts and line count agree with the body).
  const v1Tables=['lt_meta','lt_receipts','lt_chain_gaps','lt_runs','lt_pools','lt_pool_obs','lt_venues','lt_venue_obs','lt_dislocation_snap','lt_equity_obs','lt_conflicts','lt_analyses','lt_budget'];
  const counted=Object.fromEntries(v1Tables.map(n=>[n,lines.filter(l=>JSON.parse(l).t===n).length]));
  const out=await t.s.restore(body,{format:'aftermarket-longtail-backup-v1',storeVersion:'longtail-store-v1',tables:counted,lines:lines.length,sha256:sha(body)});
  assert.equal(out.chain.ok,true,out.chain.reason);assert.equal(out.chain.verified,false);
  assert.equal(await t.s.initialized(),true,'the target keeps its own store version');
  assert.equal((await tables(t.s)).has('lt_chain_gaps'),false);
  await t.s.appendReceipts([entry(8,iso(now))],'r');
  assert.equal(Number((await t.s.all('SELECT MAX(seq) s FROM lt_receipts'))[0].s),8);
});
