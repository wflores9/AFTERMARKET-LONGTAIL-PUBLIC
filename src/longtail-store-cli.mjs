#!/usr/bin/env node
// Long Tail persistent store operations (local node:sqlite store).
//   collect --once | --loop      genuine CoinGecko collection on the 15-minute plan
//   verify                       verify the receipt hash chain
//   backup <dir>                 NDJSON backup + SHA-256 manifest
//   restore-drill <dir>          restore a backup into an isolated in-memory store and verify
//   retention                    apply the retention policy
//   export-d1 <file>             SQL for D1 import (payload ciphertext withheld: the
//                                Worker holds its own payload key)
//   status                       row counts
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createClient} from './longtail/coingecko.mjs';
import {collectSlot,runTask,watchlist} from './longtail/collector.mjs';
import {exportForD1} from './longtail/export.mjs';
import {openLocalStore} from './longtail/local-store.mjs';
import {validateBackup} from './longtail/store.mjs';

const env=process.env;
const open=(path)=>openLocalStore({env,...(path?{path}:{})});
const log=o=>console.log(JSON.stringify({at:new Date().toISOString(),...o}));

const [cmd,arg]=process.argv.slice(2);
try{
  if(cmd==='collect'){
    // Collection is off unless explicitly authorized (provider permissions).
    if(env.LT_COLLECTION_AUTHORIZED!=='yes')throw Error('collection disabled: set LT_COLLECTION_AUTHORIZED=yes only under a verified provider permission');
    const store=await open();
    const client=createClient({env});
    if(process.argv.includes('--bootstrap')){
      // One full pass of every task, used once to start a new store.
      const coins=watchlist(env);
      for(const spec of [{task:'observatory',network:'solana'},...coins.map(coin=>({task:'dislocation',coin})),{task:'venues'},{task:'equities'}])log(await runTask(client,store,spec,{origin:'sandbox-collector'}));
    }
    const once=async()=>{for(const r of await collectSlot(client,store,{env,origin:'sandbox-collector'}))log(r);};
    if(!process.argv.includes('--loop')){if(!process.argv.includes('--bootstrap'))await once();}
    else{
      // Fire two minutes into each 15-minute slot.
      for(;;){
        const now=Date.now(),next=Math.ceil((now-120000)/900000)*900000+120000;
        await new Promise(r=>setTimeout(r,Math.max(1000,next-now)));
        try{await once();}catch(e){log({status:'slot-error',error:e.message});}
      }
    }
  }else if(cmd==='verify'){
    const store=await open();log({chain:await store.verifyChain(),counts:await store.counts()});
  }else if(cmd==='status'){
    const store=await open();log(await store.counts());
  }else if(cmd==='retention'){
    const store=await open();log({retention:await store.applyRetention(),recovery:await store.recover()});
  }else if(cmd==='backup'){
    if(!arg)throw Error('usage: backup <dir>');
    const store=await open();const {body,manifest}=await store.backup();
    mkdirSync(arg,{recursive:true});writeFileSync(join(arg,'longtail-backup.ndjson'),body,{mode:0o600});writeFileSync(join(arg,'manifest.json'),JSON.stringify(manifest,null,1));
    log({backup:arg,manifest});
  }else if(cmd==='restore-drill'){
    if(!arg)throw Error('usage: restore-drill <dir>');
    const body=readFileSync(join(arg,'longtail-backup.ndjson'),'utf8'),manifest=JSON.parse(readFileSync(join(arg,'manifest.json'),'utf8'));
    // The backup is validated completely before a target is initialised.
    validateBackup(body,manifest);
    const target=await open(':memory:');
    const r=await target.restore(body,manifest);
    const sample=(await target.receipts({limit:3}))[0];
    log({restored:r.rows,chain:r.chain,counts:await target.counts(),payloadCheck:sample?(await target.receipt(sample.id)).verified:null});
  }else if(cmd==='export-d1'){
    if(!arg)throw Error('usage: export-d1 <file>');
    const store=await open();const r=await exportForD1(store);
    writeFileSync(arg,r.sql,{mode:0o600});log({file:arg,...r.summary});
  }else{
    console.error('usage: longtail-store-cli <collect [--once|--loop|--bootstrap]|verify|status|retention|backup <dir>|restore-drill <dir>|export-d1 <file>>');process.exit(2);
  }
}catch(e){console.error(e.message);process.exit(1);}
