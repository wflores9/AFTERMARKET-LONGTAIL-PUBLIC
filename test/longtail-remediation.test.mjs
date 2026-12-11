// LT-02-R01 regression suite: one or more tests per independent acceptance
// finding (R1–R7; R3 workerd proofs live in longtail-worker.test.mjs, R8 in
// longtail-publication.test.mjs). Unit checks of pure functions use explicit
// constructed inputs and say so; provider data comes only from recorded
// fixtures. Nothing here contacts a provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {openStore,sqliteAdapter,retentionPolicy,normalizeRetention,RETENTION_CACHE,RETENTION_APPROVED,INTERRUPTED_AFTER_MS} from '../src/longtail/store.mjs';
import {venueClassFrom,plan} from '../src/longtail/collector.mjs';
import {recompute,recordHistoryAnalysis,equitiesHistory,dislocationHistoryFor,observatoryHistory,windowFrom} from '../src/longtail/research.mjs';
import {poolState,poolSurvival,developmentCurve,liquidityMigration,equityHistory} from '../src/longtail/history.mjs';
import {parsePool,observatoryReport} from '../src/longtail/observatory.mjs';
import {hourlySeries,windowed,profile,compareProfiles,returns,candlesFromChart,candlesFromPool} from '../src/longtail/fingerprint.mjs';
import {venuesFromTickers,venueWeights,dislocationReport,cappedWeights,REFERENCE,DISLOCATION_METHOD} from '../src/longtail/dislocation.mjs';
import {equitiesReport,quoteFreshness} from '../src/longtail/equities.mjs';
import {createRouter,readOnlyAllowed,STATIC} from '../src/longtail/router.mjs';
import {longtailWorker} from '../edge/longtail/worker.mjs';

const KEY=Buffer.alloc(32,7).toString('base64');
const H=3600000;
const sha=s=>createHash('sha256').update(s).digest('hex');
const T0=Date.parse('2026-12-08T00:00:00.000Z');
const iso=ms=>new Date(ms).toISOString();
const receiptFor=(data,{id,at,resource='/api/v3/x'})=>{const b=JSON.stringify(data);return {id,provider:'coingecko-pro',origin:'o',resource,requestedAt:at,receivedAt:at,status:200,bytes:b.length,sha256:sha(b)};};
const rid=i=>String(i).padStart(24,'0');
async function newStore({clock,retention,key=KEY,db=new DatabaseSync(':memory:'),adapter}={}){
  const s=await openStore(adapter??sqliteAdapter(db),{payloadKey:key,clock,retention});await s.init();return s;
}
const TABLES=['lt_receipts','lt_runs','lt_pools','lt_pool_obs','lt_venues','lt_venue_obs','lt_dislocation_snap','lt_equity_obs','lt_conflicts','lt_analyses','lt_budget'];
async function countAll(s){const o={};for(const t of TABLES)o[t]=Number((await s.all(`SELECT COUNT(*) n FROM ${t}`))[0].n);return o;}

// Populate every table with provider-derived rows observed at `at`.
async function populate(s,at,{n=1,suffix=''}={}){
  const data={v:n,suffix},r=receiptFor(data,{id:rid(n),at});
  const pool='P'.repeat(31)+n,coin='foo';
  await s.persistRun({run:{id:'run-'+n,kind:'t',origin:'test',startedAt:at},entries:[{receipt:r,data}],
    pools:[{network:'solana',address:pool,name:'X',dex:'d',seen_at:at,source:'new',tracked:true}],
    venues:[{venue_id:'ven'+n,name:'V',centralized:true,verified_at:at,receipt_id:r.id}],
    obs:{lt_pool_obs:[{network:'solana',address:pool,observed_at:at,known_at:at,source:'new',reserve_usd:5000,trades1h:1,receipt_id:r.id}],
      lt_venue_obs:[{coin,observed_at:at,known_at:at,venue_id:'ven'+n,venue:'V',pair:'FOO/USDT',type:'cex',classification:'verified-cex',price_usd:1,volume24h_usd:5000,receipt_id:r.id}],
      lt_equity_obs:[{id:'foo-xstock',observed_at:at,known_at:at,underlying:'Foo',share_class:'common',wrapper:'xStocks',price_usd:10,volume24h_usd:5000,provider_updated_at:at,receipt_id:r.id}]},
    snapshots:[{coin,observed_at:at,reference_usd:1,seal:'s'.repeat(64)}],
    analyses:[{seal:sha('a'+n),kind:'equities',method:'tokenized-equities-v3',params:{},generatedAt:at,receiptIds:[r.id],resultDigest:'d'}]});
  // A conflicting replay of the same equity observation key.
  await s.persistRun({run:{id:'run-c'+n,kind:'t',origin:'test',startedAt:at},obs:{lt_equity_obs:[{id:'foo-xstock',observed_at:at,known_at:at,price_usd:11,volume24h_usd:5000,receipt_id:r.id}]}});
  await s.spendBudget(1,100);
  return r;
}

// ══ R1 Retention and recovery ═══════════════════════════════════════════════
test('R1 default retention is the 24h provider-cache window; extended history needs explicit approval',()=>{
  assert.equal(retentionPolicy({}),RETENTION_CACHE);
  assert.equal(RETENTION_CACHE.payloadHours,24);assert.equal(RETENTION_CACHE.observationHours,24);
  for(const v of ['true','1','YES',' yes'])assert.equal(retentionPolicy({LT_HISTORY_RETENTION_APPROVED:v}),RETENTION_CACHE,v);
  assert.equal(retentionPolicy({LT_HISTORY_RETENTION_APPROVED:'yes'}),RETENTION_APPROVED);
  assert.throws(()=>normalizeRetention({payloadHours:48,observationHours:24}),/outlive/);
  assert.throws(()=>normalizeRetention({payloadHours:0,observationHours:24}),/invalid/);
});

test('R1 expiry is enforced on every read before maintenance runs: receipts, payloads, history, classifications, analyses, recompute',async()=>{
  let now=T0+H;
  const s=await newStore({clock:()=>now,retention:{payloadHours:24,observationHours:48}});
  const r=await populate(s,iso(T0));
  assert.equal((await s.receipt(r.id)).verified,true);
  // 25h: payload expired on read, ciphertext still physically present (no maintenance yet).
  now=T0+25*H;
  const got=await s.receipt(r.id);
  assert.equal(got.payload,null);assert.equal(got.verified,null);assert.match(got.reason,/expired/);
  assert.equal((await s.receipts())[0].payloadState,'expired');
  assert.equal((await s.all("SELECT payload_state FROM lt_receipts"))[0].payload_state,'sealed','not yet purged: enforcement is at read time');
  const nr=await recompute(s,sha('a1'));assert.equal(nr.status,'not-reproducible');assert.match(nr.unavailable[0].reason,/expired/);
  // 49h: observations, classifications, analyses and the receipt itself are expired.
  now=T0+49*H;
  assert.equal(await s.receipt(r.id),null);
  assert.equal((await s.receipts()).length,0);
  const until=iso(now);
  assert.equal((await equitiesHistory(s,{until,hours:168},{maxHours:168,clock:()=>now})).observations,0);
  const dh=await dislocationHistoryFor(s,{coin:'foo',until,hours:168},{clock:()=>now});
  assert.equal(dh.snapshots,0);assert.equal(dh.window.clipped,true);assert.equal(dh.window.since,s.cutoffs().observation);
  const oh=await observatoryHistory(s,{until,hours:96},{clock:()=>now});assert.equal(oh.coverage.observations,0);assert.equal(oh.survival.cohort,0);
  assert.equal((await venueClassFrom(s)).size,0);
  assert.equal((await recompute(s,sha('a1'))).status,'expired');
  assert.equal((await countAll(s)).lt_pool_obs,1,'rows still stored until maintenance; never read');
});

test('R1 maintenance covers every provider-derived table, conflicts and classifications included',async()=>{
  let now=T0+H;
  const s=await newStore({clock:()=>now});
  await populate(s,iso(T0));
  const before=await countAll(s);
  for(const t of TABLES)assert.ok(before[t]>0,t+' populated');
  now=T0+25*H;
  const r=await s.applyRetention();
  assert.equal(r.policy,'provider-cache-24h');
  const after=await countAll(s);
  for(const t of ['lt_receipts','lt_pools','lt_pool_obs','lt_venues','lt_venue_obs','lt_dislocation_snap','lt_equity_obs','lt_conflicts','lt_analyses'])assert.equal(after[t],0,t+' purged');
  assert.equal(after.lt_runs,before.lt_runs,'run records hold no provider data and keep their own window');
  assert.equal(r.conflicts,1);assert.equal(r.venues,1);
  assert.equal((await s.verifyChain()).ok,true);
});

test('R1 exactly the expired receipts are purged (not a sequence prefix) and the retained chain stays verifiable',async()=>{
  let now=T0+H;
  const s=await newStore({clock:()=>now});
  // Out-of-order receivedAt: seq 2 was received earlier than seq 1.
  const a={a:1},b={b:2},c={c:3};
  await s.appendReceipts([{receipt:receiptFor(a,{id:rid(1),at:iso(T0+2*H)}),data:a},{receipt:receiptFor(b,{id:rid(2),at:iso(T0)}),data:b},{receipt:receiptFor(c,{id:rid(3),at:iso(T0+5*H)}),data:c}]);
  now=T0+24.5*H;
  await s.applyRetention();
  const seqs=(await s.all('SELECT seq FROM lt_receipts ORDER BY seq')).map(r=>Number(r.seq));
  assert.deepEqual(seqs,[1,3],'seq 1 is 22.5h old and retained; only seq 2 (24.5h) expired');
  const ch=await s.verifyChain();assert.equal(ch.ok,true);assert.equal(ch.verified,true);assert.equal(ch.gapsAuthenticated,1);assert.equal(ch.checked,2);
});

test('R1 backups exclude expired data and restores never resurrect it',async()=>{
  let now=T0+H;
  const s=await newStore({clock:()=>now,retention:{payloadHours:24,observationHours:48}});
  await populate(s,iso(T0),{n:1});
  now=T0+30*H+60000;
  await populate(s,iso(T0+30*H),{n:2});
  now=T0+31*H;
  const {body,manifest}=await s.backup();
  assert.equal(manifest.tables.lt_pool_obs,2);
  assert.equal(manifest.expiredExcluded.lt_receipts,0);
  const rows=body.trim().split('\n').map(l=>JSON.parse(l));
  const first=rows.find(x=>x.t==='lt_receipts'&&x.row.id===rid(1)).row;
  assert.equal(first.payload_state,'expired');assert.equal(first.payload_ct,null,'expired ciphertext never leaves in a backup');
  // Restore 20h later: the first run's rows are past the 48h window.
  let later=T0+50*H;
  const t1=await newStore({clock:()=>later,retention:{payloadHours:24,observationHours:48}});
  const out=await t1.restore(body,manifest);
  assert.equal(out.chain.ok,true);
  assert.equal(out.expiredExcluded.lt_pool_obs,1);assert.equal(out.expiredExcluded.lt_receipts,1);
  const c=await countAll(t1);
  assert.equal(c.lt_pool_obs,1);assert.equal(c.lt_receipts,1);assert.equal(c.lt_conflicts,1);assert.equal(c.lt_venues,1);
  assert.equal((await t1.receipt(rid(2))).verified,true);
  // Restore after everything expired: nothing provider-derived is written.
  later=T0+100*H;
  const t2=await newStore({clock:()=>later,retention:{payloadHours:24,observationHours:48}});
  const out2=await t2.restore(body,manifest);
  const c2=await countAll(t2);
  for(const t of ['lt_receipts','lt_pool_obs','lt_venue_obs','lt_equity_obs','lt_dislocation_snap','lt_pools','lt_venues','lt_conflicts','lt_analyses'])assert.equal(c2[t],0,t);
  assert.equal(out2.chain.ok,true);
  // A crafted backup holding a sealed payload past its expiry is stripped on restore.
  const crafted=rows.map(x=>x.t==='lt_receipts'&&x.row.id===rid(2)?{...x,row:{...x.row,payload_expires_at:iso(T0+31*H)}}:x).map(x=>JSON.stringify(x)).join('\n')+'\n';
  const t3=await newStore({clock:()=>T0+40*H,retention:{payloadHours:24,observationHours:48}});
  await t3.restore(crafted,{...manifest,sha256:sha(crafted)});
  const [p]=await t3.all('SELECT payload_state,payload_ct FROM lt_receipts WHERE id=?',[rid(2)]);
  assert.equal(p.payload_state,'expired');assert.equal(p.payload_ct,null);
});

test('R1 restore refuses any non-empty target table, not only receipts',async()=>{
  const s=await newStore({clock:()=>T0+H});
  await populate(s,iso(T0));
  const {body,manifest}=await s.backup();
  const t=await newStore({clock:()=>T0+H});
  await t.adapter.batch([{sql:"INSERT INTO lt_equity_obs(id,observed_at,known_at,receipt_id,digest) VALUES('x',?,?,'r','d')",params:[iso(T0),iso(T0)]}]);
  await assert.rejects(t.restore(body,manifest),/not empty/);
});

test('R1 interrupted writes are detected, recovered and replayed idempotently',async()=>{
  let now=T0+60000,failAt=0,calls=0;
  const db=new DatabaseSync(':memory:');
  const base=sqliteAdapter(db);
  const flaky={...base,async batch(list){calls++;if(failAt&&calls===failAt)throw Error('simulated isolate termination');return base.batch(list);}};
  const s=await newStore({clock:()=>now,adapter:flaky});
  const data={v:1},r=receiptFor(data,{id:rid(9),at:iso(T0)});
  const obs=Array.from({length:120},(_,i)=>({network:'solana',address:'Q'.repeat(30)+String(i).padStart(2,'0'),observed_at:iso(T0),known_at:iso(T0),source:'new',reserve_usd:5000,trades1h:0,receipt_id:r.id}));
  const job={run:{id:'run-x',kind:'t',origin:'test',startedAt:iso(T0)},entries:[{receipt:r,data}],obs:{lt_pool_obs:obs}};
  // Batches: 1 run marker, 2 receipts, 3 first 80 statements, 4 next ... fail on the second observation batch.
  calls=0;failAt=4;
  await assert.rejects(s.persistRun(job),/simulated/);
  failAt=0;
  const [run]=await s.all("SELECT status FROM lt_runs WHERE id='run-x'");assert.equal(run.status,'writing');
  assert.equal((await s.verifyChain()).ok,true,'a partial write never breaks the chain');
  const partial=Number((await s.all('SELECT COUNT(*) n FROM lt_pool_obs'))[0].n);
  assert.ok(partial>0&&partial<120,'atomic per batch: the committed batch survives, the failed one is absent');
  assert.deepEqual((await s.recover()).interruptedRuns,[],'not yet past the interruption threshold');
  now+=INTERRUPTED_AFTER_MS+1;
  const rec=await s.recover();
  assert.deepEqual(rec.interruptedRuns,['run-x']);assert.equal(rec.receiptsFromInterruptedRuns,1);assert.equal(rec.chain.ok,true);
  assert.equal((await s.all("SELECT status FROM lt_runs WHERE id='run-x'"))[0].status,'interrupted');
  const again=await s.persistRun(job);
  assert.equal(again.receipts,0);assert.equal(again.replayedReceipts,1);assert.equal(again.conflicts,0);
  assert.equal(again.inserted,120-partial);
  assert.equal(Number((await s.all('SELECT COUNT(*) n FROM lt_pool_obs'))[0].n),120);
  assert.equal((await s.all("SELECT status FROM lt_runs WHERE id='run-x'"))[0].status,'ok');
});

test('R1 a failing statement rolls back its whole batch',async()=>{
  const s=await newStore({clock:()=>T0});
  await assert.rejects(s.adapter.batch([{sql:"INSERT INTO lt_budget(day,requests) VALUES('d',1)"},{sql:'INSERT INTO lt_missing VALUES(1)'}]));
  assert.equal((await s.all('SELECT COUNT(*) n FROM lt_budget'))[0].n,0);
});

// Minimal D1 binding over node:sqlite (prepare/bind/all/batch) for the Worker's
// scheduled handler outside workerd.
function d1Shim(db){
  class S{constructor(sql,params=[]){this.sql=sql;this.params=params;}bind(...p){return new S(this.sql,p);}
    async all(){return {results:db.prepare(this.sql).all(...this.params).map(r=>({...r}))};}}
  return {prepare:sql=>new S(sql),async batch(list){
    db.exec('BEGIN IMMEDIATE');
    try{const out=list.map(s=>{const st=db.prepare(s.sql);if(/^\s*select/i.test(s.sql))return {results:st.all(...s.params),meta:{changes:0}};return {meta:{changes:Number(st.run(...s.params).changes)}};});db.exec('COMMIT');return out;}
    catch(e){db.exec('ROLLBACK');throw e;}}};
}

test('R1 Worker maintenance runs without the provider key; collection is disabled unless authorized',async t=>{
  const real=globalThis.fetch;const calls=[];
  globalThis.fetch=async(...a)=>{calls.push(a[0]);return new Response('{}',{status:599});};
  t.after(()=>{globalThis.fetch=real;});
  const logs=[];const log=console.log;console.log=m=>logs.push(m);t.after(()=>{console.log=log;});
  const db=new DatabaseSync(':memory:');
  let now=T0+H;
  const seed=await newStore({clock:()=>now,db});await populate(seed,iso(T0));
  now=T0+26*H;
  const w=longtailWorker({clock:()=>now,checkAccess:async()=>null});
  // No key, no authorization: maintenance purges, no provider request.
  await w.scheduled({scheduledTime:now},{LT_DB:d1Shim(db),LT_PAYLOAD_KEY:KEY},{});
  const out=JSON.parse(logs.at(-1));
  assert.equal(out.maintenance.poolObs,1);assert.equal(out.maintenance.receipts,1);assert.match(out.collection,/disabled/);
  assert.equal(Number(db.prepare('SELECT COUNT(*) n FROM lt_pool_obs').get().n),0);
  // Key present but collection not authorized: still no provider request.
  await w.scheduled({scheduledTime:now+15*60000},{LT_DB:d1Shim(db),CG_API_KEY:'CG-'+'k'.repeat(20)},{});
  assert.match(JSON.parse(logs.at(-1)).collection,/disabled/);
  assert.equal(JSON.parse(logs.at(-1)).maintenance,undefined,'maintenance runs once per hour (first slot)');
  // Authorized but no key: skipped explicitly.
  await w.scheduled({scheduledTime:now},{LT_DB:d1Shim(db),LT_COLLECTION_AUTHORIZED:'yes'},{});
  assert.match(JSON.parse(logs.at(-1)).collection,/skipped/);
  assert.equal(calls.length,0,'zero provider requests');
  // The collection plan itself carries no retention task.
  for(let m=0;m<60;m+=15)for(let h=0;h<24;h++)assert.ok(!plan(new Date(Date.UTC(2026,11,8,h,m))).some(x=>x.task==='retention'));
});

test('R1 local collection refuses to start without explicit authorization (no provider contact)',()=>{
  const r=spawnSync(process.execPath,['src/longtail-store-cli.mjs','collect','--once'],{env:{PATH:process.env.PATH,LT_DB_PATH:':memory:',LT_PAYLOAD_KEY:KEY},encoding:'utf8'});
  assert.notEqual(r.status,0);assert.match(r.stdout+r.stderr,/collection disabled/);
});

// ══ R2 Provider budget ══════════════════════════════════════════════════════
test('R2 initial reservation on an empty ledger is admitted only within the limit',async()=>{
  const s=await newStore({clock:()=>T0});
  assert.equal(await s.spendBudget(6,5),false,'empty ledger, n > limit');
  assert.equal((await s.all('SELECT COUNT(*) n FROM lt_budget'))[0].n,0,'refused reservation leaves no row');
  assert.equal(await s.spendBudget(1,0),false,'limit 0 admits nothing');
  assert.equal(await s.spendBudget(5,5),true,'n = limit admitted');
  assert.equal(await s.spendBudget(1,5),false,'boundary: limit reached');
  const s2=await newStore({clock:()=>T0});
  assert.equal(await s2.spendBudget(4,5),true);assert.equal(await s2.spendBudget(1,5),true);assert.equal(await s2.spendBudget(1,5),false);
  assert.equal((await s2.all('SELECT requests FROM lt_budget'))[0].requests,5);
  for(const [n,l] of [[0,5],[-1,5],[1.5,5],[NaN,5],[1,-1],[1,NaN],[1,'5']])await assert.rejects(s2.spendBudget(n,l),/invalid budget/,String([n,l]));
});

test('R2 concurrent reservations never overshoot the daily limit',async()=>{
  const s=await newStore({clock:()=>T0});
  const res=await Promise.all(Array.from({length:40},(_,i)=>s.spendBudget(1+(i%3),25)));
  const used=(await s.all('SELECT requests FROM lt_budget'))[0].requests;
  assert.ok(used<=25);
  const admitted=res.reduce((a,ok,i)=>a+(ok?1+(i%3):0),0);
  assert.equal(admitted,used,'admitted reservations equal the ledger exactly');
  // A second store instance on the same database shares the ledger.
  const db=new DatabaseSync(':memory:');
  const a=await newStore({clock:()=>T0,db}),b=await openStore(sqliteAdapter(db),{payloadKey:KEY,clock:()=>T0});
  const both=await Promise.all([...Array.from({length:10},()=>a.spendBudget(1,10)),...Array.from({length:10},()=>b.spendBudget(1,10))]);
  assert.equal(both.filter(Boolean).length,10);
});

// ══ R3 Qualification identity (router level; workerd proofs in longtail-worker) ══
test('R3 read-only identities reach only an explicit allowlist and never write or call the provider',async()=>{
  for(const p of Object.keys(STATIC))assert.equal(readOnlyAllowed('GET',p),true,p);
  for(const p of ['/api/health','/api/networks','/api/history/observatory','/api/history/dislocation','/api/history/equities','/api/store','/api/analyses','/api/evidence','/api/evidence/'+'a'.repeat(24),'/api/evidence/recompute/'+'b'.repeat(64)])
    assert.equal(readOnlyAllowed('GET',p),true,p);
  for(const p of ['/api/observatory','/api/fingerprint','/api/dislocation','/api/equities','/api/search','/api/admin/verify','/api/history/other','/api/evidence/recompute/x','/x'])
    assert.equal(readOnlyAllowed('GET',p),false,p);
  assert.equal(readOnlyAllowed('POST','/api/store'),false);
  const s=await newStore({clock:()=>T0+H});await populate(s,iso(T0));
  const before=await countAll(s);
  let provider=0;
  const client={status:()=>({}),request:async()=>{provider++;throw Error('must not be called');}};
  const r=createRouter({client,store:s,authorize:async()=>({ok:true,identity:'qualification',readOnly:true})});
  const req=p=>r(new Request('https://lt.test'+p));
  for(const p of ['/api/observatory','/api/fingerprint?a=coin:foo','/api/dislocation?coin=foo','/api/equities','/api/search?q=foo'])assert.equal((await req(p)).status,403,p);
  assert.equal((await r(new Request('https://lt.test/api/admin/retention',{method:'POST',headers:{'x-longtail-admin':'1'}}))).status,403);
  const until=encodeURIComponent(iso(T0+H));
  for(const p of ['/api/history/observatory?until='+until,'/api/history/equities?until='+until,'/api/history/dislocation?coin=foo&until='+until,'/api/store','/api/analyses','/api/evidence'])assert.equal((await req(p)).status,200,p);
  const ev=await (await req('/api/evidence/'+rid(1))).json();
  assert.equal(ev.payloadExcerpt,null);assert.match(ev.reason,/withheld/);
  assert.equal(provider,0);
  assert.deepEqual(await countAll(s),before,'no persistent write under the read-only identity');
  // The owner path still records history analyses.
  const owner=createRouter({store:s,authorize:async()=>({ok:true,identity:'owner'})});
  await owner(new Request('https://lt.test/api/history/equities?until='+until));
  assert.equal((await countAll(s)).lt_analyses,before.lt_analyses+1);
});

// ══ R4 Observatory ═══════════════════════════════════════════════════════════
test('R4 missing activity is unknown, never dormant, with explicit denominators',()=>{
  // Constructed observations (unit check).
  const p={address:'A',first_seen_at:iso(T0),tracked:1};
  const o=(m,reserve,trades)=>({observed_at:iso(T0+m*60000),reserve_usd:reserve,trades1h:trades});
  assert.equal(poolState(p,[o(60,5000,null)],1,T0+2*H).state,'activity-unknown');
  assert.equal(poolState(p,[o(60,5000,undefined)],1,T0+2*H).state,'activity-unknown');
  assert.equal(poolState(p,[o(60,5000,0)],1,T0+2*H).state,'dormant');
  const pools=['A','B','C','D'].map(a=>({...p,address:a}));
  const s=poolSurvival(pools,[{...o(60,5000,3),address:'A'},{...o(60,5000,null),address:'B'},{...o(60,5000,0),address:'C'},{...o(60,10,null),address:'D'}],{now:T0+2*H});
  const h=s.horizons[0];
  assert.equal(h['activity-unknown'],1);assert.equal(h.observed,4);assert.equal(h.activityObserved,2);
  assert.equal(h.survivalPct,75);assert.equal(h.activePct,50,'active / activity-observed, not / observed');
  assert.deepEqual(h.denominators.active,{numerator:1,denominator:2,excluded:{activityUnknown:1,depleted:1,unobserved:0}});
  assert.equal(h.denominators.survival.denominator,4);
  const dc=developmentCurve(pools.map(x=>({...x,created_at:iso(T0)})),[{...o(30,5000,null),address:'A'},{...o(30,5000,2),address:'B'}]);
  assert.equal(dc[0].observations,2);assert.equal(dc[0].activityObservations,1);assert.equal(dc[0].activePct,100);
});

test('R4 provider pools without last-hour transactions are parsed as unknown activity',()=>{
  const raw=(addr,h1)=>({attributes:{address:addr,name:'X',pool_created_at:iso(T0-30*60000),reserve_in_usd:'5000',transactions:{h24:{buys:1,sells:1},...(h1===undefined?{}:{h1})}},relationships:{}});
  const at=iso(T0);
  assert.equal(parsePool(raw('X'.repeat(32),undefined),'solana','new',at).trades1h,null);
  assert.equal(parsePool(raw('X'.repeat(32),{buys:0}),'solana','new',at).trades1h,null,'one side missing and no trade: unknown');
  assert.equal(parsePool(raw('X'.repeat(32),{buys:2}),'solana','new',at).trades1h,2,'a reported trade proves activity');
  assert.equal(parsePool(raw('X'.repeat(32),{buys:0,sells:0}),'solana','new',at).trades1h,0);
  const pools=[raw('A'.repeat(32),undefined),raw('B'.repeat(32),{buys:1,sells:0}),raw('C'.repeat(32),{buys:0,sells:0})].map(r=>parsePool(r,'solana','new',at));
  const band=observatoryReport(pools,{network:'solana',observedAt:at}).ageBands.find(b=>b.label==='<1h');
  assert.equal(band.pools,3);assert.equal(band.activityObserved,2);assert.equal(band.activityUnknown,1);
  assert.equal(band.activeLastHourPct,50,'1 active of 2 with reported activity; the unknown pool is not counted as inactive');
});

test('R4 liquidity migration keeps the latest observation per pool per hour (stored-query regression)',async()=>{
  const s=await newStore({clock:()=>T0+3*H});
  const r=receiptFor({m:1},{id:rid(5),at:iso(T0)});
  await s.appendReceipts([{receipt:r,data:{m:1}}]);
  const pool=(a,dex)=>({network:'solana',address:a,name:a,dex,seen_at:iso(T0),source:'new',tracked:false});
  const ob=(a,min,reserve)=>({network:'solana',address:a,observed_at:iso(T0+min*60000),known_at:iso(T0+min*60000),source:'new',reserve_usd:reserve,receipt_id:r.id});
  await s.persistRun({run:{id:'m',kind:'t',origin:'test',startedAt:iso(T0)},pools:[pool('A'.repeat(32),'x'),pool('B'.repeat(32),'y')],
    obs:{lt_pool_obs:[ob('A'.repeat(32),5,100),ob('A'.repeat(32),50,300),ob('B'.repeat(32),20,100),ob('A'.repeat(32),70,200)]}});
  const h=await observatoryHistory(s,{until:iso(T0+2*H),hours:3},{clock:()=>T0+3*H});
  const [h0,h1]=h.migration.series;
  assert.equal(h0.totalReserveUsd,400,'pool A counted once at its latest in-hour value (300), plus B (100)');
  assert.equal(h0.sharePct.x,75);assert.equal(h0.pools,2);
  assert.equal(h1.totalReserveUsd,200);assert.equal(h1.sharePct.x,100);
  const m=liquidityMigration([{hour:'h',dex:null,reserve_usd:50,pools:1},{hour:'h',dex:'a',reserve_usd:50,pools:1},{hour:'h',dex:'b',reserve_usd:0,pools:1}]);
  assert.equal(m.series[0].totalReserveUsd,100);
});

// ══ R5 Market Fingerprint ═══════════════════════════════════════════════════
const k=(t,c,extra={})=>({t,o:c,h:c,l:c,c,v:100,...extra});
test('R5 observations are sorted and duplicate hours resolve deterministically regardless of input order',()=>{
  // Constructed points (unit check): hour 1 has two samples, the later wins; hour 2 has a conflicting exact duplicate.
  const pts=[k(T0,10),k(T0+H+60000,11),k(T0+H+3000000,12),k(T0+2*H,13),k(T0+2*H,14),k(T0+3*H,15),k(T0+3*H,15)];
  const a=hourlySeries(pts),b=hourlySeries([...pts].reverse()),c=hourlySeries([pts[3],pts[0],pts[6],pts[2],pts[5],pts[1],pts[4]]);
  assert.deepEqual(a,b);assert.deepEqual(a,c);
  assert.deepEqual(a.candles.map(x=>[x.t,x.c]),[[T0,10],[T0+H,12],[T0+3*H,15]]);
  assert.equal(a.conflictingHours,1);assert.equal(a.duplicatesResolved,3);
  for(let i=1;i<a.candles.length;i++)assert.ok(a.candles[i].t>a.candles[i-1].t);
  assert.throws(()=>profile([k(T0+H,1),k(T0,1),k(T0+2*H,1)],{}),/strictly increasing/);
});

test('R5 coverage is exact, missing hours are never negative and the window is a span of hours',()=>{
  const chart={prices:[[T0,10],[T0+H/2,10.5],[T0+H,11],[T0+H+60000,11.2],[T0+3*H,12],[T0+3*H,12]]};
  const cs=candlesFromChart(chart);
  assert.deepEqual(cs.map(x=>x.t),[T0,T0+H,T0+3*H]);
  const p=profile(cs,{volumeKind:'rolling-24h'});
  assert.equal(p.coverage.spanHours,4);assert.equal(p.coverage.missingHours,1);assert.equal(p.coverage.longestGapHours,1);
  const dup=hourlySeries([k(T0,1),k(T0,1),k(T0+H,1),k(T0+H,1),k(T0+2*H,1)]);
  assert.equal(profile(dup.candles,{...dup}).coverage.missingHours,0);
  const pool={data:{attributes:{ohlcv_list:[[(T0+2*H)/1000,1,1,1,3,5],[T0/1000,1,1,1,1,5],[(T0+H)/1000,1,1,1,2,5],[(T0+H)/1000,1,1,1,2,5]]}}};
  assert.deepEqual(candlesFromPool(pool).map(x=>x.c),[1,2,3]);
  const w=windowed(hourlySeries(Array.from({length:30},(_,i)=>k(T0+i*H,1+i/100)).filter((_,i)=>i%5!==3)),10);
  assert.ok(w.candles.every(x=>x.t>T0+19*H));assert.ok(w.candles.length<10,'gaps reduce coverage instead of widening the window');
});

test('R5 returns use only adjacent hours and comparisons are aligned on shared hours',()=>{
  const rs=returns([k(T0,100),k(T0+H,110),k(T0+3*H,121)]);
  assert.equal(rs.length,1);assert.equal(rs[0].r,Math.log(1.1));
  // A: hours 0..9. B: hours 0..14 with a crash at hours 12..14, outside the shared window.
  const A=Array.from({length:10},(_,i)=>k(T0+i*H,100*(1+.01*Math.sin(i))));
  const B=[...A.map(x=>({...x})),k(T0+10*H,100),k(T0+11*H,100),k(T0+12*H,50),k(T0+13*H,25),k(T0+14*H,20)];
  const m=x=>({candles:x,profile:profile(x,{volumeKind:'hourly'})});
  const c=compareProfiles(m(A),m(B));
  assert.equal(c.sharedCandles,10);assert.equal(c.alignedHours,9);
  assert.equal(c.alignedTo,iso(T0+9*H));
  for(const d of c.dimensions)if(d.scaledDelta!==null)assert.equal(d.scaledDelta,0,d.key+': identical shared hours, identical aligned metrics');
  assert.equal(c.profileDistance,0);assert.equal(c.returnCorrelation,1);
  assert.notEqual(m(B).profile.metrics.maxDrawdown,m(A).profile.metrics.maxDrawdown,'unaligned profiles differ; the comparison does not use them');
});

// ══ R6 Dislocation engine ═══════════════════════════════════════════════════
const tick=(venue,price,{ts,volume=50000,id=venue,base='FOO',target='USDT'}={})=>({market:{name:venue,identifier:id},base,target,converted_last:{usd:price},converted_volume:{usd:volume},bid_ask_spread_percentage:.1,
  ...(ts===undefined?{}:{last_fetch_at:ts})});
test('R6 missing, invalid, future and stale quote timestamps are rejected with explicit reasons',()=>{
  const now=T0;
  const v=venuesFromTickers([tick('a',1,{ts:undefined}),tick('b',1,{ts:''}),tick('c',1,{ts:'not-a-date'}),tick('d',1,{ts:iso(now+10*60000)}),tick('e',1,{ts:iso(now-7*H)}),
    tick('f',1,{ts:iso(now+2*60000)}),tick('g',1,{ts:iso(now-H)})],{now});
  const by=Object.fromEntries(v.map(x=>[x.venue,x.exclusion]));
  assert.equal(by.a,'quote timestamp missing');assert.equal(by.b,'quote timestamp missing');assert.equal(by.c,'quote timestamp invalid');
  assert.equal(by.d,'quote timestamp in the future');assert.match(by.e,/older than 6h/);
  assert.equal(by.f,null,'within the clock-skew allowance');assert.equal(by.g,null);
  assert.throws(()=>venuesFromTickers([],{now:NaN}),/invalid observation time/);
});

test('R6 the weighting cap applies to each venue identity across all of its markets',()=>{
  const now=T0,ts=iso(T0-60000);
  // Constructed tickers (unit check): venue "big" lists three pairs, each with more volume than any other venue.
  const tickers=[tick('big',110,{ts,volume:9e6,target:'USDT'}),tick('big',110,{ts,volume:9e6,target:'USDC'}),tick('big',110,{ts,volume:9e6,target:'USD'}),
    ...['v1','v2','v3','v4'].map((n,i)=>tick(n,100+i*.1,{ts,volume:1e5}))];
  const venues=venuesFromTickers(tickers,{now});
  const w=venueWeights(venues);
  assert.equal(w.feasible,true);assert.equal(w.venues,5);
  const bigShare=venues.reduce((a,v,i)=>a+(v.venueId==='big'?w.weights[i]:0),0);
  assert.ok(bigShare<=REFERENCE.capShare+1e-9,'aggregate venue weight capped at 25%: '+bigShare);
  const rep=dislocationReport(venues,[]);
  assert.ok(rep.referenceUsd<101,'the multi-market venue cannot set the reference');
  assert.ok(rep.reference.maxVenueSharePct<=25+1e-6);
  // Same name, no exchange id: still one venue.
  const named=venueWeights([{venue:'X',volume24hUsd:5},{venue:'x ',volume24hUsd:5},{venue:'Y',volume24hUsd:1},{venue:'Z',volume24hUsd:1},{venue:'W',volume24hUsd:1}]);
  assert.equal(named.venues,4);
});

test('R6 an infeasible cap fails closed: no reference, no deviations, no dislocation states',()=>{
  const now=T0,ts=iso(T0-60000);
  const venues=venuesFromTickers([tick('a',100,{ts}),tick('a',130,{ts,target:'USDC'}),tick('b',100,{ts}),tick('c',100,{ts})],{now});
  const rep=dislocationReport(venues,[{network:'eth',priceUsd:101,exclusion:null},{network:'solana',priceUsd:99,exclusion:null}],{aggregateUsd:100});
  assert.equal(rep.referenceUsd,null);assert.equal(rep.reference.status,'unavailable');
  assert.match(rep.reference.reason,/3 distinct eligible venues, at least 4 required/);
  assert.ok(rep.venues.every(v=>v.state==='unassessed'&&v.deviationBps===null));
  assert.equal(rep.summary.dislocated,0);assert.equal(rep.summary.unassessed,4);
  assert.equal(rep.summary.crossChainSpreadBps,null);assert.equal(rep.summary.dispersionP10P90Bps,null);assert.equal(rep.summary.dislocatedVolumeSharePct,null);
  assert.equal(rep.reference.agreement,'unavailable');
  assert.equal(cappedWeights([1,1,1]),null);
  assert.equal(DISLOCATION_METHOD,'market-dislocation-v3');
});

// ══ R7 Tokenized equities ═══════════════════════════════════════════════════
const eq=(id,name,price,{updated,volume=5000}={})=>({id,symbol:id,name,current_price:price,total_volume:volume,market_cap:1e6,last_updated:updated});
test('R7 freshness: missing, invalid, future and stale quotes are excluded with reasons',()=>{
  const now=T0,fresh=iso(T0-60000);
  assert.equal(quoteFreshness(fresh,now),null);
  const r=equitiesReport([eq('a','Foo xStock',100,{updated:fresh}),eq('b','Foo (Ondo Tokenized Stock)',101,{updated:fresh}),eq('c','Foo • Robinhood Token',100.5,{updated:undefined}),
    eq('d','Foo (bStocks Tokenized Stock)',100.2,{updated:'garbage'}),eq('e','Foo rStock',100.1,{updated:iso(now+H)}),eq('f','Foo (EQX Tokenized Stock)',100.3,{updated:iso(now-7*H)})],{now});
  const by=Object.fromEntries(r.items[0].issues.map(i=>[i.id,i]));
  assert.equal(by.c.exclusion,'quote timestamp missing');assert.equal(by.d.exclusion,'quote timestamp invalid');
  assert.equal(by.e.exclusion,'quote timestamp in the future');assert.match(by.f.exclusion,/older than 6h/);
  for(const id of 'cdef')assert.equal(by[id].compared,false);
  assert.equal(r.items[0].pricedWrappers,2);assert.equal(r.items[0].dispersionBps,99.502);
  assert.throws(()=>equitiesReport([],{}),/invalid observation time/);
});

test('R7 identity: issuer, share class, wrapper ratio and corporate actions are distinct; ambiguous instruments are excluded',()=>{
  const now=T0,u=iso(T0-60000);
  const r=equitiesReport([eq('a','Foo xStock',100,{updated:u}),eq('a2','Foo xStocks',100.4,{updated:u}),eq('b','Foo (Ondo Tokenized Stock)',101,{updated:u}),
    eq('c','Foo • Robinhood Token',100.5,{updated:u}),eq('g','Foo Tokenized Stock',100,{updated:u}),eq('h','Foo Class A xStock',300,{updated:u}),eq('i','Foo Class A (Ondo Tokenized Stock)',301,{updated:u})],{now});
  const common=r.items.find(i=>i.identityKey==='foo|common'),classA=r.items.find(i=>i.identityKey==='foo|class-a');
  const by=Object.fromEntries(common.issues.map(i=>[i.id,i]));
  assert.match(by.a.exclusion,/ambiguous/);assert.match(by.a2.exclusion,/ambiguous/);
  assert.match(by.g.exclusion,/issuer unidentified/);
  assert.equal(by.b.identity.wrapperIssuer,'Ondo');assert.equal(by.b.identity.shareClass,'common');assert.equal(by.b.identity.verification,'parsed-unverified');
  assert.equal(by.b.wrapperRatio.verified,false);assert.equal(by.b.wrapperRatio.assumed,1);assert.equal(by.b.corporateActions.state,'unverified');
  assert.equal(classA.pricedWrappers,2,'share classes are never mixed with common stock');
  assert.ok(r.exclusions.some(e=>/ambiguous/.test(e.reason)&&e.tokens===2));
});

test('R7 unverified unit differences are never presented as market dislocations',()=>{
  const now=T0,u=iso(T0-60000);
  const r=equitiesReport([eq('a','Foo xStock',100,{updated:u}),eq('b','Foo (Ondo Tokenized Stock)',101,{updated:u}),eq('c','Foo • Robinhood Token',100.5,{updated:u}),eq('d','Foo (EQX Tokenized Stock)',1006,{updated:u})],{now});
  const foo=r.items[0],d=foo.issues.find(i=>i.id==='d');
  assert.equal(d.compatibility,'unit-mismatch');assert.equal(d.compared,false);assert.equal(d.deviationBps,null);
  assert.match(d.exclusion,/unit ratio unverified/);assert.equal(d.wrapperRatio.verified,false);assert.equal(d.wrapperRatio.suspected,10);
  assert.match(foo.dispersionBasis,/apparent/);assert.match(foo.interpretation,/not a verified market dislocation/);
  const text=JSON.stringify(r);
  assert.ok(!/"state":"dislocated"|"dislocated"/.test(text),'no dislocation state in the equities engine');
  // History applies the same freshness and identity rules.
  const rows=[];
  for(const [t,day] of [[iso(T0),0],[iso(T0+24*H),1]])for(const [id,p,w,upd] of [['a',100,'xStocks',t],['b',101,'Ondo',t],['c',day?10.05:100.5,'Robinhood',day?iso(Date.parse(t)-8*H):t],['x',50,'other',t]])
    rows.push({id,observed_at:t,underlying:'Foo',share_class:'common',wrapper:w,price_usd:p,volume24h_usd:5000,provider_updated_at:upd});
  const h=equityHistory(rows);
  assert.equal(h.events.length,0,'a stale quote cannot create a corporate-action suspicion');
  assert.deepEqual(h.excludedObservations.map(e=>e.reason).sort(),['issuer unidentified','quote older than 6h']);
});

test('R1–R7 recompute reports superseded methods instead of a false mismatch',async()=>{
  const s=await newStore({clock:()=>T0+H});
  await s.recordAnalysis({seal:'c'.repeat(64),kind:'dislocation',method:'market-dislocation-v2',params:{coin:'foo'},generatedAt:iso(T0),receiptIds:[],resultDigest:'d'});
  const r=await recompute(s,'c'.repeat(64));
  assert.equal(r.status,'method-superseded');assert.equal(r.currentMethod,'market-dislocation-v3');
  assert.throws(()=>windowFrom({until:iso(Date.now()+3600000)}),/future/);
});

test('R9 history recompute pins the sealed retention floor; it reproduces as the clock moves and expires once its window does',async()=>{
  let now=T0+3*H;
  const s=await newStore({clock:()=>now,retention:{payloadHours:24,observationHours:48}});
  await populate(s,iso(T0+2*H));
  const clock=()=>now;
  const h=await dislocationHistoryFor(s,{coin:'foo',until:iso(T0+3*H),hours:2},{clock});
  assert.equal(h.snapshots,1);assert.equal(h.params.readFrom,iso(T0+H));assert.equal(h.params.floor,iso(T0+3*H-48*H));
  await recordHistoryAnalysis(s,h);
  now=T0+20*H;// floor moved 17h; the sealed window is still retained
  assert.equal((await recompute(s,h.seal,{clock})).status,'reproduced');
  now=T0+49*H+1;// cut-off passes readFrom
  assert.equal((await recompute(s,h.seal,{clock})).status,'expired');
  await s.recordAnalysis({seal:'e'.repeat(64),kind:'equities-history',method:'longtail-history-v2',params:{},generatedAt:iso(now),receiptIds:[],resultDigest:'d'});
  assert.equal((await recompute(s,'e'.repeat(64))).status,'method-superseded');
});
