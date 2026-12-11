// Local node:sqlite store with a payload key from LT_PAYLOAD_KEY or an
// owner-only key file in the git-ignored data directory.
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,existsSync,readFileSync,writeFileSync,chmodSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {dirname} from 'node:path';
import {openStore,sqliteAdapter,retentionPolicy} from './store.mjs';

export const DEFAULT_DB='data/longtail/longtail.db';
export function localPayloadKey(env=process.env){
  if(env.LT_PAYLOAD_KEY)return env.LT_PAYLOAD_KEY;
  const file=env.LT_PAYLOAD_KEYFILE??'data/longtail/payload.key';
  mkdirSync(dirname(file),{recursive:true});
  if(!existsSync(file))writeFileSync(file,randomBytes(32).toString('base64'),{mode:0o600});
  chmodSync(file,0o600);
  return readFileSync(file,'utf8').trim();
}
export async function openLocalStore({env=process.env,path=env.LT_DB_PATH??DEFAULT_DB,payloadKey=localPayloadKey(env)}={}){
  if(path!==':memory:')mkdirSync(dirname(path),{recursive:true});
  const db=new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  const store=await openStore(sqliteAdapter(db),{payloadKey,retention:retentionPolicy(env)});
  await store.init();
  return store;
}
