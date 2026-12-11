// SQL export of a local store for Cloudflare D1 import. Receipts keep their
// chain fields; payload ciphertext is withheld because the Worker holds its own
// payload key (payload_state becomes 'not-retained' for exported receipts).
// The chain checkpoint, its anchors and the store version are not exported:
// they are authenticated with the local key. The imported store initialises
// under authorised maintenance and checkpoints the imported receipts as
// legacy (never reported verified until they leave the retention window).
import SCHEMA from './schema.mjs';
import {createHash} from 'node:crypto';

const TABLES=['lt_meta','lt_receipts','lt_runs','lt_pools','lt_pool_obs','lt_venues','lt_venue_obs','lt_dislocation_snap','lt_equity_obs','lt_conflicts','lt_analyses'];
export const lit=v=>v===null||v===undefined?'NULL':typeof v==='number'||typeof v==='bigint'?(Number.isFinite(Number(v))?String(v):'NULL'):"'"+String(v).replace(/'/g,"''")+"'";

export async function exportForD1(store){
  const lines=[SCHEMA.trim()];
  const counts={};
  for(const t of TABLES){
    let rows=await store.all(`SELECT * FROM ${t} ORDER BY rowid`);
    if(t==='lt_meta')rows=rows.filter(r=>!['store_version','chain_checkpoint'].includes(r.key));
    counts[t]=rows.length;
    for(const r of rows){
      const row={...r};
      if(t==='lt_receipts'){row.payload_state=row.payload_state==='expired'?'expired':'not-retained';row.payload_iv=null;row.payload_ct=null;row.payload_expires_at=null;}
      const cols=Object.keys(row);
      lines.push(`INSERT OR IGNORE INTO ${t}(${cols.join(',')}) VALUES(${cols.map(c=>lit(row[c])).join(',')});`);
    }
  }
  const sql=lines.join('\n')+'\n';
  return {sql,summary:{tables:counts,bytes:Buffer.byteLength(sql),sha256:createHash('sha256').update(sql).digest('hex'),payloads:'withheld (Worker payload key is separate)'}};
}
