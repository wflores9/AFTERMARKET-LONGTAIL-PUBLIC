// LT-02-R09: restore validation. A restore trusts nothing in the manifest on
// its own: the store version must be stated explicitly, be supported and
// agree with the backup body, and the whole backup is validated before the
// target is read or written. Rejections leave the target exactly as it was.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {Miniflare} from 'miniflare';
import * as store from '../src/longtail/store.mjs';
const {openStore,sqliteAdapter,d1Adapter}=store;
// Resolved at call time so the reproduction also runs against code without it.
const validateBackup=(...a)=>{if(!store.validateBackup)throw Error('validateBackup is not available');return store.validateBackup(...a);};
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
const V1_TABLES=['lt_meta','lt_receipts','lt_chain_gaps','lt_runs','lt_pools','lt_pool_obs','lt_venues','lt_venue_obs','lt_dislocation_snap','lt_equity_obs','lt_conflicts','lt_analyses','lt_budget'];

let mf=null,mfDir=null;
async function engine(name){
  if(name==='sqlite')return {source:sqliteAdapter(new DatabaseSync(':memory:')),fresh:async()=>sqliteAdapter(new DatabaseSync(':memory:'))};
  if(!mf){
    mfDir=mkdtempSync(join(tmpdir(),'lt-rv-d1-'));
    mf=new Miniflare({host:'127.0.0.1',port:0,enableDevRegistry:false,telemetry:{enabled:false},resourcePersistencePath:join(mfDir,'state'),workers:[{config:{
      name:'rv',compatibilityDate:WORKER.compatibilityDate,compatibilityFlags:WORKER.compatibilityFlags,
      manifest:{modulesRoot:mfDir,mainModule:'w.js',modules:{'w.js':{type:'esm',contents:'export default {fetch(){return new Response("")}}'}}},
      env:{A:{type:'d1',id:'rv-a'},B:{type:'d1',id:'rv-b'}}}}]});
  }
  const wipe=async d1=>{for(const t of (await d1.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all()).results)await d1.prepare('DROP TABLE '+t.name).run();return d1;};
  return {source:d1Adapter(await wipe(await mf.getD1Database('A','rv'))),fresh:async()=>d1Adapter(await wipe(await mf.getD1Database('B','rv')))};
}
test.after(async()=>{if(mf){await mf.dispose();rmSync(mfDir,{recursive:true,force:true});}});

const now=T0+48*H;
const open=(adapter,key,clock=()=>now)=>openStore(adapter,{payloadKey:key,clock,retention:RET});
const x=(a,sql,p=[])=>a.batch([{sql,params:p}]);
// Every table and row of a database, in a stable order: equal dumps mean no write.
async function dump(a){
  const out={};
  for(const {name} of await a.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name"))
    out[name]=await a.all(`SELECT * FROM ${name} ORDER BY rowid`);
  return JSON.stringify(out);
}
// A keyed store with three receipts.
async function keyedSource(a){
  const s=await open(a,KEY);await s.init();
  for(let i=1;i<=3;i++)await s.appendReceipts([entry(i,iso(now-(4-i)*H))],'r');
  return s;
}
// A v1 store, as LT-02-R02 code left it, and the backup that code wrote.
async function v1Backup(a){
  await keyedSource(a);
  for(const [sql,p] of [["DELETE FROM lt_meta WHERE key IN ('chain_checkpoint','chain_seq','chain_failure')"],["UPDATE lt_meta SET value='longtail-store-v1' WHERE key='store_version'"],
    ['DROP TABLE lt_chain_anchors'],['DROP TABLE lt_guard'],
    ['CREATE TABLE lt_chain_gaps(seq INTEGER PRIMARY KEY,prev_chain TEXT NOT NULL,chain TEXT NOT NULL,removed_at TEXT NOT NULL)'],
    ['INSERT INTO lt_chain_gaps SELECT seq,prev_chain,chain,? FROM lt_receipts WHERE seq=1',[iso(now)]],['DELETE FROM lt_receipts WHERE seq=1'],
    ['INSERT INTO lt_chain_gaps VALUES(4,?,?,?)',['a'.repeat(64),'b'.repeat(64),iso(now)]]])await x(a,sql,p??[]);
  const lines=[];const tables={};
  for(const t of V1_TABLES){const rows=await a.all(`SELECT * FROM ${t} ORDER BY rowid`);tables[t]=rows.length;for(const row of rows)lines.push(JSON.stringify({t,row:{...row}}));}
  const body=lines.join('\n')+'\n';
  return {body,manifest:{format:'aftermarket-longtail-backup-v1',storeVersion:'longtail-store-v1',createdAt:iso(now),tables,lines:lines.length,sha256:sha(body)}};
}
// Rebuild a backup from edited lines: digest, line count and table counts are
// recomputed (a consistent forgery) unless the edit names them.
function rebuild(b,{lines:editLines=l=>l,manifest:editManifest=m=>m}={}){
  const lines=editLines(b.body.slice(0,-1).split('\n'));
  const body=lines.join('\n')+'\n';
  const tables=Object.fromEntries(Object.keys(b.manifest.tables).map(t=>[t,lines.filter(l=>{try{return JSON.parse(l).t===t;}catch{return false;}}).length]));
  return {body,manifest:editManifest({...b.manifest,tables,lines:lines.length,sha256:sha(body)})};
}
const editRow=(t,f)=>ls=>ls.map(l=>{const r=JSON.parse(l);return r.t===t?JSON.stringify(f(r)):l;});
const editMeta=(key,f)=>ls=>ls.flatMap(l=>{const r=JSON.parse(l);if(r.t!=='lt_meta'||r.row.key!==key)return [l];const v=f(r.row.value);return v===undefined?[]:[JSON.stringify({t:'lt_meta',row:{key,value:v}})];});
const addLine=o=>ls=>[...ls,typeof o==='string'?o:JSON.stringify(o)];

// Restore into a fresh initialised target: rejected with no write at all.
async function assertRejected(e,b,re,label,key=KEY){
  const a=await e.fresh();const t=await open(a,key);await t.init();
  const before=await dump(a);
  await assert.rejects(t.restore(b.body,b.manifest),re,label);
  assert.equal(await dump(a),before,label+': the target was written');
}

for(const name of ['sqlite','d1']){
  test(`R09 reproduction: both manifest alterations of a checkpoint-less v2 backup are rejected before any write (${name})`,async()=>{
    const e=await engine(name);
    await keyedSource(e.source);
    await x(e.source,"DELETE FROM lt_meta WHERE key='chain_checkpoint'");
    const b=await (await open(e.source,null)).backup();// a v2 backup body without a checkpoint
    assert.equal(b.manifest.storeVersion,'longtail-store-v2');
    // Alteration 1: the store version removed. Alteration 2: stated as v1.
    // The body digest is untouched by either (it covers the body only).
    const removed={body:b.body,manifest:(({storeVersion,...m})=>m)(b.manifest)};
    const asV1={body:b.body,manifest:{...b.manifest,storeVersion:'longtail-store-v1'}};
    for(const [label,alt,re] of [['store version removed',removed,/manifest has no store version/],['stated as v1',asV1,/manifest tables do not match store version longtail-store-v1/]]){
      await assertRejected(e,alt,re,label);
      await assertRejected(e,alt,re,label+' (keyless target)',null);
      // Laundering is impossible: the target is never left verified over these receipts.
      const a=await e.fresh();const t=await open(a,KEY,()=>now);await t.init();
      await t.restore(alt.body,alt.manifest).catch(()=>{});
      const later=await open(a,KEY,()=>now+60*H);await later.applyRetention().catch(()=>{});
      assert.equal(Number((await a.all('SELECT COUNT(*) n FROM lt_receipts'))[0].n),0,label+': rows restored');
    }
    // Also with the v1 manifest made fully consistent with v1 counts: the body
    // still carries v2 markers and is refused.
    const v1Shape=rebuild(b,{manifest:m=>{const {chain,...rest}=m;const tables={...rest.tables};delete tables.lt_chain_anchors;tables.lt_chain_gaps=0;return {...rest,storeVersion:'longtail-store-v1',tables};}});
    await assertRejected(e,v1Shape,/does not match|not valid for store version/,'v1-shaped manifest over a v2 body');
    // Unaltered, the same backup is the LT-02-R08 case: a recorded failure with the key.
    const a=await e.fresh();const t=await open(a,KEY);await t.init();
    await assert.rejects(t.restore(b.body,b.manifest),/checkpoint missing from a v2 backup/);
    assert.equal((await open(a,KEY).then(s=>s.verifyChain())).ok,false);
  });

  test(`R09 legitimate v1 and v2 restores still succeed (${name})`,async()=>{
    const e=await engine(name);
    // v2 keyed backup into keyed and keyless targets.
    const s=await keyedSource(e.source);const b=await s.backup();
    {const a=await e.fresh();const t=await open(a,KEY);await t.init();const r=await t.restore(b.body,b.manifest);assert.equal(r.chain.ok,true,r.chain.reason);assert.equal(r.chain.verified,true);}
    {const a=await e.fresh();const t=await open(a,null);await t.init();const r=await t.restore(b.body,b.manifest);assert.equal(r.chain.ok,true,r.chain.reason);}
    // v2 keyless backup (released marker) into a keyed target re-checkpoints.
    const kb=await (await open(e.source,null)).backup();
    {const a=await e.fresh();const t=await open(a,KEY);await t.init();const r=await t.restore(kb.body,kb.manifest);assert.equal(r.chain.ok,true,r.chain.reason);
      await t.appendReceipts([entry(9,iso(now))],'r');assert.equal((await t.verifyChain()).ok,true);}
    // v1 backup into a keyed target: legacy checkpoint, numbering continues.
    const e1=await engine(name);const v1=await v1Backup(e1.source);
    {const a=await e.fresh();const t=await open(a,KEY);await t.init();const r=await t.restore(v1.body,v1.manifest);
      assert.equal(r.chain.ok,true,r.chain.reason);assert.equal(r.chain.verified,false);
      await t.appendReceipts([entry(9,iso(now))],'r');
      assert.equal(Number((await a.all('SELECT MIN(seq) s FROM lt_receipts WHERE id=?',[rid(9)]))[0].s),5,'numbering continues after the highest v1 link record');
      assert.equal((await t.verifyChain()).ok,true);}
    // v1 backup into a keyless target, then the key arrives: re-checkpointed
    // as legacy through maintenance, never a false failure.
    {const a=await e.fresh();const t=await open(a,null);await t.init();const r=await t.restore(v1.body,v1.manifest);assert.equal(r.chain.ok,true,r.chain.reason);
      const cp=JSON.parse((await a.all("SELECT value FROM lt_meta WHERE key='chain_checkpoint'"))[0].value);assert.equal(cp.state,'released');
      const k=await open(a,KEY);await k.applyRetention();const v=await k.verifyChain();assert.equal(v.ok,true,v.reason);assert.equal(v.verified,false);
      await k.appendReceipts([entry(9,iso(now))],'r');assert.equal((await k.verifyChain()).ok,true);}
  });

  test(`R09 missing, unsupported, inconsistent and malformed backups are rejected with zero writes (${name})`,async()=>{
    const e=await engine(name);
    const s=await keyedSource(e.source);
    await x(e.source,"INSERT INTO lt_runs(id,kind,origin,started_at,status) VALUES('run1','collect','o',?,'ok')",[iso(now-H)]);
    const v2=await s.backup();
    const v1=await v1Backup((await engine(name)).source);
    const cases=[
      ['manifest missing',{body:v2.body,manifest:undefined},/manifest is not an object/],
      ['manifest an array',{body:v2.body,manifest:[]},/manifest is not an object/],
      ['format unsupported',{body:v2.body,manifest:{...v2.manifest,format:'aftermarket-longtail-backup-v2'}},/unsupported backup format/],
      ['store version null',{body:v2.body,manifest:{...v2.manifest,storeVersion:null}},/manifest has no store version/],
      ['store version unsupported',{body:v2.body,manifest:{...v2.manifest,storeVersion:'longtail-store-v3'}},/unsupported store version/],
      ['store version a number',{body:v2.body,manifest:{...v2.manifest,storeVersion:2}},/unsupported store version/],
      ['store version inherited',{body:v2.body,manifest:Object.assign(Object.create({storeVersion:'longtail-store-v2'}),(({storeVersion,...m})=>m)(v2.manifest))},/manifest is not an object/],
      ['v2 manifest over a v1 body',{body:v1.body,manifest:{...v1.manifest,storeVersion:'longtail-store-v2',chain:{ok:true,verified:false}}},/manifest tables do not match/],
      ['v2 manifest and tables over a v1 body',rebuild(v1,{manifest:m=>{const tables={...m.tables,lt_chain_anchors:0};delete tables.lt_chain_gaps;return {...m,storeVersion:'longtail-store-v2',tables,chain:{ok:true,verified:false}};}}),/unexpected table in backup for store version longtail-store-v2/],
      ['digest mismatch',{body:v2.body.replace('coingecko-pro','coingecko-pr0'),manifest:v2.manifest},/integrity check failed/],
      ['digest missing',{body:v2.body,manifest:{...v2.manifest,sha256:undefined}},/integrity check failed/],
      ['body not text',{body:null,manifest:v2.manifest},/not text/],
      ['line count wrong',{body:v2.body,manifest:{...v2.manifest,lines:v2.manifest.lines+1}},/line count/],
      ['line count missing',{body:v2.body,manifest:{...v2.manifest,lines:undefined}},/line count/],
      ['tables missing',{body:v2.body,manifest:{...v2.manifest,tables:undefined}},/manifest tables/],
      ['table count wrong',{body:v2.body,manifest:{...v2.manifest,tables:{...v2.manifest.tables,lt_receipts:9}}},/manifest count for lt_receipts/],
      ['table count negative',{body:v2.body,manifest:{...v2.manifest,tables:{...v2.manifest.tables,lt_runs:-1}}},/manifest tables/],
      ['unterminated body',(()=>{const body=v2.body.slice(0,-1);return {body,manifest:{...v2.manifest,sha256:sha(body)}};})(),/unterminated/],
      ['empty line',rebuild(v2,{lines:ls=>[ls[0],'',...ls.slice(1)],manifest:m=>({...m,lines:m.lines})}),/malformed backup line/],
      ['line not JSON',rebuild(v2,{lines:addLine('{"t":"lt_runs",')}),/malformed backup line/],
      ['line an array',rebuild(v2,{lines:addLine([1,2])}),/malformed backup line/],
      ['line with an extra field',rebuild(v2,{lines:addLine({t:'lt_runs',row:{id:'r2'},extra:1})}),/malformed backup line/],
      ['unknown table',rebuild(v2,{lines:addLine({t:'lt_guard',row:{ok:1}})}),/unexpected table/],
      ['link records in a v2 body',rebuild(v2,{lines:addLine({t:'lt_chain_gaps',row:{seq:9,prev_chain:'a',chain:'b',removed_at:iso(now)}})}),/unexpected table in backup for store version longtail-store-v2/],
      ['anchors in a v1 body',rebuild(v1,{lines:addLine({t:'lt_chain_anchors',row:{seq:2,from_seq:1,prev_chain:'a',mac:'m',created_at:iso(now)}})}),/unexpected table in backup for store version longtail-store-v1/],
      ['checkpoint in a v1 body',rebuild(v1,{lines:addLine({t:'lt_meta',row:{key:'chain_checkpoint',value:'{"state":"released","seq":4}'}})}),/not valid for store version longtail-store-v1/],
      ['failure record in a v1 body',rebuild(v1,{lines:addLine({t:'lt_meta',row:{key:'chain_failure',value:'{"reason":"x"}'}})}),/not valid for store version longtail-store-v1/],
      ['chain summary in a v1 manifest',{body:v1.body,manifest:{...v1.manifest,chain:{ok:true,verified:false}}},/v1 manifest carries v2 chain metadata/],
      ['no chain summary in a v2 manifest',{body:v2.body,manifest:{...v2.manifest,chain:undefined}},/no chain summary/],
      ['store version row missing',rebuild(v2,{lines:editMeta('store_version',()=>undefined)}),/no store version/],
      ['store version row disagrees',rebuild(v2,{lines:editMeta('store_version',()=>'longtail-store-v1')}),/does not match the backup body/],
      ['duplicate metadata key',rebuild(v2,{lines:addLine({t:'lt_meta',row:{key:'chain_seq',value:'3'}})}),/duplicate metadata key/],
      ['unknown metadata key',rebuild(v2,{lines:addLine({t:'lt_meta',row:{key:'owner',value:'x'}})}),/not valid for store version/],
      ['metadata value not text',rebuild(v2,{lines:editRow('lt_meta',r=>r.row.key==='chain_seq'?{t:'lt_meta',row:{key:'chain_seq',value:3}}:r)}),/malformed metadata row/],
      ['checkpoint not JSON',rebuild(v2,{lines:editMeta('chain_checkpoint',()=>'{')}),/malformed chain checkpoint/],
      ['checkpoint unknown state',rebuild(v2,{lines:editMeta('chain_checkpoint',v=>JSON.stringify({...JSON.parse(v),state:'trusted'}))}),/malformed chain checkpoint/],
      ['watermark malformed',rebuild(v2,{lines:editMeta('chain_seq',()=>'3; DROP TABLE lt_receipts')}),/malformed chain sequence watermark/],
      ['verified summary without a keyed checkpoint',rebuild(v2,{lines:editMeta('chain_checkpoint',()=>undefined)}),/no keyed checkpoint/],
      ['failure summary without a failure record',{body:v2.body,manifest:{...v2.manifest,chain:{...v2.manifest.chain,failureRecorded:true}}},/does not carry/],
      ['receipt sequence not an integer',rebuild(v2,{lines:editRow('lt_receipts',r=>r.row.seq===2?{...r,row:{...r.row,seq:'2'}}:r)}),/malformed sequence number/],
      ['duplicate receipt sequence',rebuild(v2,{lines:editRow('lt_receipts',r=>r.row.seq===2?{...r,row:{...r.row,seq:1}}:r)}),/duplicate sequence number/],
      ['invalid payload state',rebuild(v2,{lines:editRow('lt_receipts',r=>r.row.seq===3?{...r,row:{...r.row,payload_state:'kept'}}:r)}),/payload state/],
      ['object value',rebuild(v2,{lines:editRow('lt_runs',r=>({...r,row:{...r.row,error:{a:1}}}))}),/malformed value/],
      ['invalid column name',rebuild(v2,{lines:editRow('lt_runs',r=>({...r,row:{...r.row,'error) VALUES(1);--':1}}))}),/unexpected column/],
      ['column unknown to the schema',rebuild(v2,{lines:editRow('lt_runs',r=>({...r,row:{...r.row,owner:'x'}}))}),/unexpected column in backup \(lt_runs\.owner\)/],
      ['required value missing',rebuild(v2,{lines:editRow('lt_runs',r=>{const {kind,...row}=r.row;return {...r,row};})}),/missing required value \(lt_runs\.kind\)/],
      ['required value null',rebuild(v2,{lines:editRow('lt_runs',r=>({...r,row:{...r.row,origin:null}}))}),/missing required value \(lt_runs\.origin\)/]
    ];
    for(const [label,b,re] of cases){
      await assertRejected(e,b,re,label);
      await assertRejected(e,b,re,label+' (keyless target)',null);
    }
    // Nothing above is accepted by the pure validator either, except the cases
    // only the target schema can detect.
    for(const [label,b] of cases)if(!/schema|required/.test(label))assert.throws(()=>validateBackup(b.body,b.manifest),/backup rejected/,label);
    // The unedited backups still validate.
    assert.equal(validateBackup(v2.body,v2.manifest).version,'longtail-store-v2');
    assert.equal(validateBackup(v1.body,v1.manifest).version,'longtail-store-v1');
  });
}

test('R09 the restore drill validates the backup before it initialises a target',()=>{
  const dir=mkdtempSync(join(tmpdir(),'lt-rv-cli-'));
  try{
    const body='{"t":"lt_meta","row":{"key":"store_version","value":"longtail-store-v2"}}\n';
    writeFileSync(join(dir,'longtail-backup.ndjson'),body);
    writeFileSync(join(dir,'manifest.json'),JSON.stringify({format:'aftermarket-longtail-backup-v1',sha256:sha(body),lines:1,tables:{}}));
    const r=spawnSync(process.execPath,['src/longtail-store-cli.mjs','restore-drill',dir],{encoding:'utf8',env:{PATH:process.env.PATH}});
    assert.equal(r.status,1);assert.match(r.stderr,/manifest has no store version/);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
