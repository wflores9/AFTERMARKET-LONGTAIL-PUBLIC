// Persistent Long Tail store. One implementation over two adapters: node:sqlite
// (local research and recovery drills) and Cloudflare D1 (staging Worker).
//
// Guarantees:
// - Provider receipts form an append-only SHA-256 hash chain (seq, prev_chain,
//   chain). Any edited, removed or reordered receipt breaks verification.
// - With a key, the chain tail is held by an authenticated checkpoint and every
//   retention gap by an authenticated anchor (HMAC keyed outside the database).
//   Without a key the tail is reported unverified. Appends never chain from a
//   link that is unverified or whose receipt has expired.
// - Provider payloads are stored only sealed: gzip then AES-256-GCM with the
//   receipt id and body hash as associated data. Without LT_PAYLOAD_KEY the
//   payload is not retained at all (payload_state = 'not-retained').
// - Observations are keyed; a replayed observation with identical content is a
//   duplicate and ignored; the same key with different content is recorded in
//   lt_conflicts and never overwrites the first observation.
// - Every write for one run goes through a small number of batched statements
//   to stay inside D1 free-tier per-invocation and daily row limits.
import {createHash,createHmac} from 'node:crypto';
import {fingerprint} from '../intelligence.mjs';
import SCHEMA from './schema.mjs';

// v2: authenticated chain checkpoint and anchors replace hash-only link records.
// A v1 store reports uninitialised until authorised maintenance upgrades it.
export const STORE_VERSION='longtail-store-v2';
export const GENESIS='0'.repeat(64);
// Retention. Without a founder-approved, provider-verified historical
// retention permission the store keeps provider-derived data only inside the
// provider cache window (CoinGecko terms 06.1.1: cached data refreshed at least
// every 24 hours). Extended history requires LT_HISTORY_RETENTION_APPROVED=yes.
// Run records hold no provider data. Expiry is enforced on every read, not
// only when maintenance deletes rows.
export const RETENTION_CACHE=Object.freeze({payloadHours:24,observationHours:24,runDays:60,mode:'provider-cache-24h',
  basis:'Extended historical retention not approved: provider-derived data expires within the 24-hour provider cache window.'});
export const RETENTION_APPROVED=Object.freeze({payloadHours:14*24,observationHours:60*24,runDays:60,mode:'approved-history',
  basis:'Founder-approved historical retention (LT_HISTORY_RETENTION_APPROVED=yes).'});
export const RETENTION=RETENTION_CACHE;
export function retentionPolicy(env={}){return env?.LT_HISTORY_RETENTION_APPROVED==='yes'?RETENTION_APPROVED:RETENTION_CACHE;}
// Accepts the hour-based policy or the legacy day-based shape.
export function normalizeRetention(r=RETENTION){
  const payloadHours=r.payloadHours??(r.payloadDays!==undefined?r.payloadDays*24:undefined);
  const observationHours=r.observationHours??(r.observationDays!==undefined?r.observationDays*24:undefined);
  const runDays=r.runDays??60;
  for(const v of [payloadHours,observationHours,runDays])if(!(Number.isFinite(v)&&v>0))throw Error('invalid retention policy');
  if(payloadHours>observationHours)throw Error('invalid retention policy: payloads cannot outlive observations');
  return Object.freeze({payloadHours,observationHours,runDays,mode:r.mode??'custom',basis:r.basis??'custom policy'});
}
const DAY=86400000,HOUR=3600000;
// A run left in 'writing' this long is treated as interrupted by recovery.
export const INTERRUPTED_AFTER_MS=15*60000;
const BATCH=80;
// Attempts after a guarded batch aborts because another writer changed the
// state it was derived from; each retry starts again from current state.
// With N concurrent writers at most N-1 retries are needed by any of them.
const RETRIES=24;
const sha256=s=>createHash('sha256').update(s).digest('hex');
const b64=u8=>Buffer.from(u8).toString('base64');

// ---------- backup validation (LT-02-R09) ----------
// A backup is checked completely before restore reads or writes the target:
// the manifest must state a supported store version explicitly, and that
// version must agree with the body (its store_version row, its tables, its
// metadata keys and the chain markers each version can carry). Nothing in
// the manifest is trusted on its own: its digest, line count, table counts
// and chain summary are all cross-checked against the body.
export const BACKUP_FORMAT='aftermarket-longtail-backup-v1';
export const STORE_VERSION_V1='longtail-store-v1';
const DATA_TABLES=['lt_runs','lt_pools','lt_pool_obs','lt_venues','lt_venue_obs','lt_dislocation_snap','lt_equity_obs','lt_conflicts','lt_analyses','lt_budget'];
const BACKUP_LAYOUT={
  // v1 (LT-02-R02 and earlier): hash-only link records, no checkpoint, no anchors.
  'longtail-store-v1':{tables:['lt_meta','lt_receipts','lt_chain_gaps',...DATA_TABLES],meta:['store_version']},
  // v2 (LT-02-R03 onwards): authenticated anchors and checkpoint; no link records.
  'longtail-store-v2':{tables:['lt_meta','lt_receipts','lt_chain_anchors',...DATA_TABLES],meta:['store_version','chain_checkpoint','chain_seq','chain_failure']}
};
const KEYED_STATES=['genesis','receipt','epoch'];
// Supported source schemas (LT-02-R10). Every backed-up table is checked
// against the schema of the store version that wrote it, before any target
// is opened or modified. Column spec: name:type[flag], type t (text),
// i (integer) or r (real, any finite number); flag * primary-key member
// (required), ! NOT NULL, ~ NOT NULL with a default (may be absent, never
// null), none nullable. The v2 schema has not changed since LT-02-R03, and
// the data tables are identical in v1 and v2; a test checks every entry
// against the schema itself.
const spec=(cols,unique=[])=>{
  const c=Object.fromEntries(cols.split(',').map(x=>{const [n,f]=x.split(':');return [n,{type:f[0],flag:f.slice(1)}];}));
  return {cols:c,pk:Object.keys(c).filter(n=>c[n].flag==='*'),unique};
};
const DATA_SCHEMA={
  lt_runs:spec('id:t*,kind:t!,origin:t!,started_at:t!,finished_at:t,status:t!,requests:i~,rows:i~,duplicates:i~,conflicts:i~,error:t'),
  lt_pools:spec('network:t*,address:t*,name:t,dex:t,base_token:t,created_at:t,first_seen_at:t!,first_seen_source:t!,last_seen_at:t!,tracked:i~'),
  lt_pool_obs:spec('network:t*,address:t*,observed_at:t*,known_at:t!,source:t!,price_usd:r,reserve_usd:r,volume24h_usd:r,fdv_usd:r,buys24h:i,sells24h:i,trades1h:i,traders24h:i,receipt_id:t!,digest:t!'),
  lt_venues:spec('venue_id:t*,name:t,centralized:i,verified_at:t,receipt_id:t'),
  lt_venue_obs:spec('coin:t*,observed_at:t*,known_at:t!,venue_id:t*,venue:t,pair:t*,type:t!,classification:t!,price_usd:r,volume24h_usd:r,spread_pct:r,quote_at:t,exclusion:t,deviation_bps:r,receipt_id:t!,digest:t!'),
  lt_dislocation_snap:spec('coin:t*,observed_at:t*,reference_usd:r,aggregate_usd:r,reference_agreement_bps:r,dispersion_bps:r,max_abs_bps:r,eligible:i,excluded:i,dislocated:i,cex_vs_dex_bps:r,seal:t!'),
  lt_equity_obs:spec('id:t*,observed_at:t*,known_at:t!,symbol:t,name:t,underlying:t,share_class:t,wrapper:t,price_usd:r,market_cap_usd:r,volume24h_usd:r,provider_updated_at:t,receipt_id:t!,digest:t!'),
  lt_conflicts:spec('tbl:t*,key:t*,first_digest:t!,second_digest:t*,detected_at:t!,receipt_id:t!'),
  lt_analyses:spec('seal:t*,kind:t!,method:t!,params:t!,generated_at:t!,receipt_ids:t!,result_digest:t!'),
  lt_budget:spec('day:t*,requests:i!')
};
const COMMON_SCHEMA={
  lt_meta:spec('key:t*,value:t!'),
  lt_receipts:spec('id:t*,seq:i!,provider:t!,origin:t!,resource:t!,requested_at:t!,received_at:t!,status:i!,bytes:i!,sha256:t!,prev_chain:t!,chain:t!,run_id:t,payload_state:t!,payload_iv:t,payload_ct:t,payload_expires_at:t',[['seq']])
};
export const SOURCE_SCHEMA=Object.freeze({
  'longtail-store-v1':{...COMMON_SCHEMA,lt_chain_gaps:spec('seq:i*,prev_chain:t!,chain:t!,removed_at:t!'),...DATA_SCHEMA},
  'longtail-store-v2':{...COMMON_SCHEMA,lt_chain_anchors:spec('seq:i*,from_seq:i,prev_chain:t!,mac:t!,created_at:t!'),...DATA_SCHEMA}
});
const typeOk={t:v=>typeof v==='string',i:v=>Number.isSafeInteger(v),r:v=>typeof v==='number'&&Number.isFinite(v)};
const TYPE_NAME={t:'text',i:'integer',r:'real'};
const isPlain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
const isScalar=v=>v===null||typeof v==='string'||(typeof v==='number'&&Number.isFinite(v));
const isCount=v=>Number.isSafeInteger(v)&&v>=0;
const isSeq=v=>Number.isSafeInteger(v)&&v>0;
const sameSet=(a,b)=>a.length===b.length&&[...a].sort().join('\n')===[...b].sort().join('\n');
const parseJson=raw=>{try{return JSON.parse(raw);}catch{return undefined;}};
export function validateBackup(body,manifest){
  const bad=m=>Object.assign(Error('backup rejected: '+m),{backupRejected:true});
  if(!isPlain(manifest))throw bad('manifest is not an object');
  if(manifest.format!==BACKUP_FORMAT)throw bad('unsupported backup format');
  if(!Object.hasOwn(manifest,'storeVersion')||manifest.storeVersion===undefined||manifest.storeVersion===null)throw bad('manifest has no store version');
  const version=manifest.storeVersion;
  if(typeof version!=='string'||!Object.hasOwn(BACKUP_LAYOUT,version))throw bad('unsupported store version');
  const layout=BACKUP_LAYOUT[version];
  if(typeof body!=='string')throw bad('backup body is not text');
  if(typeof manifest.sha256!=='string'||!/^[0-9a-f]{64}$/.test(manifest.sha256)||sha256(body)!==manifest.sha256)throw bad('backup integrity check failed');
  if(!body.endsWith('\n'))throw bad('malformed backup body (unterminated)');
  const lines=body.slice(0,-1).split('\n');
  if(!isCount(manifest.lines)||manifest.lines!==lines.length)throw bad('manifest line count does not match the backup body');
  if(!isPlain(manifest.tables)||!sameSet(Object.keys(manifest.tables),layout.tables)||!Object.values(manifest.tables).every(isCount))
    throw bad('manifest tables do not match store version '+version);
  const byTable=new Map(layout.tables.map(t=>[t,[]]));
  const meta=new Map();const seqs={lt_receipts:new Set(),lt_chain_gaps:new Set(),lt_chain_anchors:new Set()};
  const schema=SOURCE_SCHEMA[version];
  // Keys seen per table: the primary key and every unique constraint.
  const keys=new Map(layout.tables.map(t=>[t,[schema[t].pk,...schema[t].unique].map(cols=>({cols,seen:new Set()}))]));
  lines.forEach((line,i)=>{
    const at=' at line '+(i+1);
    const rec=line?parseJson(line):undefined;
    if(!isPlain(rec)||!sameSet(Object.keys(rec),['t','row']))throw bad('malformed backup line'+at);
    const {t,row}=rec;
    if(typeof t!=='string'||!byTable.has(t))throw bad('unexpected table in backup for store version '+version+at);
    if(!isPlain(row)||!Object.keys(row).length)throw bad('malformed row'+at);
    if(!Object.keys(row).every(c=>/^[a-z0-9_]+$/.test(c)))throw bad('unexpected column in backup'+at);
    if(!Object.values(row).every(isScalar))throw bad('malformed value'+at);
    if(t==='lt_meta'){
      if(!sameSet(Object.keys(row),['key','value'])||typeof row.key!=='string'||typeof row.value!=='string')throw bad('malformed metadata row'+at);
      if(!layout.meta.includes(row.key))throw bad('metadata key '+JSON.stringify(row.key)+' is not valid for store version '+version+at);
      if(meta.has(row.key))throw bad('duplicate metadata key '+row.key+at);
      meta.set(row.key,row.value);
    }else if(seqs[t]){
      if(!isSeq(row.seq))throw bad('malformed sequence number'+at);
      if(seqs[t].has(row.seq))throw bad('duplicate sequence number in '+t+at);
      seqs[t].add(row.seq);
      if(t==='lt_receipts'&&!['sealed','not-retained','expired'].includes(row.payload_state))throw bad('malformed receipt payload state'+at);
    }
    // Source schema: known columns, required values, value types, keys.
    const sc=schema[t];
    for(const k of Object.keys(row))if(!Object.hasOwn(sc.cols,k))throw bad('unexpected column in backup ('+t+'.'+k+')'+at);
    for(const [k,{type,flag}] of Object.entries(sc.cols)){
      const v=row[k];
      if(v===undefined||v===null){if(flag==='*'||flag==='!'||(flag==='~'&&v===null))throw bad('missing required value ('+t+'.'+k+')'+at);continue;}
      if(!typeOk[type](v))throw bad('value of '+t+'.'+k+' is not '+TYPE_NAME[type]+at);
    }
    for(const u of keys.get(t)){
      const id=JSON.stringify(u.cols.map(k=>row[k]));
      if(u.seen.has(id))throw bad('duplicate '+(u.cols===sc.pk?'primary key':'unique key')+' ('+t+'.'+u.cols.join('+')+')'+at);
      u.seen.add(id);
    }
    byTable.get(t).push(row);
  });
  for(const t of layout.tables)if(manifest.tables[t]!==byTable.get(t).length)throw bad('manifest count for '+t+' does not match the backup body');
  if(!meta.has('store_version'))throw bad('backup body has no store version');
  if(meta.get('store_version')!==version)throw bad('store version in manifest does not match the backup body');
  let cp=null;
  if(meta.has('chain_checkpoint')){
    cp=parseJson(meta.get('chain_checkpoint'));
    if(!isPlain(cp)||![...KEYED_STATES,'released'].includes(cp.state))throw bad('malformed chain checkpoint');
  }
  if(meta.has('chain_seq')&&!/^(0|[1-9][0-9]{0,15})$/.test(meta.get('chain_seq')))throw bad('malformed chain sequence watermark');
  if(meta.has('chain_failure')&&!isPlain(parseJson(meta.get('chain_failure'))))throw bad('malformed chain failure record');
  if(version===STORE_VERSION_V1){
    if(Object.hasOwn(manifest,'chain'))throw bad('a v1 manifest carries v2 chain metadata');
  }else{
    const ch=manifest.chain;
    if(!isPlain(ch)||typeof ch.ok!=='boolean'||typeof ch.verified!=='boolean')throw bad('v2 manifest has no chain summary');
    if(ch.verified&&!(cp&&KEYED_STATES.includes(cp.state)))throw bad('manifest states a verified chain but the backup body has no keyed checkpoint');
    if(ch.failureRecorded===true&&!meta.has('chain_failure'))throw bad('manifest records a chain failure that the backup body does not carry');
  }
  const legacyTop=Math.max(0,...seqs.lt_chain_gaps);
  return {version,byTable,meta,legacyTop};
}
const unb64=s=>new Uint8Array(Buffer.from(s,'base64'));

export const chainLink=(prev,r)=>sha256(prev+'\n'+r.id+'\n'+r.sha256+'\n'+r.receivedAt+'\n'+r.resource);
export const rowDigest=row=>fingerprint(row);

// ---------- adapters ----------
// Both adapters expose all(sql,params) -> rows, batch([{sql,params}]) -> [{changes}],
// read([{sql,params}]) -> [rows] from one snapshot, exec(sql) for schema
// statements. batch is atomic.
export function sqliteAdapter(db){
  const prepared=new Map();
  const stmt=sql=>{let s=prepared.get(sql);if(!s){s=db.prepare(sql);prepared.set(sql,s);}return s;};
  return {
    kind:'sqlite',
    async all(sql,params=[]){return stmt(sql).all(...params).map(r=>({...r}));},
    async batch(list){
      if(!list.length)return [];
      db.exec('BEGIN IMMEDIATE');
      try{const out=list.map(({sql,params=[]})=>({changes:Number(stmt(sql).run(...params).changes)}));db.exec('COMMIT');return out;}
      catch(e){db.exec('ROLLBACK');throw e;}
    },
    // Several reads from one consistent snapshot (synchronous: no other
    // statement of this connection can interleave).
    async read(list){
      db.exec('BEGIN');
      try{const out=list.map(({sql,params=[]})=>stmt(sql).all(...params).map(r=>({...r})));db.exec('COMMIT');return out;}
      catch(e){db.exec('ROLLBACK');throw e;}
    },
    async exec(sql){db.exec(sql);}
  };
}
export function d1Adapter(d1){
  return {
    kind:'d1',
    async all(sql,params=[]){const r=await d1.prepare(sql).bind(...params).all();return r.results??[];},
    async batch(list){
      if(!list.length)return [];
      const r=await d1.batch(list.map(({sql,params=[]})=>d1.prepare(sql).bind(...params)));
      return r.map(x=>({changes:Number(x.meta?.changes??0)}));
    },
    // A D1 batch is one transaction: its reads share one snapshot.
    async read(list){
      const r=await d1.batch(list.map(({sql,params=[]})=>d1.prepare(sql).bind(...params)));
      return r.map(x=>x.results??[]);
    },
    // D1 exec splits on newlines; run statements one by one through batch.
    async exec(sql){
      const parts=sql.split(';').map(s=>s.replace(/--[^\n]*/g,'').trim()).filter(Boolean);
      await d1.batch(parts.map(s=>d1.prepare(s)));
    }
  };
}

// ---------- payload sealing ----------
async function importKey(raw){
  if(!raw)return null;
  const bytes=unb64(String(raw).trim());
  if(bytes.length!==32)throw Error('LT_PAYLOAD_KEY must be 32 bytes, base64 encoded');
  return crypto.subtle.importKey('raw',bytes,'AES-GCM',false,['encrypt','decrypt']);
}
async function pipe(bytes,stream){return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());}
const aad=r=>new TextEncoder().encode(r.id+':'+r.sha256);
export async function sealPayload(key,receipt,body){
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const packed=await pipe(new TextEncoder().encode(body),new CompressionStream('gzip'));
  const ct=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(receipt)},key,packed));
  return {iv:b64(iv),ct:b64(ct)};
}
export async function openPayload(key,receipt,iv,ct){
  const packed=new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:unb64(iv),additionalData:aad(receipt)},key,unb64(ct)));
  return new TextDecoder().decode(await pipe(packed,new DecompressionStream('gzip')));
}

// ---------- observation tables ----------
// Column lists and keys for every observation table the collector writes.
export const TABLES={
  lt_pool_obs:{key:['network','address','observed_at'],content:['price_usd','reserve_usd','volume24h_usd','fdv_usd','buys24h','sells24h','trades1h','traders24h'],cols:['network','address','observed_at','known_at','source','price_usd','reserve_usd','volume24h_usd','fdv_usd','buys24h','sells24h','trades1h','traders24h','receipt_id']},
  lt_venue_obs:{key:['coin','observed_at','venue_id','pair'],content:['price_usd','volume24h_usd','spread_pct','quote_at'],cols:['coin','observed_at','known_at','venue_id','venue','pair','type','classification','price_usd','volume24h_usd','spread_pct','quote_at','exclusion','deviation_bps','receipt_id']},
  lt_equity_obs:{key:['id','observed_at'],content:['symbol','name','price_usd','market_cap_usd','volume24h_usd','provider_updated_at'],cols:['id','observed_at','known_at','symbol','name','underlying','share_class','wrapper','price_usd','market_cap_usd','volume24h_usd','provider_updated_at','receipt_id']}
};
// The digest covers the key and provider-observed content only. Derived fields
// (classification, exclusion, deviation, parsed identity) and the delivering
// receipt are excluded, so a replay is a duplicate and only a genuinely
// different observation under the same key is a conflict.
const contentOf=(t,row)=>Object.fromEntries([...TABLES[t].key,...TABLES[t].content].map(c=>[c,row[c]??null]));

function obsStatements(t,row,now){
  const {key,cols}=TABLES[t];
  const digest=rowDigest(contentOf(t,row));
  const where=key.map(k=>k+'=?').join(' AND ');
  const keyVals=key.map(k=>row[k]);
  return [
    {sql:`INSERT OR IGNORE INTO lt_conflicts(tbl,key,first_digest,second_digest,detected_at,receipt_id) SELECT ?,?,digest,?,?,? FROM ${t} WHERE ${where} AND digest<>?`,
      params:[t,keyVals.join('|'),digest,now,row.receipt_id,...keyVals,digest],conflict:true},
    {sql:`INSERT OR IGNORE INTO ${t}(${cols.join(',')},digest) VALUES(${cols.map(()=>'?').join(',')},?)`,params:[...cols.map(c=>row[c]??null),digest],insert:true}
  ];
}

export async function openStore(adapter,{payloadKey=null,clock=Date.now,retention:policy=RETENTION}={}){
  const key=await importKey(payloadKey);
  const retention=normalizeRetention(policy);
  const iso=()=>new Date(clock()).toISOString();
  const all=(s,p)=>adapter.all(s,p);

  async function batched(list){
    const out=[];
    for(let i=0;i<list.length;i+=BATCH)out.push(...await adapter.batch(list.slice(i,i+BATCH)));
    return out;
  }

  // ---------- chain authentication ----------
  // The checkpoint and anchors are authenticated with a key derived from the
  // payload key, which never enters the database. Without it the tail of the
  // chain cannot be authenticated and is reported as unverified.
  const macKey=payloadKey?createHmac('sha256',Buffer.from(unb64(String(payloadKey).trim()))).update('lt-chain-authentication-v1').digest():null;
  const mac=m=>createHmac('sha256',macKey).update(m).digest('hex');
  const num=v=>v===null||v===undefined?null:Number(v);
  const fromText=f=>f===null||f===undefined?'-':String(f);
  const epochOf=seq=>mac('epoch|v1|'+seq);
  const cpMac=c=>mac(['checkpoint','v1',c.seq,c.state,fromText(c.from),c.base,c.chain].join('|'));
  const anchorMac=a=>mac(['anchor','v1',a.seq,fromText(a.from),a.prev_chain].join('|'));
  const sealCp=c=>{const v={seq:c.seq,state:c.state,from:c.from??null,base:c.base,chain:c.chain};return JSON.stringify({...v,mac:cpMac(v)});};
  const anchorRow=(a,at)=>({seq:a.seq,from_seq:a.from??null,prev_chain:a.prev_chain,mac:anchorMac(a),created_at:at});
  const insertAnchor=a=>{const r=anchorRow(a,iso());return {sql:'INSERT OR REPLACE INTO lt_chain_anchors(seq,from_seq,prev_chain,mac,created_at) VALUES(?,?,?,?,?)',params:[r.seq,r.from_seq,r.prev_chain,r.mac,r.created_at]};};
  // Keyless stores start a new public epoch after an expired head: the value
  // derives from the sequence number only, never from expired provider data.
  const publicEpoch=seq=>sha256('lt-epoch|v1|'+seq);
  const CP_SQL="INSERT OR REPLACE INTO lt_meta(key,value) VALUES('chain_checkpoint',?)";
  // Batch guards (LT-02-R06, LT-02-R07). A guard row satisfies CHECK(ok=1)
  // only if its condition holds when the batch executes, so a false condition
  // aborts the whole batch atomically and nothing in it is written.
  // Every value from which a writer derives receipt sequence numbers or a
  // checkpoint transition is mutable by other writers:
  //   lt_meta.chain_checkpoint   checkpoint, or released marker (seq, prior)
  //   lt_meta.chain_seq          sequence watermark, raised by every append
  //                              and by init, never lowered
  //   lt_meta.chain_failure      recorded integrity failure
  //   lt_receipts                newest receipt (seq, link) and the retained
  //                              set, which retention shrinks
  //   lt_chain_anchors           changed only together with the checkpoint or
  //                              with receipt deletion
  // stateGuard(st) requires all of them to be as read: the checkpoint and the
  // watermark unchanged, the receipt count unchanged (no append or retention
  // in between) and, unless allowFailure, no recorded failure. Every append
  // and every checkpoint or anchor transition carries it; retention's release
  // step uses allowFailure so expired data is still removed after a failure.
  // seqGuard(first) additionally requires the first new sequence number to
  // exceed both the watermark and every retained sequence number, so a
  // number is never reused, even after the receipt that held it has expired.
  const stateGuard=(st,{allowFailure=false}={})=>({sql:"INSERT INTO lt_guard(ok) SELECT (SELECT value FROM lt_meta WHERE key='chain_checkpoint') IS ? AND (SELECT value FROM lt_meta WHERE key='chain_seq') IS ? AND (SELECT COUNT(*) FROM lt_receipts)=?"+(allowFailure?'':" AND NOT EXISTS(SELECT 1 FROM lt_meta WHERE key='chain_failure')"),
    params:[st.cpRaw??null,st.seqRaw??null,Number(st.count)]});
  const seqGuard=first=>({sql:"INSERT INTO lt_guard(ok) SELECT ?>COALESCE((SELECT CAST(value AS INTEGER) FROM lt_meta WHERE key='chain_seq'),0) AND ?>COALESCE((SELECT MAX(seq) FROM lt_receipts),0)",params:[first,first]});
  const SEQ_SQL="INSERT INTO lt_meta(key,value) VALUES('chain_seq',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value";
  const GUARD_CLEAR={sql:'DELETE FROM lt_guard',params:[]};
  const relink=r=>chainLink(r.prev_chain,{id:r.id,sha256:r.sha256,receivedAt:r.received_at,resource:r.resource});

  // ---------- integrity state and its transitions (LT-02-R05) ----------
  // The chain's integrity state lives in two lt_meta records:
  //   chain_failure     a recorded integrity failure. Sticky: no operation of
  //                     this store removes or replaces it (append, maintenance,
  //                     init, migration, backup, restore, key change).
  //   chain_checkpoint  none | keyed (genesis, receipt or epoch; authenticated)
  //                     | released {seq, prior?} (the chain was written
  //                     without its key).
  // Transitions, all made through the functions below:
  //   none     -> keyed     bootstrap, only at the first initialisation of a
  //                         fresh or v1 store (no v2 schema before it)
  //   none     -> released  keyless, the same first initialisation only
  //   none     -> none      every other operation (LT-02-R08). A v2 store
  //                         without a checkpoint has lost it: with the key that
  //                         is a verification failure, recorded by the first
  //                         write or maintenance operation; without the key it
  //                         is reported unverified and nothing is created
  //   keyed    -> keyed     keyed append or maintenance, from a verified chain
  //   keyed    -> released  keyless append, maintenance, backup or restore;
  //                         the keyed checkpoint is kept as `prior`
  //   released -> released  keyless; `prior` is carried while it holds no hash
  //                         of an expired receipt, and dropped when it would
  //   released -> keyed     keyed maintenance, init or restore, only after
  //                         `prior` verifies against the retained receipts
  //   any      -> failed    any keyed verification failure (including a
  //                         failing `prior` or an inconsistent legacy chain)
  //                         is recorded at once by the write or maintenance
  //                         operation that finds it
  //   failed   -> failed    appends are refused with or without the key; no
  //                         checkpoint is ever re-established; retention still
  //                         removes expired data. There is no automatic
  //                         recovery from a recorded failure.
  const parse=raw=>{try{return JSON.parse(raw);}catch{return null;}};
  const RELEASE_NOTE='checkpoint released: chain written without its authentication key';
  const releasedSeq=raw=>{const c=parse(raw);return c?.state==='released'?Number(c.seq)||0:null;};
  // LT-02-R04 released markers carried the failure inline; still honoured.
  const releasedFailure=raw=>{const c=parse(raw);return c?.state==='released'&&c.failure?String(c.failure):null;};
  function failureOf(st){
    const f=parse(st.failRaw);
    if(f?.reason)return String(f.reason);
    if(st.failRaw!==null&&st.failRaw!==undefined)return 'integrity failure record unreadable';
    return releasedFailure(st.cpRaw);
  }
  const failureValue=(reason,seq)=>JSON.stringify({state:'failed',reason:String(reason),seq:seq??null,recordedAt:iso()});
  // INSERT ... DO NOTHING: an existing record is never replaced.
  const failStmt=(reason,seq)=>({sql:"INSERT INTO lt_meta(key,value) VALUES('chain_failure',?) ON CONFLICT(key) DO NOTHING",params:[failureValue(reason,seq)]});
  async function recordFailure(reason,seq){await adapter.batch([failStmt(reason,seq)]);return reason;}
  // keyed|released -> released, without the key. `kept` is the set of
  // receipt sequence numbers that remain after this operation (null: none
  // removed). The prior keyed checkpoint is kept only while it holds no hash
  // of a removed receipt: a receipt-state prior's link is that receipt's own
  // link and leaves with it; epoch and genesis priors hold no provider data.
  function releaseTransition(cpRaw,top,kept){
    // A missing checkpoint stays missing (LT-02-R08): without the key a
    // removed checkpoint cannot be told from any legitimate state, so no
    // keyless write may turn it into a released one. Only the first
    // initialisation of a fresh or v1 store creates a record (initialMarker).
    if(cpRaw===null||cpRaw===undefined)return null;
    const c=parse(cpRaw);
    let prior=c?.state==='released'?c.prior??null:c,dropped=c?.state==='released'?Boolean(c.priorDropped):false;
    const failure=c?.state==='released'&&c.failure?String(c.failure):null;
    if(prior&&prior.state==='receipt'&&kept&&!kept.has(Number(prior.seq))){prior=null;dropped=true;}
    if(prior&&!['genesis','receipt','epoch'].includes(prior.state)){prior=null;dropped=true;}
    return JSON.stringify({state:'released',seq:top,note:RELEASE_NOTE,...(prior?{prior}:{}),...(dropped?{priorDropped:true}:{}),...(failure?{failure}:{})});
  }
  const initialMarker=top=>JSON.stringify({state:'released',seq:top,note:RELEASE_NOTE});
  const RELEASED_REASON='The chain checkpoint was released because the chain was written without its authentication key; the tail cannot be authenticated until maintenance with the key re-checkpoints it (receipts written meanwhile are never reported verified).';
  function readCheckpoint(raw){
    if(raw===null||raw===undefined)return {error:'chain checkpoint missing'};
    const c=parse(raw);if(!c)return {error:'chain checkpoint unreadable'};
    if(c.state==='released')return {released:{seq:Number(c.seq)||0,prior:c.prior??null}};
    const v={seq:Number(c.seq),state:c.state,from:num(c.from),base:Number(c.base),chain:c.chain};
    if(c.mac!==cpMac(v))return {error:'chain checkpoint authentication failed'};
    return {cp:v};
  }
  // With the key: the retained receipts at or before a released checkpoint's
  // prior keyed checkpoint must still agree with it. Receipts removed while
  // the key was unavailable leave unanchored gaps, which are tolerated (they
  // are indistinguishable from keyless retention); every retained link,
  // anchor and the prior's own link are checked.
  function verifyPrior({receipts,anchors},prior){
    const {cp,error}=readCheckpoint(JSON.stringify(prior));
    if(error)return 'released checkpoint: prior '+error;
    const held=new Map(receipts.map(r=>[Number(r.seq),r]));
    for(const a of anchors){
      const seq=Number(a.seq),r=held.get(seq);
      if(seq>cp.seq)return 'anchor beyond the released checkpoint at seq '+seq;
      if(!r)return 'anchor without a retained receipt at seq '+seq;
      if(a.mac!==anchorMac({seq,from:num(a.from_seq),prev_chain:a.prev_chain}))return 'anchor authentication failed at seq '+seq;
      if(a.prev_chain!==r.prev_chain)return 'previous link does not match its authenticated anchor at seq '+seq;
    }
    const A=new Set(anchors.map(a=>Number(a.seq)));
    let prev=GENESIS,expected=1;
    for(const r of receipts){
      const seq=Number(r.seq);
      if(seq>cp.seq)break;
      if(relink(r)!==r.chain)return 'link hash mismatch at seq '+seq;
      if(!A.has(seq)&&seq===expected&&r.prev_chain!==prev)return 'previous link mismatch at seq '+seq;
      prev=r.chain;expected=seq+1;
    }
    if(cp.state==='receipt'){
      const r=held.get(cp.seq);
      if(!r)return 'receipt of the released checkpoint missing at seq '+cp.seq;
      if(r.chain!==cp.chain)return 'final link does not match the released checkpoint at seq '+cp.seq;
      const n=held.get(cp.seq+1);
      if(n&&n.prev_chain!==cp.chain)return 'link after the released checkpoint does not continue it at seq '+(cp.seq+1);
    }else if(cp.state==='epoch'){
      if(receipts.some(r=>Number(r.seq)===cp.seq))return 'receipt at a released epoch checkpoint at seq '+cp.seq;
    }else if(cp.state==='genesis'){
      const n=held.get(1);if(n&&n.prev_chain!==GENESIS)return 'first link does not start at genesis';
    }
    return null;
  }
  // released|none -> keyed, with the key. Refused once a failure is recorded;
  // a failing prior or an inconsistent chain becomes the recorded failure.
  function recheckpointPlan(st){
    const f=failureOf(st);
    if(f)return {refused:f};
    const c=parse(st.cpRaw);
    if(st.cpRaw!==null&&st.cpRaw!==undefined&&c?.state!=='released')return {refused:'chain already checkpointed'};
    if(c?.prior){const bad=verifyPrior(st,c.prior);if(bad)return {failure:'chain failed verification against its released checkpoint: '+bad};}
    try{return {plan:bootstrapState(st.receipts,Math.max(st.hint??0,releasedSeq(st.cpRaw)??0))};}
    catch(e){return {failure:e.message};}
  }
  // Whether the authenticated checkpoint matches the newest retained receipt.
  function tailMismatch(cp,last,lastChain){
    if(last>cp.seq)return 'receipts beyond the checkpoint (seq '+cp.seq+')';
    if(cp.state==='genesis')return cp.seq!==0||cp.chain!==GENESIS||last?'checkpoint genesis mismatch':null;
    if(cp.state==='receipt')return last!==cp.seq||lastChain!==cp.chain?'final link does not match the authenticated checkpoint':null;
    if(cp.state==='epoch')return cp.chain!==epochOf(cp.seq)||last>=cp.seq?'checkpoint epoch mismatch':null;
    return 'unknown checkpoint state';
  }

  // The chain state is read from one consistent snapshot, so a failure is
  // never inferred from a read torn by a concurrent writer.
  const STATE_SQL=['SELECT seq,id,resource,received_at,sha256,prev_chain,chain FROM lt_receipts ORDER BY seq',
    'SELECT seq,from_seq,prev_chain,mac,created_at FROM lt_chain_anchors ORDER BY seq',
    "SELECT key,value FROM lt_meta WHERE key IN ('chain_checkpoint','chain_seq','chain_failure')"];
  async function loadState(){
    let receipts,anchors,meta;
    if(adapter.read)[receipts,anchors,meta]=await adapter.read(STATE_SQL.map(sql=>({sql,params:[]})));
    else{receipts=await all(STATE_SQL[0]);anchors=await all(STATE_SQL[1]);meta=await all(STATE_SQL[2]);}
    const m=k=>meta.find(x=>x.key===k)?.value??null;
    return {receipts,anchors,cpRaw:m('chain_checkpoint'),failRaw:m('chain_failure'),seqRaw:m('chain_seq'),hint:Number(m('chain_seq')??0),count:receipts.length};
  }

  // Walk retained receipts in sequence order. Each is re-hashed; contiguous
  // receipts must link; a jump must carry an authenticated anchor whose gap
  // starts where the walk stands. The newest link must equal the authenticated
  // checkpoint. Without a key, gaps are unattested and the tail unverified.
  function verifyState({receipts,anchors,cpRaw,failRaw=null}){
    let prev=GENESIS,expected=1,last=0,checked=0,gaps=0,unattested=0,unknown=0;
    const fail=(at,reason)=>({ok:false,verified:false,checked,brokenAt:at,reason,tail:{status:'unverified',reason}});
    const released=releasedSeq(cpRaw)!==null;
    const recorded=failureOf({cpRaw,failRaw});
    if(recorded)return {...fail(null,recorded),failureRecorded:true};
    if(macKey&&released){const prior=parse(cpRaw).prior;const bad=prior&&verifyPrior({receipts,anchors},prior);
      if(bad)return fail(null,'chain failed verification against its released checkpoint: '+bad);}
    const auth=Boolean(macKey)&&!released;
    const A=new Map(auth?anchors.map(a=>[Number(a.seq),a]):[]);
    if(auth){const held=new Set(receipts.map(r=>Number(r.seq)));for(const seq of A.keys())if(!held.has(seq))return fail(seq,'anchor without a retained receipt');}
    for(const r of receipts){
      const seq=Number(r.seq),a=A.get(seq);
      if(seq<expected)return fail(seq,'duplicate sequence number');
      if(a){
        const from=num(a.from_seq);
        if(a.mac!==anchorMac({seq,from,prev_chain:a.prev_chain}))return fail(seq,'anchor authentication failed');
        if(a.prev_chain!==r.prev_chain)return fail(seq,'previous link does not match its authenticated anchor');
        if(from===null)unknown++;
        else if(from!==expected||from>=seq)return fail(seq,'anchor gap start mismatch (expected '+expected+')');
        else gaps++;
      }else if(seq!==expected){
        if(auth)return fail(seq,'sequence gap without an authenticated anchor (expected '+expected+')');
        unattested++;
      }else if(r.prev_chain!==prev)return fail(seq,'previous link mismatch');
      if(relink(r)!==r.chain)return fail(seq,'link hash mismatch');
      checked++;prev=r.chain;expected=seq+1;last=seq;
    }
    if(!auth)return {ok:true,verified:false,checked,gapsUnattested:unattested,head:last?prev:null,
      tail:{status:'unverified',reason:macKey?RELEASED_REASON:'No chain authentication key in this environment: the newest link cannot be authenticated, so removal or replacement of the tail is undetectable.'+(released?' '+RELEASED_REASON:'')}};
    const {cp,error}=readCheckpoint(cpRaw);
    if(error)return fail(null,error);
    const bad=tailMismatch(cp,last,prev);
    if(bad)return fail(last>cp.seq?last:cp.seq,bad);
    if(cp.state==='epoch'){
      if(cp.from===null)unknown++;
      else if(cp.from!==expected)return fail(cp.seq,'checkpoint gap start mismatch (expected '+expected+')');
      else gaps++;
    }
    const early=receipts.filter(r=>Number(r.seq)<=cp.base).length;
    const verified=unknown===0&&early===0;
    return {ok:true,verified,checked,gapsAuthenticated:gaps,head:last?prev:null,tail:{status:'checkpointed',state:cp.state,seq:cp.seq},
      legacy:verified?null:{bootstrapSeq:cp.base,receiptsBeforeCheckpoint:early,unknownGaps:unknown,
        note:'Receipts at or before seq '+cp.base+' predate the authenticated checkpoint, so the tail they had then cannot be authenticated. They leave with the retention window.'}};
  }

  // Retention plan over a verified state: the anchors and checkpoint that
  // remain after the expired receipts are removed. A gap's start carries over
  // from the earliest removed receipt; a gap at the start of the retained chain
  // starts at 1. Removing the newest receipt turns the checkpoint into a keyed
  // epoch value, so no hash of an expired receipt remains.
  function planRetention({receipts,anchors,cpRaw},expired){
    const {cp}=readCheckpoint(cpRaw);
    const A=new Map(anchors.map(a=>[Number(a.seq),a]));
    const entry=r=>{const a=A.get(Number(r.seq));return a?num(a.from_seq):Number(r.seq);};
    let pending,seen=false;const next=[],deleted=[];
    for(const r of receipts){
      const seq=Number(r.seq);
      if(expired(r)){deleted.push(seq);if(pending===undefined)pending=seen?entry(r):1;continue;}
      if(pending!==undefined){next.push({seq,from:pending,prev_chain:r.prev_chain});pending=undefined;}
      else if(A.has(seq)){const a=A.get(seq);next.push({seq,from:num(a.from_seq),prev_chain:a.prev_chain,created_at:a.created_at});}
      seen=true;
    }
    let ncp=cp;
    if(pending!==undefined)ncp=cp.state==='receipt'?{seq:cp.seq,state:'epoch',from:pending,base:cp.base,chain:epochOf(cp.seq)}:{...cp,from:pending};
    return {anchors:next,cp:ncp,cpChanged:ncp!==cp,deleted};
  }

  // First checkpoint for a store without one. Legacy receipts are checked for
  // internal consistency; their gaps get anchors of unknown origin and the
  // checkpoint records the bootstrap position, so they are never reported as
  // verified. Refuses to anchor an inconsistent legacy chain.
  function bootstrapState(receipts,hint){
    let prev=null,expected=null;const anchors=[];
    for(const r of receipts){
      const seq=Number(r.seq);
      if(relink(r)!==r.chain)throw Error('legacy chain inconsistent at seq '+seq+' (link hash mismatch): checkpoint not created');
      if(seq===expected){if(r.prev_chain!==prev)throw Error('legacy chain inconsistent at seq '+seq+' (previous link mismatch): checkpoint not created');}
      else if(!(seq===1&&r.prev_chain===GENESIS))anchors.push({seq,from:null,prev_chain:r.prev_chain});
      prev=r.chain;expected=seq+1;
    }
    const last=receipts.length?Number(receipts.at(-1).seq):0,top=Math.max(hint,last);
    const cp=top===0?{seq:0,state:'genesis',from:null,base:0,chain:GENESIS}
      :last===top?{seq:top,state:'receipt',from:null,base:top,chain:prev}
      :{seq:top,state:'epoch',from:receipts.length?null:1,base:top,chain:epochOf(top)};
    return {anchors,cp};
  }
  const raiseHint=n=>adapter.batch([{sql:"INSERT INTO lt_meta(key,value) VALUES('chain_seq',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(lt_meta.value AS INTEGER)<CAST(excluded.value AS INTEGER)",params:[String(n)]}]);

  // Read-only check: never creates anything.
  let known=false;
  async function initialized(){
    if(known)return true;
    try{const [v]=await all("SELECT value FROM lt_meta WHERE key='store_version'");known=v?.value===STORE_VERSION;}catch{known=false;}
    return known;
  }
  // Schema creation. Callers must invoke it only from an authorized
  // maintenance operation (scheduled maintenance, the owner's admin init, or a
  // local operator command); request handling never initialises.
  async function init(){
    const was=await initialized();
    // A store that already has the v2 schema has had a checkpoint (or is a
    // keyless store from before LT-02-R07): it is never bootstrapped again.
    const hadV2=(await all("SELECT name FROM sqlite_master WHERE type='table' AND name='lt_chain_anchors'")).length>0;
    await adapter.exec(SCHEMA);
    // v1 upgrade: hash-only link records are not retained. Their highest
    // sequence number is kept so numbering continues, then the table is dropped.
    if((await all("SELECT name FROM sqlite_master WHERE type='table' AND name='lt_chain_gaps'")).length){
      const [g]=await all('SELECT MAX(seq) s FROM lt_chain_gaps');
      if(g?.s!==null&&g?.s!==undefined)await raiseHint(Number(g.s));
      await adapter.exec('DROP TABLE lt_chain_gaps');
    }
    const [h]=await all('SELECT MAX(seq) s FROM lt_receipts');
    if(h?.s!==null&&h?.s!==undefined)await raiseHint(Number(h.s));
    let chainBootstrap,chainFailure;
    const st=await loadState();
    // Migration: an LT-02-R04 inline failure becomes the sticky record.
    if(!parse(st.failRaw)&&releasedFailure(st.cpRaw))await recordFailure(releasedFailure(st.cpRaw),releasedSeq(st.cpRaw));
    if(!macKey&&st.cpRaw===null&&!hadV2){
      // none -> released, guarded on the state it was derived from.
      const top=Math.max(st.hint,st.receipts.length?Number(st.receipts.at(-1).seq):0);
      try{await adapter.batch([stateGuard(st,{allowFailure:true}),{sql:CP_SQL,params:[initialMarker(top)]},GUARD_CLEAR]);}
      catch(e){if(!/constraint/i.test(e.message))throw e;}// another writer created it
    }
    if(macKey){
      if(failureOf(st))chainFailure=failureOf(st);
      else if((st.cpRaw===null&&!hadV2)||releasedSeq(st.cpRaw)!==null){
        const r=recheckpointPlan(st);
        if(r.failure){
          await recordFailure(r.failure,releasedSeq(st.cpRaw));
          if(/legacy chain inconsistent/.test(r.failure)&&!was)throw Error(r.failure);
          chainFailure=r.failure;
        }else{
          const b=r.plan;
          try{
            await adapter.batch([stateGuard(st),{sql:'DELETE FROM lt_chain_anchors',params:[]},...b.anchors.map(insertAnchor),{sql:CP_SQL,params:[sealCp(b.cp)]},GUARD_CLEAR]);
            chainBootstrap={seq:b.cp.base,state:b.cp.state,legacyAnchors:b.anchors.length};
          }catch(e){
            // A concurrent writer moved the checkpoint or recorded a failure:
            // nothing was written; report the failure if there is one.
            if(!/constraint/i.test(e.message))throw e;
            chainFailure=failureOf(await loadState());
            if(!chainFailure)throw e;
          }
        }
      }else{
        const v=verifyState(st);
        if(!v.ok)chainFailure=await recordFailure('chain failed verification at initialisation: '+v.reason,v.brokenAt);
      }
    }
    await adapter.batch([{sql:'INSERT OR REPLACE INTO lt_meta(key,value) VALUES(?,?)',params:['store_version',STORE_VERSION]}]);
    known=true;
    return {initialized:!was,storeVersion:STORE_VERSION,...(chainBootstrap?{chainBootstrap}:{}),...(chainFailure?{chainFailure}:{})};
  }

  // Append receipts to the chain. Receipts already stored (same id: replay or a
  // cache hit) are counted as duplicates. With a key the append starts only
  // from the authenticated checkpoint and moves it in the same atomic batch as
  // each chunk of receipts; a tail that does not match it refuses the append.
  // Concurrent writers abort on the checkpoint guard or the UNIQUE seq and
  // retry from the new tail.
  async function appendReceipts(entries,runId){
    const fresh=[...new Map(entries.filter(e=>e?.receipt).map(e=>[e.receipt.id,e])).values()];
    if(!fresh.length)return {stored:0,duplicates:0};
    const storedIds=async list=>{
      const ids=list.map(e=>e.receipt.id),found=new Set();
      for(let i=0;i<ids.length;i+=90)for(const r of await all(`SELECT id FROM lt_receipts WHERE id IN (${ids.slice(i,i+90).map(()=>'?').join(',')})`,ids.slice(i,i+90)))found.add(r.id);
      return found;
    };
    const existing=await storedIds(fresh);
    const todo=fresh.filter(e=>!existing.has(e.receipt.id));
    let sealed=[];
    for(const {receipt,data} of todo){
      let state='not-retained',iv=null,ct=null,expires=null;
      if(key&&data!==undefined){
        const body=JSON.stringify(data);
        if(sha256(body)!==receipt.sha256)throw Error('payload does not match receipt hash');
        ({iv,ct}=await sealPayload(key,receipt,body));state='sealed';
        expires=new Date(Date.parse(receipt.receivedAt)+retention.payloadHours*HOUR).toISOString();
      }
      sealed.push({receipt,state,iv,ct,expires});
    }
    for(let attempt=0;;attempt++){
      if(attempt){const done=await storedIds(sealed);sealed=sealed.filter(x=>!done.has(x.receipt.id));}
      if(!sealed.length)break;
      // Everything the sequence numbers and the checkpoint transition are
      // derived from, read from one snapshot; the commit is guarded on it.
      const APPEND_SQL=['SELECT seq,id,resource,received_at,sha256,prev_chain,chain FROM lt_receipts ORDER BY seq DESC LIMIT 1',
        "SELECT key,value FROM lt_meta WHERE key IN ('chain_checkpoint','chain_seq','chain_failure')",'SELECT COUNT(*) n FROM lt_receipts'];
      let heads,meta,cnt;
      if(adapter.read)[heads,meta,cnt]=await adapter.read(APPEND_SQL.map(sql=>({sql,params:[]})));
      else{heads=await all(APPEND_SQL[0]);meta=await all(APPEND_SQL[1]);cnt=await all(APPEND_SQL[2]);}
      const head=heads[0];
      let cpRaw=meta.find(m=>m.key==='chain_checkpoint')?.value??null,cp=null,seq,prev,anchor=null;
      const read={cpRaw,seqRaw:meta.find(m=>m.key==='chain_seq')?.value??null,count:Number(cnt[0]?.n??0)};
      const failRaw=meta.find(m=>m.key==='chain_failure')?.value??null;
      const last=head?Number(head.seq):0;
      // A recorded failure refuses every append, with or without the key.
      const recorded=failureOf({cpRaw,failRaw});
      if(recorded)throw Error('chain tail unverified (integrity failure recorded: '+recorded+'): append refused');
      if(macKey){
        const t=readCheckpoint(cpRaw);
        const bad=t.error??(t.released?'checkpoint released while the key was unavailable; maintenance with the key re-checkpoints it':head&&relink(head)!==head.chain?'final link hash mismatch':tailMismatch(t.cp,last,head?.chain));
        if(bad){
          // Confirmed on one consistent snapshot before it is recorded.
          const v=verifyState(await loadState());
          if(!v.ok&&!v.failureRecorded)await recordFailure('chain failed verification at append: '+v.reason,v.brokenAt);
          throw Error('chain tail unverified ('+(v.ok?bad:v.reason)+'): append refused');
        }
        cp=t.cp;seq=cp.seq;prev=cp.chain;
        // After an expired head the first new receipt carries the anchor that
        // authenticates the gap left by retention.
        if(cp.state==='epoch')anchor={seq:seq+1,from:cp.from,prev_chain:cp.chain};
      }else{
        // Numbering continues past any sequence number the checkpoint or its
        // released marker records (unauthenticated here: used only to avoid reuse).
        let cpSeq=0;try{cpSeq=Number(JSON.parse(cpRaw)?.seq)||0;}catch{}
        const top=Math.max(Number(meta.find(m=>m.key==='chain_seq')?.value??0),last,cpSeq);
        seq=top;prev=head&&last===top?head.chain:top?publicEpoch(top):GENESIS;
      }
      const rows=sealed.map(({receipt:r,state,iv,ct,expires})=>{
        seq++;const chain=chainLink(prev,r);const p=prev;prev=chain;
        return {seq,chain,stmt:{sql:'INSERT INTO lt_receipts(id,seq,provider,origin,resource,requested_at,received_at,status,bytes,sha256,prev_chain,chain,run_id,payload_state,payload_iv,payload_ct,payload_expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          params:[r.id,seq,r.provider,r.origin,r.resource,r.requestedAt,r.receivedAt,r.status,r.bytes,r.sha256,p,chain,runId??null,state,iv,ct,expires]}};
      });
      try{
        for(let i=0;i<rows.length;i+=BATCH){
          const part=rows.slice(i,i+BATCH),end=part.at(-1),list=[];
          // Every append, keyed or keyless, commits only if the state it was
          // derived from is unchanged and its numbers are new.
          list.push(stateGuard(read),seqGuard(part[0].seq));
          if(i===0&&anchor)list.push(insertAnchor(anchor));
          list.push(...part.map(x=>x.stmt));
          // The watermark is raised by every append, keyed or keyless.
          list.push({sql:SEQ_SQL,params:[String(end.seq)]});
          if(macKey){const next=sealCp({seq:end.seq,state:'receipt',from:null,base:cp.base,chain:end.chain});list.push({sql:CP_SQL,params:[next]});cpRaw=next;}
          else if(cpRaw!==null){const next=releaseTransition(cpRaw,end.seq,null);list.push({sql:CP_SQL,params:[next]});cpRaw=next;}
          list.push(GUARD_CLEAR);
          await adapter.batch(list);
          // The next batch of this append expects the state this one wrote.
          Object.assign(read,{cpRaw,seqRaw:String(end.seq),count:read.count+part.length});
        }
        break;
      }catch(e){if(attempt>=RETRIES||!/UNIQUE|constraint/i.test(e.message))throw e;}
    }
    return {stored:todo.length,duplicates:fresh.length-todo.length};
  }

  // Persist one collection run atomically per batch: run record, receipts,
  // pool registry, observations, snapshots and analyses.
  async function persistRun({run,entries=[],pools=[],obs={},venues=[],snapshots=[],analyses=[]}){
    const now=iso();
    // The run is marked 'writing' before any data so an interruption between
    // batches is detectable; recover() marks such runs interrupted.
    await adapter.batch([{sql:'INSERT OR REPLACE INTO lt_runs(id,kind,origin,started_at,finished_at,status,requests,rows,duplicates,conflicts,error) VALUES(?,?,?,?,NULL,?,0,0,0,0,NULL)',
      params:[run.id,run.kind,run.origin,run.startedAt,'writing']}]);
    const rec=await appendReceipts(entries,run.id);
    const stmts=[];
    for(const p of pools){
      stmts.push({sql:`INSERT INTO lt_pools(network,address,name,dex,base_token,created_at,first_seen_at,first_seen_source,last_seen_at,tracked) VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(network,address) DO UPDATE SET last_seen_at=MAX(last_seen_at,excluded.last_seen_at),name=COALESCE(lt_pools.name,excluded.name),dex=COALESCE(lt_pools.dex,excluded.dex),created_at=COALESCE(lt_pools.created_at,excluded.created_at)`,
        params:[p.network,p.address,p.name??null,p.dex??null,p.base_token??null,p.created_at??null,p.seen_at,p.source,p.seen_at,p.tracked?1:0]});
    }
    for(const v of venues){
      stmts.push({sql:'INSERT INTO lt_venues(venue_id,name,centralized,verified_at,receipt_id) VALUES(?,?,?,?,?) ON CONFLICT(venue_id) DO UPDATE SET name=excluded.name,centralized=excluded.centralized,verified_at=excluded.verified_at,receipt_id=excluded.receipt_id',
        params:[v.venue_id,v.name??null,v.centralized===null||v.centralized===undefined?null:v.centralized?1:0,v.verified_at,v.receipt_id??null]});
    }
    const obsStmts=[];
    for(const [t,rows] of Object.entries(obs)){if(!TABLES[t])throw Error('unknown table '+t);for(const row of rows)obsStmts.push(...obsStatements(t,row,now));}
    for(const s of snapshots){
      obsStmts.push({sql:'INSERT OR IGNORE INTO lt_dislocation_snap(coin,observed_at,reference_usd,aggregate_usd,reference_agreement_bps,dispersion_bps,max_abs_bps,eligible,excluded,dislocated,cex_vs_dex_bps,seal) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        params:[s.coin,s.observed_at,s.reference_usd,s.aggregate_usd,s.reference_agreement_bps,s.dispersion_bps,s.max_abs_bps,s.eligible,s.excluded,s.dislocated,s.cex_vs_dex_bps,s.seal].map(v=>v??null)});
    }
    for(const a of analyses)obsStmts.push(analysisStatement(a));
    const results=await batched([...stmts,...obsStmts]);
    const tail=results.slice(stmts.length);
    let inserted=0,duplicates=0,conflicts=0;
    obsStmts.forEach((s,i)=>{const c=tail[i]?.changes??0;if(s.conflict)conflicts+=c;else if(s.insert){if(c)inserted++;else duplicates++;}});
    duplicates-=conflicts;
    const summary={receipts:rec.stored,replayedReceipts:rec.duplicates,inserted,duplicates,conflicts};
    await adapter.batch([{sql:'INSERT OR REPLACE INTO lt_runs(id,kind,origin,started_at,finished_at,status,requests,rows,duplicates,conflicts,error) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      params:[run.id,run.kind,run.origin,run.startedAt,now,run.error?'partial':'ok',entries.length,inserted,duplicates+rec.duplicates,conflicts,run.error??null]}]);
    return summary;
  }

  const analysisStatement=a=>({sql:'INSERT OR IGNORE INTO lt_analyses(seal,kind,method,params,generated_at,receipt_ids,result_digest) VALUES(?,?,?,?,?,?,?)',
    params:[a.seal,a.kind,a.method,JSON.stringify(a.params??{}),a.generatedAt,JSON.stringify(a.receiptIds??[]),a.resultDigest]});
  async function recordAnalysis(a){await adapter.batch([analysisStatement(a)]);}

  async function recordRunFailure(run,error){
    await adapter.batch([{sql:'INSERT OR REPLACE INTO lt_runs(id,kind,origin,started_at,finished_at,status,requests,rows,duplicates,conflicts,error) VALUES(?,?,?,?,?,?,0,0,0,0,?)',
      params:[run.id,run.kind,run.origin,run.startedAt,iso(),'failed',String(error).slice(0,200)]}]);
  }

  const receiptFrom=r=>({id:r.id,seq:Number(r.seq),provider:r.provider,origin:r.origin,resource:r.resource,requestedAt:r.requested_at,receivedAt:r.received_at,
    status:Number(r.status),bytes:Number(r.bytes),sha256:r.sha256,prevChain:r.prev_chain,chain:r.chain,runId:r.run_id,payloadState:r.payload_state,payloadExpiresAt:r.payload_expires_at});

  // Retention cut-offs at the current clock. Rows at or before a cut-off are
  // expired whether or not maintenance has deleted them yet.
  function cutoffs(){
    const now=clock();
    return {now:new Date(now).toISOString(),payload:new Date(now-retention.payloadHours*HOUR).toISOString(),
      observation:new Date(now-retention.observationHours*HOUR).toISOString(),run:new Date(now-retention.runDays*DAY).toISOString(),
      budgetDay:new Date(now-2*DAY).toISOString().slice(0,10)};
  }
  const payloadExpired=(row,c)=>row.payload_state==='sealed'&&((row.payload_expires_at&&row.payload_expires_at<=c.now)||row.received_at<=c.payload);
  const effective=(row,c)=>payloadExpired(row,c)?{...row,payload_state:'expired',payload_iv:null,payload_ct:null}:row;

  async function receipts({limit=100,beforeSeq=null}={}){
    const c=cutoffs();
    const rows=beforeSeq?await all('SELECT * FROM lt_receipts WHERE seq<? AND received_at>? ORDER BY seq DESC LIMIT ?',[beforeSeq,c.observation,Math.min(limit,500)])
      :await all('SELECT * FROM lt_receipts WHERE received_at>? ORDER BY seq DESC LIMIT ?',[c.observation,Math.min(limit,500)]);
    return rows.map(r=>receiptFrom(effective(r,c)));
  }

  // Load a receipt and, when retained, decrypt and verify its payload.
  async function receipt(id){
    const c=cutoffs();
    const [stored]=await all('SELECT * FROM lt_receipts WHERE id=?',[id]);
    // A receipt past the observation window is expired even before deletion.
    if(!stored||stored.received_at<=c.observation)return null;
    const row=effective(stored,c);
    const r=receiptFrom(row);
    if(row.payload_state!=='sealed')return {receipt:r,verified:null,payload:null,reason:row.payload_state==='expired'?'payload expired under retention policy':'payload not retained (no payload key configured)'};
    if(!key)return {receipt:r,verified:null,payload:null,reason:'payload key unavailable in this environment'};
    try{
      const body=await openPayload(key,r,row.payload_iv,row.payload_ct);
      return {receipt:r,verified:sha256(body)===r.sha256,payload:JSON.parse(body),body};
    }catch{return {receipt:r,verified:false,payload:null,reason:'payload failed authenticated decryption'};}
  }

  // Verify the retained chain against its authenticated anchors and checkpoint.
  // ok: no inconsistency was found. verified: ok, and the tail and every gap
  // are authenticated (never true without a key). Reports the first break.
  async function verifyChain(){return verifyState(await loadState());}

  // Retention: payloads expire first (ciphertext deleted, receipt kept), then
  // every provider-derived row beyond the observation window: observations,
  // snapshots, the pool registry, venue classifications, conflicts, analyses
  // and receipts. Exactly the expired receipts are removed, whatever their
  // position in the chain, with their anchors. No hash-only record of an
  // expired receipt is kept: with a key, the gap is covered by an authenticated
  // anchor on the next retained receipt (or by the checkpoint when the newest
  // receipt expires), written in the same atomic batch. Deletion never waits on
  // integrity: if the chain fails verification the expired rows are still
  // removed, no anchor is written and verification keeps failing.
  const RETENTION_SQL=[
    ['payloadsExpired',"UPDATE lt_receipts SET payload_state='expired',payload_iv=NULL,payload_ct=NULL WHERE payload_state='sealed' AND (payload_expires_at<=? OR received_at<=?)",c=>[c.now,c.payload]],
    ['poolObs','DELETE FROM lt_pool_obs WHERE observed_at<=?',c=>[c.observation]],
    ['venueObs','DELETE FROM lt_venue_obs WHERE observed_at<=?',c=>[c.observation]],
    ['equityObs','DELETE FROM lt_equity_obs WHERE observed_at<=?',c=>[c.observation]],
    ['snapshots','DELETE FROM lt_dislocation_snap WHERE observed_at<=?',c=>[c.observation]],
    ['pools','DELETE FROM lt_pools WHERE last_seen_at<=?',c=>[c.observation]],
    ['venues','DELETE FROM lt_venues WHERE verified_at IS NULL OR verified_at<=?',c=>[c.observation]],
    ['conflicts','DELETE FROM lt_conflicts WHERE detected_at<=?',c=>[c.observation]],
    ['analyses','DELETE FROM lt_analyses WHERE generated_at<=?',c=>[c.observation]],
    ['runs','DELETE FROM lt_runs WHERE started_at<=?',c=>[c.run]],
    ['budget','DELETE FROM lt_budget WHERE day<?',c=>[c.budgetDay]]
  ];
  async function applyRetention(){
    let recheckpointed=false;
    for(let attempt=0;;attempt++){
      const c=cutoffs();
      const st=await loadState();
      const top=st.receipts.length?Number(st.receipts.at(-1).seq):0;
      const chain={authenticated:Boolean(macKey)},chainStmts=[];
      let failure=failureOf(st);
      // With the key, a released checkpoint is re-established first, through
      // the one transition that may do so (legacy semantics: receipts written
      // without the key are never verified). A failing prior is recorded.
      if(macKey&&!failure&&releasedSeq(st.cpRaw)!==null){
        const r=recheckpointPlan(st);
        if(r.failure){await recordFailure(r.failure,releasedSeq(st.cpRaw));continue;}
        const b=r.plan;
        try{await adapter.batch([stateGuard(st),{sql:'DELETE FROM lt_chain_anchors',params:[]},...b.anchors.map(insertAnchor),{sql:CP_SQL,params:[sealCp(b.cp)]},GUARD_CLEAR]);}
        catch(e){if(attempt<RETRIES&&/constraint/i.test(e.message))continue;throw e;}
        recheckpointed=true;continue;
      }
      if(recheckpointed)chain.recheckpointed=true;
      const expired=r=>r.received_at<=c.observation;
      const kept=new Set(st.receipts.filter(r=>!expired(r)).map(r=>Number(r.seq)));
      const expiring=st.receipts.length-kept.size;
      if(macKey&&!failure&&releasedSeq(st.cpRaw)===null){
        const v=verifyState(st);
        if(v.ok){
          const plan=planRetention(st,expired);
          const old=new Map(st.anchors.map(a=>[Number(a.seq),a]));
          const changed=plan.anchors.filter(a=>{const o=old.get(a.seq);return !o||num(o.from_seq)!==a.from||o.prev_chain!==a.prev_chain;});
          chainStmts.push(stateGuard(st),...changed.map(insertAnchor));
          if(plan.cpChanged)chainStmts.push({sql:CP_SQL,params:[sealCp(plan.cp)]});
          Object.assign(chain,{anchored:true,anchorsWritten:changed.length,checkpoint:plan.cp.state});
        }else{
          failure='chain failed verification before maintenance: '+v.reason;
          chainStmts.push(failStmt(failure,v.brokenAt));
          Object.assign(chain,{anchored:false,reason:v.reason});
        }
      }
      if(failure){
        chain.failure=failure;chain.failureRecorded=true;
        if(macKey&&releasedSeq(st.cpRaw)!==null)chain.recheckpointError='not re-checkpointed: integrity failure recorded ('+failure+')';
      }
      // Otherwise (no key, a recorded failure, or a chain that could not be
      // re-anchored) expired receipts are still removed and the checkpoint is
      // released in the same batch, keeping no hash of a removed receipt.
      // Retention never waits on keys or on integrity.
      if(!chainStmts.some(x=>x.sql===CP_SQL||x.sql.startsWith('INSERT INTO lt_guard'))&&expiring&&st.cpRaw!==null){
        const next=releaseTransition(st.cpRaw,Math.max(st.hint,top,releasedSeq(st.cpRaw)??0),kept);
        if(next!==st.cpRaw){chainStmts.push(stateGuard(st,{allowFailure:true}),{sql:CP_SQL,params:[next]});chain.checkpointReleased=true;}
      }
      const list=[...RETENTION_SQL.slice(0,-2).map(([,sql,p])=>({sql,params:p(c)})),
        {sql:'DELETE FROM lt_chain_anchors WHERE seq IN (SELECT seq FROM lt_receipts WHERE received_at<=? AND seq<=?)',params:[c.observation,top]},
        ...chainStmts,
        {sql:'DELETE FROM lt_receipts WHERE received_at<=? AND seq<=?',params:[c.observation,top]},
        ...RETENTION_SQL.slice(-2).map(([,sql,p])=>({sql,params:p(c)})),
        ...(chainStmts.some(x=>x.sql.startsWith('INSERT INTO lt_guard'))?[GUARD_CLEAR]:[])];
      let r;
      try{r=await adapter.batch(list);}
      catch(e){if(attempt<RETRIES&&/constraint/i.test(e.message))continue;throw e;}
      const n=RETENTION_SQL.length-2,out=Object.fromEntries(RETENTION_SQL.slice(0,n).map(([k],i)=>[k,r[i].changes]));
      out.receipts=r[n+1+chainStmts.length].changes;
      RETENTION_SQL.slice(-2).forEach(([k],i)=>{out[k]=r[n+2+chainStmts.length+i].changes;});
      return {...out,chain,cutoffs:c,policy:retention.mode};
    }
  }

  // Recovery after an interrupted write: runs still marked 'writing' after
  // INTERRUPTED_AFTER_MS are marked interrupted. Their receipts stay in the
  // chain (they are genuine provider responses); observations that were not
  // written are absent, never reconstructed. Replaying the same run is
  // idempotent: receipts and observations deduplicate by key.
  async function recover(){
    const cut=new Date(clock()-INTERRUPTED_AFTER_MS).toISOString();
    const stale=await all("SELECT id FROM lt_runs WHERE status='writing' AND started_at<=? ORDER BY id",[cut]);
    if(stale.length)await adapter.batch(stale.map(r=>({sql:"UPDATE lt_runs SET status='interrupted',finished_at=?,error=? WHERE id=? AND status='writing'",
      params:[iso(),'write interrupted before completion; observations not written are absent',r.id]})));
    const orphans=stale.length?Number((await all(`SELECT COUNT(*) n FROM lt_receipts WHERE run_id IN (${stale.map(()=>'?').join(',')})`,stale.map(r=>r.id)))[0].n):0;
    return {interruptedRuns:stale.map(r=>r.id),receiptsFromInterruptedRuns:orphans,chain:await verifyChain()};
  }

  // Shared daily provider budget across Worker isolates.
  // One atomic statement admits a reservation only if the day's total stays
  // within the limit, including the first reservation of the day (empty
  // ledger). Concurrent reservations serialize on the row; none can overshoot.
  async function spendBudget(n,limit){
    if(!Number.isSafeInteger(n)||n<1)throw Error('invalid budget reservation');
    if(!Number.isSafeInteger(limit)||limit<0)throw Error('invalid budget limit');
    const day=new Date(clock()).toISOString().slice(0,10);
    const [r]=await adapter.batch([{sql:'INSERT INTO lt_budget(day,requests) SELECT ?,? WHERE ?<=? ON CONFLICT(day) DO UPDATE SET requests=lt_budget.requests+excluded.requests WHERE lt_budget.requests+excluded.requests<=?',
      params:[day,n,n,limit,limit]}]);
    return r.changes>0;
  }

  // ---------- backup and restore ----------
  const BACKUP_TABLES=['lt_meta','lt_receipts','lt_chain_anchors','lt_runs','lt_pools','lt_pool_obs','lt_venues','lt_venue_obs','lt_dislocation_snap','lt_equity_obs','lt_conflicts','lt_analyses','lt_budget'];
  // Backups and restores carry only data that is unexpired at the time of the
  // operation: rows past the observation window are left out, expired payload
  // ciphertext is stripped. A restore applies the same rules at restore time,
  // so an old backup can never resurrect expired data. The chain travels as
  // its authenticated anchors and checkpoint, re-planned for the receipts that
  // remain; a restore authenticates them with its own key and fails closed.
  const TIME_COL={lt_pool_obs:'observed_at',lt_venue_obs:'observed_at',lt_equity_obs:'observed_at',lt_dislocation_snap:'observed_at',
    lt_pools:'last_seen_at',lt_venues:'verified_at',lt_conflicts:'detected_at',lt_analyses:'generated_at'};
  function filterRows(t,rows,c){
    if(t==='lt_receipts')return rows.filter(r=>r.received_at>c.observation).map(r=>effective(r,c));
    if(t==='lt_runs')return rows.filter(r=>r.started_at>c.run);
    if(t==='lt_budget')return rows.filter(r=>r.day>=c.budgetDay);
    const col=TIME_COL[t];
    return col?rows.filter(r=>typeof r[col]==='string'&&r[col]>c.observation):rows;
  }
  // Chain rows for the unexpired receipts: re-planned and authenticated with a
  // key, otherwise the anchors of retained receipts as they are.
  function chainRows(st,c){
    const expired=r=>r.received_at<=c.observation;
    const kept=st.receipts.filter(r=>!expired(r));
    if(!macKey||releasedSeq(st.cpRaw)!==null||failureOf(st)){
      // Unauthenticated (no key, released, or a recorded failure, which
      // travels in lt_meta): anchors of retained receipts only, and the
      // checkpoint released whenever a receipt has expired.
      const held=new Set(kept.map(r=>Number(r.seq)));
      const top=Math.max(st.hint??0,releasedSeq(st.cpRaw)??0,st.receipts.length?Number(st.receipts.at(-1).seq):0);
      const cpRaw=kept.length<st.receipts.length?releaseTransition(st.cpRaw,top,held):st.cpRaw;
      return {anchors:st.anchors.filter(a=>held.has(Number(a.seq))),cpRaw,kept,failRaw:st.failRaw??null};
    }
    const v=verifyState(st);
    if(!v.ok){const e=Error('chain failed verification: '+v.reason);e.integrity=v;throw e;}
    const plan=planRetention(st,expired);
    return {anchors:plan.anchors.map(a=>anchorRow(a,a.created_at??c.now)),cpRaw:sealCp(plan.cp),kept,failRaw:null};
  }
  const metaRows=(rows,cpRaw,hint)=>{
    const out=rows.filter(r=>r.key!=='chain_checkpoint'&&r.key!=='chain_seq');
    if(cpRaw!==null&&cpRaw!==undefined)out.push({key:'chain_checkpoint',value:cpRaw});
    if(hint)out.push({key:'chain_seq',value:String(hint)});
    return out;
  };
  async function backup(){
    const c=cutoffs();
    const st=await loadState();
    const top=Math.max(st.hint,st.receipts.length?Number(st.receipts.at(-1).seq):0);
    let ch;
    try{ch=chainRows(st,c);}
    catch(e){if(e.integrity)await recordFailure('chain failed verification at backup: '+e.integrity.reason,e.integrity.brokenAt);throw e;}
    const lines=[];const counts={},excluded={};
    for(const t of BACKUP_TABLES){
      const rows=await all(`SELECT * FROM ${t} ORDER BY rowid`);
      const kept=t==='lt_meta'?metaRows(rows,ch.cpRaw,top):t==='lt_chain_anchors'?ch.anchors:filterRows(t,rows,c);
      counts[t]=kept.length;excluded[t]=['lt_meta','lt_chain_anchors'].includes(t)?0:rows.length-kept.length;
      for(const row of kept)lines.push(JSON.stringify({t,row}));
    }
    const body=lines.join('\n')+'\n';
    const chain=verifyState({receipts:ch.kept,anchors:ch.anchors,cpRaw:ch.cpRaw,failRaw:ch.failRaw});
    return {body,manifest:{format:'aftermarket-longtail-backup-v1',storeVersion:STORE_VERSION,createdAt:iso(),retention:{mode:retention.mode,cutoffs:c},
      tables:counts,expiredExcluded:excluded,lines:lines.length,sha256:sha256(body),chain:{ok:chain.ok,verified:chain.verified,checked:chain.checked,tail:chain.tail,...(chain.failureRecorded?{failureRecorded:true,reason:chain.reason}:{})}}};
  }
  async function restore(body,manifest){
    // The whole backup is validated before the target is read or written.
    const b=validateBackup(body,manifest);
    for(const t of BACKUP_TABLES.filter(t=>t!=='lt_meta')){
      const [{n}]=await all(`SELECT COUNT(*) n FROM ${t}`);
      if(Number(n)>0)throw Error('restore target is not empty');
    }
    // Every row must fit the target schema, so no insert can fail part-way
    // through the restore (the write is split into several batches).
    const byTable=new Map(BACKUP_TABLES.map(t=>[t,b.byTable.get(t)??[]]));
    for(const [t,rows] of byTable){
      if(!rows.length)continue;
      const info=await all(`PRAGMA table_info(${t})`);
      const cols=new Map(info.map(r=>[r.name,r]));
      const required=info.filter(r=>Number(r.notnull)&&r.dflt_value===null&&!(Number(r.pk)&&String(r.type).toUpperCase()==='INTEGER'&&info.filter(x=>Number(x.pk)).length===1)).map(r=>r.name);
      for(const row of rows){
        const extra=Object.keys(row).find(k=>!cols.has(k));
        if(extra)throw Object.assign(Error('backup rejected: unexpected column in backup ('+t+'.'+extra+')'),{backupRejected:true});
        const missing=required.find(k=>row[k]===null||row[k]===undefined);
        if(missing)throw Object.assign(Error('backup rejected: missing required value ('+t+'.'+missing+')'),{backupRejected:true});
        for(const [k,v] of Object.entries(row))if(v===null&&Number(cols.get(k).notnull))throw Object.assign(Error('backup rejected: missing required value ('+t+'.'+k+')'),{backupRejected:true});
      }
    }
    const legacyTop=b.legacyTop;
    const c=cutoffs();
    const receiptsAll=[...byTable.get('lt_receipts')].sort((a,b)=>Number(a.seq)-Number(b.seq));
    const meta=byTable.get('lt_meta').filter(r=>r.key!=='store_version');
    const hint=Math.max(legacyTop,Number(meta.find(m=>m.key==='chain_seq')?.value??0),receiptsAll.length?Number(receiptsAll.at(-1).seq):0);
    // A failure recorded in the backup or already in the target is kept.
    const [own]=await all("SELECT value FROM lt_meta WHERE key='chain_failure'");
    let st={receipts:receiptsAll,anchors:byTable.get('lt_chain_anchors'),cpRaw:meta.find(m=>m.key==='chain_checkpoint')?.value??null,
      failRaw:meta.find(m=>m.key==='chain_failure')?.value??own?.value??null,hint};
    let found=null;
    // A v2 backup without a checkpoint comes from a store that lost it
    // (LT-02-R08): with the key it is a verification failure and is not
    // restored; without the key it is restored without one. Only a v1 backup
    // (or one from a keyless store's released marker) is re-checkpointed.
    // The version is the validated one: manifest and body agree (LT-02-R09).
    const v2=b.version===STORE_VERSION;
    if(macKey&&!failureOf(st)&&st.cpRaw===null&&v2)found='chain checkpoint missing from a v2 backup';
    else if(macKey&&!failureOf(st)&&(st.cpRaw===null||releasedSeq(st.cpRaw)!==null)){
      const r=recheckpointPlan(st);
      if(r.failure)found=r.failure;
      else st={...st,anchors:r.plan.anchors.map(a=>anchorRow(a,c.now)),cpRaw:sealCp(r.plan.cp)};
    }else if(!macKey&&!v2&&st.cpRaw===null){
      // A v1 backup restored without the key is a v1 upgrade: like the first
      // initialisation of a v1 store it receives a released marker, so the
      // key can later re-checkpoint it as legacy (LT-02-R09).
      st={...st,cpRaw:initialMarker(hint)};
    }
    let ch;
    if(!found){try{ch=chainRows(st,c);}catch(e){if(!e.integrity)throw Error('backup '+e.message);found='chain failed verification at restore: '+e.integrity.reason;}}
    if(found){
      // Recorded in the target, and the rows are not restored.
      await recordFailure(found,null);
      throw Error('backup chain failed verification: '+found);
    }
    // The restored checkpoint is exactly the backup's: a record created by the
    // target's own initialisation never stands in for a missing one.
    const stmts=ch.cpRaw===null||ch.cpRaw===undefined?[{sql:"DELETE FROM lt_meta WHERE key='chain_checkpoint'",params:[]}]:[];const excluded={};
    for(const [t,rows] of byTable){
      const kept=t==='lt_meta'?metaRows(meta,ch.cpRaw,hint):t==='lt_chain_anchors'?ch.anchors:filterRows(t,rows,c);
      excluded[t]=['lt_meta','lt_chain_anchors'].includes(t)?0:rows.length-kept.length;
      for(const row of kept){const cols=Object.keys(row);
        // The failure record is never replaced, only added.
        if(t==='lt_meta'&&row.key==='chain_failure'){stmts.push({sql:"INSERT OR IGNORE INTO lt_meta(key,value) VALUES('chain_failure',?)",params:[row.value]});continue;}
        stmts.push({sql:`INSERT OR REPLACE INTO ${t}(${cols.join(',')}) VALUES(${cols.map(()=>'?').join(',')})`,params:cols.map(k=>row[k])});}
    }
    await batched(stmts);
    const chain=await verifyChain();
    if(!chain.ok)throw Error('restored chain failed verification: '+chain.reason);
    return {rows:stmts.length,expiredExcluded:excluded,chain};
  }

  async function counts(){
    const [r]=await all(`SELECT (SELECT COUNT(*) FROM lt_receipts) receipts,(SELECT COUNT(*) FROM lt_receipts WHERE payload_state='sealed') sealed,
      (SELECT COUNT(*) FROM lt_pools) pools,(SELECT COUNT(*) FROM lt_pools WHERE tracked=1) tracked,(SELECT COUNT(*) FROM lt_pool_obs) pool_obs,
      (SELECT COUNT(*) FROM lt_venue_obs) venue_obs,(SELECT COUNT(*) FROM lt_dislocation_snap) snapshots,(SELECT COUNT(*) FROM lt_equity_obs) equity_obs,
      (SELECT COUNT(*) FROM lt_conflicts) conflicts,(SELECT COUNT(*) FROM lt_runs) runs,(SELECT COUNT(*) FROM lt_analyses) analyses,
      (SELECT MIN(received_at) FROM lt_receipts) first_receipt,(SELECT MAX(received_at) FROM lt_receipts) last_receipt`);
    return Object.fromEntries(Object.entries(r).map(([k,v])=>[k,typeof v==='bigint'?Number(v):v]));
  }

  return {adapter,init,initialized,appendReceipts,persistRun,recordAnalysis,recordRunFailure,receipts,receipt,verifyChain,applyRetention,recover,cutoffs,spendBudget,backup,restore,counts,all,
    payloadRetention:key?'sealed':'not-retained',retention};
}
