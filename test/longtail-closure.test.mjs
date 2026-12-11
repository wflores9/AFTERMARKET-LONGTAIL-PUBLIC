// LT-02-R02 targeted acceptance closure: regression tests for the three
// defects reproduced by independent re-acceptance of 0a51dff.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {openStore,sqliteAdapter} from '../src/longtail/store.mjs';

const KEY=Buffer.alloc(32,5).toString('base64');
const H=3600000;
const T0=Date.parse('2026-12-08T00:00:00.000Z');
const iso=ms=>new Date(ms).toISOString();
const sha=s=>createHash('sha256').update(s).digest('hex');
const rid=i=>String(i).padStart(24,'0');
const entry=(i,at)=>{const data={i},b=JSON.stringify(data);
  return {data,receipt:{id:rid(i),provider:'coingecko-pro',origin:'o',resource:'/api/v3/x'+i,requestedAt:at,receivedAt:at,status:200,bytes:b.length,sha256:sha(b)}};};
async function newStore({clock,db=new DatabaseSync(':memory:')}={}){
  const s=await openStore(sqliteAdapter(db),{payloadKey:KEY,clock,retention:{payloadHours:24,observationHours:24}});await s.init();return {s,db};
}
const ids=async s=>(await s.all('SELECT id FROM lt_receipts ORDER BY seq')).map(r=>r.id);

// ══ R01 Retention integrity ═════════════════════════════════════════════════
test('R01 a fresh receipt appended before an expired one survives maintenance (out-of-order import)',async()=>{
  const now=T0+48*H;const {s}=await newStore({clock:()=>now});
  await s.appendReceipts([entry(1,iso(now-1*H))],'r1');   // seq 1: one hour old
  await s.appendReceipts([entry(2,iso(now-25*H))],'r2');  // seq 2: 25 hours old
  const r=await s.applyRetention();
  assert.deepEqual(await ids(s),[rid(1)],'only the expired receipt is removed');
  assert.equal(r.receipts,1);
  const v=await s.verifyChain();
  assert.equal(v.ok,true,v.reason);assert.equal(v.verified,true);assert.equal(v.checked,1);assert.equal(v.gapsAuthenticated,1);
  assert.equal((await s.receipt(rid(1))).verified,true,'fresh payload still decrypts and verifies');
});

test('R01 mixed ages: chain continuity across interior gaps, head preserved for later appends, tampering still detected',async()=>{
  let now=T0+48*H;const {s}=await newStore({clock:()=>now});
  const ages=[30,2,26,1,40,3];// hours old, in sequence order
  for(let i=0;i<ages.length;i++)await s.appendReceipts([entry(i+1,iso(now-ages[i]*H))],'r');
  await s.applyRetention();
  assert.deepEqual(await ids(s),[rid(2),rid(4),rid(6)]);
  let v=await s.verifyChain();assert.equal(v.ok,true,v.reason);assert.equal(v.verified,true);assert.equal(v.checked,3);assert.equal(v.gapsAuthenticated,3);
  // A gap anchor carries no provider content and no hash of an expired
  // receipt: only the retained receipt's own previous link (LT-02-R03).
  const cols=(await s.all('PRAGMA table_info(lt_chain_anchors)')).map(c=>c.name);
  assert.deepEqual(cols.sort(),['created_at','from_seq','mac','prev_chain','seq']);
  // Appends continue from the true head even when the newest receipt has expired.
  now+=30*H;await s.applyRetention();
  assert.equal((await ids(s)).length,0);
  await s.appendReceipts([entry(7,iso(now))],'r');
  const [row]=await s.all('SELECT seq FROM lt_receipts');assert.equal(Number(row.seq),7,'sequence continues after expired head');
  v=await s.verifyChain();assert.equal(v.ok,true,v.reason);assert.equal(v.checked,1);
  // Tampering with the checkpoint or a retained receipt breaks verification.
  const [cp]=await s.all("SELECT value FROM lt_meta WHERE key='chain_checkpoint'");
  await s.adapter.batch([{sql:"UPDATE lt_meta SET value=? WHERE key='chain_checkpoint'",params:[cp.value.replace(/"seq":\d+/,'"seq":99')]}]);
  assert.equal((await s.verifyChain()).ok,false);
});

test('R01 expiry on read is unchanged and restore never resurrects expired receipts or drops fresh ones',async()=>{
  let now=T0+48*H;const {s}=await newStore({clock:()=>now});
  await s.appendReceipts([entry(1,iso(now-1*H))],'r');
  await s.appendReceipts([entry(2,iso(now-20*H))],'r');
  await s.appendReceipts([entry(3,iso(now-2*H))],'r');
  const {body,manifest}=await s.backup();
  assert.equal(manifest.tables.lt_receipts,3);
  now+=6*H;// receipt 2 is now 26h old: expired on read before any maintenance
  assert.equal(await s.receipt(rid(2)),null);
  assert.deepEqual((await s.receipts()).map(r=>r.id).sort(),[rid(1),rid(3)]);
  const {s:t}=await newStore({clock:()=>now});
  const out=await t.restore(body,manifest);
  assert.deepEqual(await ids(t),[rid(1),rid(3)],'fresh receipts restored, expired one excluded');
  assert.equal(out.chain.ok,true,out.chain.reason);assert.equal(out.chain.verified,true);assert.equal(out.chain.gapsAuthenticated,1);
  assert.equal((await t.receipt(rid(3))).verified,true);
  // A backup taken after maintenance carries the authenticated anchor and restores verifiably.
  await s.applyRetention();
  const b2=await s.backup();assert.equal(b2.manifest.tables.lt_chain_anchors,1);
  const {s:u}=await newStore({clock:()=>now});
  assert.equal((await u.restore(b2.body,b2.manifest)).chain.ok,true);
});

// ══ R03 Publication integrity ═══════════════════════════════════════════════
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {harvest,scan,buildCandidate,preflight,review,loadLedger,bundleCandidate,cloneArtifact,lineFingerprint,mediaKind,REVIEW_LEDGER,CANDIDATE_BRANCH} from '../scripts/publication-lib.mjs';

// Constructed restricted material (no provider data).
const POOL='Qw7ErTyUiPpAsDfGhJkLmNbVcXz98765abcDEFghJKm';
const RECEIVED='2026-11-30T14:07:21.318Z';
const PNG=Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a50000000049454e44ae426082','hex');
const sh=(cwd,...a)=>execFileSync('git',a,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{...process.env,GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@example.test',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@example.test'}});
function pubRepo(){
  const dir=mkdtempSync(join(tmpdir(),'lt-close-src-'));
  sh(dir,'init','-q','-b','main');sh(dir,'config','commit.gpgsign','false');
  const w=(p,t)=>{mkdirSync(join(dir,p,'..'),{recursive:true});writeFileSync(join(dir,p),t);};
  w('test/fixtures/longtail/pools.json',JSON.stringify({data:[{address:POOL}],receivedAt:RECEIVED}));
  w('docs/notes.md','Method notes.\n');w('src/app.mjs','export const x=1;\n');
  sh(dir,'add','-A');sh(dir,'commit','-q','-m','one');
  return {dir,w};
}
const tmpOut=()=>{const d=mkdtempSync(join(tmpdir(),'lt-close-out-'));rmSync(d,{recursive:true});return d;};

test('R03 a detached checkout on no branch builds the exact commit, fully rewritten, with nothing unfiltered reachable',async()=>{
  const {dir,w}=pubRepo();
  sh(dir,'checkout','-q','--detach');
  w('docs/detached.md','Only on the detached commit.\n');sh(dir,'add','-A');sh(dir,'commit','-q','-m','detached-only');
  const pinned=sh(dir,'rev-parse','HEAD').trim();
  assert.equal(preflight(dir).detached,true);assert.equal(preflight(dir).commit,pinned);
  const out=tmpOut();
  try{
    const h=harvest(dir);
    const b=buildCandidate(dir,out,h.tokens);
    assert.equal(b.source.commit,pinned);
    assert.equal(sh(out,'symbolic-ref','HEAD').trim(),'refs/heads/'+CANDIDATE_BRANCH);
    assert.deepEqual(sh(out,'for-each-ref','--format=%(refname)').trim().split('\n'),['refs/heads/'+CANDIDATE_BRANCH]);
    assert.ok(sh(out,'ls-tree','-r','--name-only','HEAD').split('\n').includes('docs/detached.md'),'candidate is the pinned commit, not a branch tip');
    assert.equal(sh(out,'rev-list','--all','--objects').includes('test/fixtures'),false,'no unfiltered object reachable');
    assert.deepEqual(scan(out,h.tokens).findings,[]);
  }finally{rmSync(dir,{recursive:true,force:true});rmSync(out,{recursive:true,force:true});}
});

test('R03 shallow or unresolvable sources and existing outputs are rejected before any output is generated',async()=>{
  const {dir}=pubRepo();const shallow=tmpOut(),out=tmpOut();
  try{
    sh(tmpdir(),'clone','-q','--depth','1','file://'+dir,shallow);
    assert.throws(()=>buildCandidate(shallow,out,new Map()),/shallow/);
    assert.equal(existsSync(out),false,'no output after a rejected build');
    assert.throws(()=>buildCandidate(dir,out,new Map(),{commit:'no-such-ref'}),/does not resolve/);
    assert.equal(existsSync(out),false);
    mkdirSync(out);assert.throws(()=>buildCandidate(dir,out,new Map()),/already exists/);
  }finally{for(const d of [dir,shallow,out])rmSync(d,{recursive:true,force:true});}
});

test('R03 review catches screenshots, paraphrased observations and observed timestamps in docs and history; reviewed items clear',async()=>{
  const {dir,w}=pubRepo();
  try{
    // A screenshot, a paraphrased observation and a recorded receipt time, committed then removed (history only).
    w('docs/shot.png',PNG);
    const para='On the day, NVDAx traded at $187.42 on the largest venue, a 63 bps premium.';
    w('docs/notes.md','Method notes.\n'+para+'\nReceipt received '+RECEIVED+'.\n');
    sh(dir,'add','-A');sh(dir,'commit','-q','-m','leak');
    sh(dir,'rm','-q','docs/shot.png');w('docs/notes.md','Method notes.\n');sh(dir,'add','-A');sh(dir,'commit','-q','-m','cleanup');
    assert.equal(mediaKind('docs/shot.png',PNG),'png');
    const h=harvest(dir);
    assert.equal(h.tokens.get(RECEIVED),'observed-timestamp','recorded instants are harvested');
    const s=scan(dir,h.tokens,{allowExcluded:true});
    assert.ok(s.findings.some(f=>f.kind==='observed-timestamp'&&f.path==='docs/notes.md'),'timestamp found in documentation history');
    let r=review(dir,loadLedger(dir),{allowExcluded:true});
    assert.ok(r.findings.some(f=>f.rule==='unreviewed-media'&&f.path==='docs/shot.png'));
    assert.ok(r.findings.some(f=>f.rule==='unreviewed-observation-phrasing'&&f.fingerprint===lineFingerprint(para)));
    // Findings never carry the reviewed text.
    assert.equal(JSON.stringify(r.findings).includes('187.42'),false);
    // A reviewed ledger clears them; a ledger entry without a reason is refused.
    const sha=(await import('node:crypto')).createHash('sha256').update(PNG).digest('hex');
    w(REVIEW_LEDGER,JSON.stringify({format:'aftermarket-longtail-publication-review-v1',media:[{sha256:sha,reason:'constructed one-pixel test image'}],lines:[{fingerprint:lineFingerprint(para),reason:'constructed test sentence, not data'}]}));
    r=review(dir,loadLedger(dir),{allowExcluded:true});assert.deepEqual(r.findings,[]);
    w(REVIEW_LEDGER,JSON.stringify({format:'aftermarket-longtail-publication-review-v1',media:[],lines:[{fingerprint:'0'.repeat(16),reason:''}]}));
    assert.throws(()=>loadLedger(dir),/without a reason/);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('R03 the artifact is a bundle; an independent clone of it is identical to the candidate and passes the scans',async()=>{
  const {dir}=pubRepo();const out=tmpOut();
  try{
    const h=harvest(dir);buildCandidate(dir,out,h.tokens);
    const a=bundleCandidate(out,out+'.bundle');assert.match(a.sha256,/^[0-9a-f]{64}$/);
    const c=cloneArtifact(a.path);
    try{
      assert.equal(sh(c,'rev-parse','HEAD^{tree}').trim(),sh(out,'rev-parse','HEAD^{tree}').trim());
      assert.deepEqual(sh(c,'for-each-ref','--format=%(refname)').trim().split('\n'),['refs/heads/'+CANDIDATE_BRANCH]);
      assert.equal(sh(c,'remote').trim(),'');
      assert.deepEqual(scan(c,h.tokens).findings,[]);
      assert.deepEqual(review(c,loadLedger(c)).findings,[]);
    }finally{rmSync(c,{recursive:true,force:true});}
  }finally{for(const d of [dir,out,out+'.bundle'])rmSync(d,{recursive:true,force:true});}
});
