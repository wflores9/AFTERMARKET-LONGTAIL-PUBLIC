// LT-02-R10: restore boundary closure. Every backed-up table is validated
// against the source schema of the store version that wrote it (columns,
// required values, value types, primary, composite and unique keys) before a
// restore target is opened or modified. Target-schema compatibility stays a
// separate check. The malformed-input matrix is generated from the schema,
// for every table, column and key, in both store versions, so the review is
// systematic rather than limited to the reported examples.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync,writeFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {Miniflare} from 'miniflare';
import * as store from '../src/longtail/store.mjs';
import SCHEMA from '../src/longtail/schema.mjs';
import {WORKER} from '../scripts/build-longtail-worker.mjs';
const {openStore,sqliteAdapter,d1Adapter}=store;
// Resolved at call time so the reproduction also runs against earlier code.
const validateBackup=(...a)=>{if(!store.validateBackup)throw Error('validateBackup is not available');return store.validateBackup(...a);};
const SOURCE_SCHEMA=store.SOURCE_SCHEMA??{};

const KEY=Buffer.alloc(32,11).toString('base64');
const H=3600000;
const RET={payloadHours:24,observationHours:24};
const iso=ms=>new Date(ms).toISOString();
const sha=s=>createHash('sha256').update(s).digest('hex');
const rid=i=>String(i).padStart(24,'0');
const entry=(i,at)=>{const data={i},b=JSON.stringify(data);
  return {data,receipt:{id:rid(i),provider:'coingecko-pro',origin:'o',resource:'/api/v3/x'+i,requestedAt:at,receivedAt:at,status:200,bytes:b.length,sha256:sha(b)}};};
// The v1 link-record table, as the v1 schema (LT-02-R02) defined it.
const V1_GAPS_DDL='CREATE TABLE lt_chain_gaps(seq INTEGER PRIMARY KEY,prev_chain TEXT NOT NULL,chain TEXT NOT NULL,removed_at TEXT NOT NULL)';
const V1_TABLES=['lt_meta','lt_receipts','lt_chain_gaps','lt_runs','lt_pools','lt_pool_obs','lt_venues','lt_venue_obs','lt_dislocation_snap','lt_equity_obs','lt_conflicts','lt_analyses','lt_budget'];
const DATA_TABLES=V1_TABLES.slice(3);

let mf=null,mfDir=null;
async function engine(name){
  if(name==='sqlite')return {source:sqliteAdapter(new DatabaseSync(':memory:')),fresh:async()=>sqliteAdapter(new DatabaseSync(':memory:'))};
  if(!mf){
    mfDir=mkdtempSync(join(tmpdir(),'lt-rs-d1-'));
    mf=new Miniflare({host:'127.0.0.1',port:0,enableDevRegistry:false,telemetry:{enabled:false},resourcePersistencePath:join(mfDir,'state'),workers:[{config:{
      name:'rs',compatibilityDate:WORKER.compatibilityDate,compatibilityFlags:WORKER.compatibilityFlags,
      manifest:{modulesRoot:mfDir,mainModule:'w.js',modules:{'w.js':{type:'esm',contents:'export default {fetch(){return new Response("")}}'}}},
      env:{A:{type:'d1',id:'rs-a'},B:{type:'d1',id:'rs-b'}}}}]});
  }
  const wipe=async d1=>{for(const t of (await d1.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all()).results)await d1.prepare('DROP TABLE '+t.name).run();return d1;};
  return {source:d1Adapter(await wipe(await mf.getD1Database('A','rs'))),fresh:async()=>d1Adapter(await wipe(await mf.getD1Database('B','rs')))};
}
test.after(async()=>{if(mf){await mf.dispose();rmSync(mfDir,{recursive:true,force:true});}});

const x=(a,sql,p=[])=>a.batch([{sql,params:p}]);
async function dump(a){
  const out={};
  for(const {name} of await a.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name"))
    out[name]=await a.all(`SELECT * FROM ${name} ORDER BY rowid`);
  return JSON.stringify(out);
}
// A sample value of each type; text values are recent timestamps, so every
// retention filter keeps the row.
const sample=(type,now)=>type==='t'?iso(now-H):type==='i'?1:1.5;
// A keyed v2 store with a row in every table: an expired receipt leaves an
// anchor on the next one; every data table gets one row with every column set.
async function populated(a,now){
  const s=await openStore(a,{payloadKey:KEY,clock:()=>now-30*H,retention:RET});await s.init();
  await s.appendReceipts([entry(1,iso(now-30*H))],'r');
  const t=await openStore(a,{payloadKey:KEY,clock:()=>now,retention:RET});
  for(let i=2;i<=3;i++)await t.appendReceipts([entry(i,iso(now-(4-i)*H))],'r');
  await t.applyRetention();
  for(const tbl of DATA_TABLES){
    const cols=Object.entries(SOURCE_SCHEMA['longtail-store-v2'][tbl].cols);
    await x(a,`INSERT INTO ${tbl}(${cols.map(c=>c[0]).join(',')}) VALUES(${cols.map(()=>'?').join(',')})`,cols.map(([,c])=>sample(c.type,now)));
  }
  return t;
}
async function v2Backup(a,now){return (await populated(a,now)).backup();}
async function v1Backup(a,now){
  await populated(a,now);
  for(const [sql,p] of [["DELETE FROM lt_meta WHERE key IN ('chain_checkpoint','chain_seq','chain_failure')"],["UPDATE lt_meta SET value='longtail-store-v1' WHERE key='store_version'"],
    ['DROP TABLE lt_chain_anchors'],['DROP TABLE lt_guard'],[V1_GAPS_DDL],
    ['INSERT INTO lt_chain_gaps VALUES(1,?,?,?)',['0'.repeat(64),'a'.repeat(64),iso(now)]]])await x(a,sql,p??[]);
  const lines=[];const tables={};
  for(const t of V1_TABLES){const rows=await a.all(`SELECT * FROM ${t} ORDER BY rowid`);tables[t]=rows.length;for(const row of rows)lines.push(JSON.stringify({t,row:{...row}}));}
  const body=lines.join('\n')+'\n';
  return {body,manifest:{format:'aftermarket-longtail-backup-v1',storeVersion:'longtail-store-v1',createdAt:iso(now),tables,lines:lines.length,sha256:sha(body)}};
}
function rebuild(b,editLines){
  const lines=editLines(b.body.slice(0,-1).split('\n'));
  const body=lines.join('\n')+'\n';
  const tables=Object.fromEntries(Object.keys(b.manifest.tables).map(t=>[t,lines.filter(l=>{try{return JSON.parse(l).t===t;}catch{return false;}}).length]));
  return {body,manifest:{...b.manifest,tables,lines:lines.length,sha256:sha(body)}};
}
// The malformed-input matrix for one backup, generated from the source schema.
// Each case replaces the first row of a table, or adds a row, and recomputes
// the digest and counts (a consistent forgery). `ok` marks positive controls.
function matrix(b,version){
  const lines=b.body.slice(0,-1).split('\n');
  const first=t=>lines.findIndex(l=>JSON.parse(l).t===t);
  const cases=[];
  const at=(t,f)=>rebuild(b,ls=>{const i=first(t);const r=JSON.parse(ls[i]);const out=f(r.row);return out===undefined?ls:Array.isArray(out)?[...ls.slice(0,i),...out.map(row=>JSON.stringify({t,row})),...ls.slice(i+1)]:ls.map((l,j)=>j===i?JSON.stringify({t,row:out}):l);});
  const raw=(t,f)=>rebuild(b,ls=>{const i=first(t);return ls.map((l,j)=>j===i?f(JSON.parse(l)):l);});
  for(const [t,sc] of Object.entries(SOURCE_SCHEMA[version])){
    if(first(t)<0)throw Error('no '+t+' row in the '+version+' backup');
    const key=sc.pk;
    cases.push([`${t}: unknown column`,at(t,r=>({...r,zz_unknown:'x'}))]);
    cases.push([`${t}: row is an array`,raw(t,l=>JSON.stringify({t,row:Object.values(l.row)}))]);
    cases.push([`${t}: row is empty`,raw(t,()=>JSON.stringify({t,row:{}}))]);
    cases.push([`${t}: nested value`,at(t,r=>({...r,[Object.keys(sc.cols).at(-1)]:{v:1}}))]);
    for(const [col,{type,flag}] of Object.entries(sc.cols)){
      const required=flag==='*'||flag==='!';
      cases.push([`${t}.${col}: absent`,at(t,r=>{const {[col]:_,...rest}=r;return rest;}),!required]);
      cases.push([`${t}.${col}: null`,at(t,r=>({...r,[col]:null})),!required&&flag!=='~']);
      cases.push([`${t}.${col}: boolean`,at(t,r=>({...r,[col]:true}))]);
      if(type==='t')cases.push([`${t}.${col}: number in a text column`,at(t,r=>({...r,[col]:7}))]);
      if(type!=='t')cases.push([`${t}.${col}: text in a numeric column`,at(t,r=>({...r,[col]:'7'}))]);
      if(type==='i')cases.push([`${t}.${col}: fraction in an integer column`,at(t,r=>({...r,[col]:1.5}))]);
      if(type==='i')cases.push([`${t}.${col}: unsafe integer`,at(t,r=>({...r,[col]:2**60}))]);
    }
    // Duplicate primary key: a second row with the same key and different content.
    const other=Object.keys(sc.cols).find(c=>!key.includes(c)&&!sc.unique.some(u=>u.includes(c)));
    cases.push([`${t}: duplicate primary key (${key.join('+')})`,at(t,r=>{const d={...r};if(other)d[other]=sc.cols[other].type==='t'?'changed':(typeof r[other]==='number'?r[other]+1:2);
      for(const u of sc.unique)for(const c of u)d[c]=typeof r[c]==='number'?r[c]+100:'unique-'+r[c];return [r,d];})]);
    for(const u of sc.unique)cases.push([`${t}: duplicate unique key (${u.join('+')})`,at(t,r=>{const d={...r};for(const c of key)d[c]=sc.cols[c].type==='t'?'other-'+r[c]:r[c]+100;return [r,d];})]);
  }
  return cases;
}
// Restore into a target created once, re-checked after every rejection.
async function assertAllRejected(a,key,cases,label){
  const t=await openStore(a,{payloadKey:key,retention:RET});await t.init();
  const before=await dump(a);
  for(const [name,b] of cases){
    await assert.rejects(t.restore(b.body,b.manifest),/backup rejected/,label+' '+name);
    assert.equal(await dump(a),before,label+' '+name+': the target was written');
  }
}

test('R10 the source-schema description matches the schema exactly (v2 schema, v1 link records)',()=>{
  assert.ok(store.SOURCE_SCHEMA,'source schema exported');
  const db=new DatabaseSync(':memory:');db.exec(SCHEMA);db.exec(V1_GAPS_DDL);
  const TYPE={TEXT:'t',INTEGER:'i',REAL:'r'};
  const describe=t=>{
    const info=db.prepare(`PRAGMA table_info(${t})`).all();
    const pkCount=info.filter(c=>c.pk).length;
    const cols=Object.fromEntries(info.map(c=>[c.name,{type:TYPE[c.type],flag:c.pk?'*':c.notnull?(c.dflt_value===null?'!':'~'):''}]));
    const pk=info.filter(c=>c.pk).sort((a,b)=>a.pk-b.pk).map(c=>c.name);
    const unique=db.prepare(`PRAGMA index_list(${t})`).all().filter(i=>i.unique&&i.origin==='u').map(i=>db.prepare(`PRAGMA index_info(${i.name})`).all().map(c=>c.name));
    assert.ok(pkCount>0,t+' has a primary key');
    return {cols,pk,unique};
  };
  for(const [version,tables] of Object.entries(SOURCE_SCHEMA))
    for(const [t,sc] of Object.entries(tables))assert.deepEqual(JSON.parse(JSON.stringify(sc)),describe(t),version+' '+t);
  assert.deepEqual(Object.keys(SOURCE_SCHEMA['longtail-store-v1']).sort(),[...V1_TABLES].sort());
  for(const t of DATA_TABLES)assert.equal(SOURCE_SCHEMA['longtail-store-v1'][t],SOURCE_SCHEMA['longtail-store-v2'][t],t+' is identical in v1 and v2');
});

for(const name of ['sqlite','d1']){
  test(`R10 reproduction: duplicate receipt IDs, duplicate primary keys and type errors are rejected before any write (${name})`,async()=>{
    const now=Date.now();
    const e=await engine(name);const b=await v2Backup(e.source,now);
    const rows=t=>b.body.slice(0,-1).split('\n').map(l=>JSON.parse(l)).filter(r=>r.t===t);
    const cases=[
      // Same receipt ID at a new sequence number: earlier code recorded a
      // chain failure in the target. Same composite key: earlier code kept
      // one row silently, against the manifest count.
      ['duplicate receipt id',rebuild(b,ls=>[...ls,JSON.stringify({t:'lt_receipts',row:{...rows('lt_receipts').at(-1).row,seq:9}})]),/duplicate primary key \(lt_receipts\.id\)/],
      ['duplicate composite primary key',rebuild(b,ls=>[...ls,JSON.stringify({t:'lt_pool_obs',row:{...rows('lt_pool_obs')[0].row,digest:'other'}})]),/duplicate primary key \(lt_pool_obs\.network\+address\+observed_at\)/],
      ['text in an integer column',rebuild(b,ls=>ls.map(l=>{const r=JSON.parse(l);return r.t==='lt_receipts'?JSON.stringify({...r,row:{...r.row,status:'two hundred'}}):l;})),/value of lt_receipts\.status is not integer/]
    ];
    for(const [label,c,re] of cases){
      const a=await e.fresh();const t=await openStore(a,{payloadKey:KEY,retention:RET});await t.init();
      const before=await dump(a);
      await assert.rejects(t.restore(c.body,c.manifest),re,label);
      assert.equal(await dump(a),before,label+': the target was written');
      assert.equal((await a.all("SELECT COUNT(*) n FROM lt_meta WHERE key='chain_failure'"))[0].n,0,label+': failure recorded in the target');
    }
  });

  test(`R10 a backup with a row in every table restores completely in both store versions (${name})`,async()=>{
    const now=Date.now();
    for(const [version,make] of [['longtail-store-v2',v2Backup],['longtail-store-v1',v1Backup]]){
      const e=await engine(name);const b=await make(e.source,now);
      assert.equal(validateBackup(b.body,b.manifest).version,version);
      const a=await e.fresh();const t=await openStore(a,{payloadKey:KEY,retention:RET});await t.init();
      const r=await t.restore(b.body,b.manifest);assert.equal(r.chain.ok,true,version+': '+r.chain.reason);
      for(const tbl of DATA_TABLES)assert.equal(Number((await a.all(`SELECT COUNT(*) n FROM ${tbl}`))[0].n),1,version+' '+tbl+' restored');
    }
  });

  test(`R10 the generated malformed-input matrix: every case is rejected with zero writes (${name})`,async ctx=>{
    const now=Date.now();
    let total=0,controls=0;
    for(const [version,make] of [['longtail-store-v2',v2Backup],['longtail-store-v1',v1Backup]]){
      const e=await engine(name);const b=await make(e.source,now);
      const cases=matrix(b,version);
      const bad=cases.filter(c=>!c[2]),good=cases.filter(c=>c[2]);
      // The pure validator: every malformed case rejected, every control accepted.
      // Rejected at the offending row, not by a manifest-level check.
      for(const [label,c] of bad)assert.throws(()=>validateBackup(c.body,c.manifest),/^Error: backup rejected: .* at line \d+$|backup rejected: .* at line \d+$/,version+' '+label);
      for(const [label,c] of good)assert.doesNotThrow(()=>validateBackup(c.body,c.manifest),version+' '+label);
      // Restore: keyed and keyless targets are never written.
      await assertAllRejected(await e.fresh(),KEY,bad,version+' keyed');
      await assertAllRejected(await e.fresh(),null,bad,version+' keyless');
      total+=bad.length;controls+=good.length;
    }
    ctx.diagnostic(`${name}: ${total} malformed cases rejected with zero writes into keyed and keyless targets; ${controls} positive controls accepted`);
    assert.ok(total>=300,'matrix size '+total);assert.ok(controls>=60,'controls '+controls);
  });

  test(`R10 target-schema compatibility is a separate check, also with zero writes (${name})`,async()=>{
    const now=Date.now();
    const e=await engine(name);const b=await v2Backup(e.source,now);
    validateBackup(b.body,b.manifest);// valid against the source schema
    const variants=[
      ['target lacks a column the backup carries','CREATE TABLE lt_runs(id TEXT PRIMARY KEY,kind TEXT NOT NULL,origin TEXT NOT NULL,started_at TEXT NOT NULL,finished_at TEXT,status TEXT NOT NULL,requests INTEGER NOT NULL DEFAULT 0,rows INTEGER NOT NULL DEFAULT 0,duplicates INTEGER NOT NULL DEFAULT 0,conflicts INTEGER NOT NULL DEFAULT 0)',/unexpected column in backup \(lt_runs\.error\)/],
      ['target requires a column the backup lacks','CREATE TABLE lt_runs(id TEXT PRIMARY KEY,kind TEXT NOT NULL,origin TEXT NOT NULL,started_at TEXT NOT NULL,finished_at TEXT,status TEXT NOT NULL,requests INTEGER NOT NULL DEFAULT 0,rows INTEGER NOT NULL DEFAULT 0,duplicates INTEGER NOT NULL DEFAULT 0,conflicts INTEGER NOT NULL DEFAULT 0,error TEXT,owner TEXT NOT NULL)',/missing required value \(lt_runs\.owner\)/]
    ];
    for(const [label,ddl,re] of variants){
      const a=await e.fresh();const t=await openStore(a,{payloadKey:KEY,retention:RET});await t.init();
      await x(a,'DROP TABLE lt_runs');await x(a,ddl);
      const before=await dump(a);
      await assert.rejects(t.restore(b.body,b.manifest),re,label);
      assert.equal(await dump(a),before,label+': the target was written');
    }
  });
}

test('R10 the CLI restore drill rejects malformed backups before creating anything, and restores a valid one',()=>{
  const now=Date.now();
  const db=new DatabaseSync(':memory:');
  return (async()=>{
    const b=await v2Backup(sqliteAdapter(db),now);
    const rows=t=>b.body.slice(0,-1).split('\n').map(l=>JSON.parse(l)).filter(r=>r.t===t);
    const cli=resolve('src/longtail-store-cli.mjs');
    const run=(backup,env)=>{
      const dir=mkdtempSync(join(tmpdir(),'lt-rs-cli-')),cwd=mkdtempSync(join(tmpdir(),'lt-rs-cwd-'));
      try{
        writeFileSync(join(dir,'longtail-backup.ndjson'),backup.body);writeFileSync(join(dir,'manifest.json'),JSON.stringify(backup.manifest));
        const r=spawnSync(process.execPath,[cli,'restore-drill',dir],{cwd,encoding:'utf8',env:{PATH:process.env.PATH,...env}});
        return {status:r.status,stdout:r.stdout,stderr:r.stderr,created:readdirSync(cwd,{recursive:true})};
      }finally{rmSync(dir,{recursive:true,force:true});rmSync(cwd,{recursive:true,force:true});}
    };
    for(const [label,c,re] of [
      ['duplicate receipt id',rebuild(b,ls=>[...ls,JSON.stringify({t:'lt_receipts',row:{...rows('lt_receipts').at(-1).row,seq:9}})]),/duplicate primary key \(lt_receipts\.id\)/],
      ['unknown column',rebuild(b,ls=>ls.map(l=>{const r=JSON.parse(l);return r.t==='lt_pool_obs'?JSON.stringify({...r,row:{...r.row,owner:'x'}}):l;})),/unexpected column in backup \(lt_pool_obs\.owner\)/],
      ['text in an integer column',rebuild(b,ls=>ls.map(l=>{const r=JSON.parse(l);return r.t==='lt_budget'?JSON.stringify({...r,row:{...r.row,requests:'many'}}):l;})),/value of lt_budget\.requests is not integer/],
      ['store version removed',{body:b.body,manifest:(({storeVersion,...m})=>m)(b.manifest)},/manifest has no store version/]
    ]){
      const r=run(c,{});
      assert.equal(r.status,1,label);assert.match(r.stderr,re,label);
      assert.deepEqual(r.created,[],label+': the drill created a key or database before rejecting');
    }
    // Positive control: a valid backup restores through the drill (test key).
    const ok=run(b,{LT_PAYLOAD_KEY:KEY});
    assert.equal(ok.status,0,ok.stderr);
    const out=JSON.parse(ok.stdout.trim().split('\n').pop());
    assert.equal(out.chain.ok,true);
  })();
});
