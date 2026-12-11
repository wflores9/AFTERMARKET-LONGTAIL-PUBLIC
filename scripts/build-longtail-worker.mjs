#!/usr/bin/env node
// Reproducible build of the Long Tail Worker: one bundled ES module plus the
// static terminal assets, with a SHA-256 manifest and each asset's content type.
//   node scripts/build-longtail-worker.mjs [outDir]                      staging (default dist/longtail-worker)
//   node scripts/build-longtail-worker.mjs --profile public [outDir]     public research profile (default dist/longtail-public-worker)
// The public profile's D1 database and rate-limit namespace do not exist yet:
// their names are recorded, their ids are assigned at founder-authorized provisioning.
import {build} from 'rolldown';
import {mkdirSync,rmSync,readFileSync,writeFileSync,copyFileSync} from 'node:fs';
import {join,resolve,basename} from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {STATIC,typeOf} from '../src/longtail/router.mjs';

const ROOT=fileURLToPath(new URL('../',import.meta.url));
export const WORKER={name:'example-longtail-staging',compatibilityDate:'2026-11-26',compatibilityFlags:['nodejs_compat'],cron:'*/15 * * * *',
  rateLimitNamespace:'1000',d1Name:'example-longtail-staging',entry:'edge/longtail/worker.mjs',profile:'staging',
  secrets:['ACCESS_OWNER_EMAIL','CG_API_KEY'],access:true,collection:false,retention:'provider-cache-24h',payloads:'not-retained'};
export const PUBLIC_WORKER={name:'aftermarket-longtail-public',compatibilityDate:'2026-11-26',compatibilityFlags:['nodejs_compat'],cron:'*/15 * * * *',
  rateLimitNamespace:null,rateLimit:{limit:60,period:60},d1Name:'aftermarket-longtail-public',entry:'edge/longtail/public-worker.mjs',profile:'public',
  plain:{CG_API_PLAN:'pro',LT_CG_PER_DAY:'2000'},secrets:['CG_API_KEY'],access:false,collection:false,retention:'provider-cache-24h',payloads:'not-retained'};
export const PROFILE_WORKERS={staging:WORKER,public:PUBLIC_WORKER};
const sha=b=>createHash('sha256').update(b).digest('hex');

export async function buildWorker(out,{profile='staging'}={}){
  const W=PROFILE_WORKERS[profile];if(!W)throw Error('unknown profile');
  out=out??resolve(ROOT,profile==='public'?'dist/longtail-public-worker':'dist/longtail-worker');
  rmSync(out,{recursive:true,force:true});mkdirSync(join(out,'assets'),{recursive:true});
  await build({input:resolve(ROOT,W.entry),platform:'neutral',external:[/^node:/],logLevel:'silent',
    output:{file:join(out,'worker.js'),format:'esm',minify:true}});
  const files={'worker.js':sha(readFileSync(join(out,'worker.js')))},types={};
  for(const [path,file] of Object.entries(STATIC)){
    const name=path==='/'?'index.html':basename(path);
    copyFileSync(resolve(ROOT,file),join(out,'assets',name));
    files['assets/'+name]=sha(readFileSync(join(out,'assets',name)));
    types['assets/'+name]=typeOf(file);
  }
  const manifest={worker:W,files,types,bytes:readFileSync(join(out,'worker.js')).length};
  writeFileSync(join(out,'manifest.json'),JSON.stringify(manifest,null,1)+'\n');
  return {out,manifest};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const args=process.argv.slice(2);const i=args.indexOf('--profile');const profile=i>=0?args.splice(i,2)[1]:'staging';
  const {out,manifest}=await buildWorker(args[0]?resolve(args[0]):undefined,{profile});
  console.log(JSON.stringify({profile,out,bytes:manifest.bytes,files:Object.keys(manifest.files).length,workerSha256:manifest.files['worker.js']}));
}
