// AFTERMARKET Long Tail Worker, in two profiles built from the same code.
//
// 'staging' (default export): isolated from the frozen RC 09 deployment, with
// its own script name, D1 database, rate-limit namespace and Access
// application. Every route, static assets included, requires a valid owner
// Cloudflare Access assertion (verified here as well as at the edge). A
// dedicated qualification service token (ACCESS_QUAL_CLIENT_ID, unset by
// default) gets read-only GET access: never admin, never a write.
//
// 'public' (edge/longtail/public-worker.mjs): anonymous research access with
// GET and HEAD only, rate-limited per client and bounded by the shared daily
// provider budget. No admin route, no write request, provider payload
// excerpts withheld, retention fixed to the 24 h provider cache window and
// scheduled collection never run (maintenance only). No Access binding is read.
//
// Secrets (CG_API_KEY, LT_PAYLOAD_KEY) come from Worker secrets and are never
// returned. LT_PAYLOAD_KEY is used only with LT_PAYLOAD_RETENTION_APPROVED=yes;
// without it no raw provider payload is stored (DATA-RIGHTS R3 fallback). Static files are served with the content type of their extension
// (router TYPES), never the upstream asset header.
import {createClient,BudgetExceeded,AdmissionUnavailable} from '../../src/longtail/coingecko.mjs';
import {createLedger} from '../../src/longtail/evidence.mjs';
import {openStore,d1Adapter,retentionPolicy} from '../../src/longtail/store.mjs';
import {createRouter,STATIC,typeOf} from '../../src/longtail/router.mjs';
import {collectSlot} from '../../src/longtail/collector.mjs';
import {longtailAccess} from './access.mjs';

const SERVED=Object.fromEntries(Object.entries(STATIC).map(([path,file])=>[file,path==='/'?'/index.html':path]));

const PROFILES=Object.freeze(['staging','public']);
const PUBLIC_DEFAULT_PER_DAY=2000;
export function longtailWorker({profile='staging',checkAccess=longtailAccess({onReject:r=>console.log(JSON.stringify({access:'denied',...r}))}),clock=Date.now}={}){
  if(!PROFILES.includes(profile))throw Error('unknown Long Tail Worker profile');
  const isPublic=profile==='public';
  // Opening the store touches nothing. Request handling never creates the
  // schema: denied and read-only requests cannot mutate the database, even when
  // it is empty. The schema is created only by an authorized maintenance
  // operation: the scheduled maintenance slot or the owner's POST /api/admin/init.
  async function storeFor(env){
    if(!env.LT_DB)return null;
    // The public profile never reads LT_HISTORY_RETENTION_APPROVED: its
    // retention is the 24 h provider cache window until a new profile decision.
    // Raw provider payloads are retained (encrypted, within the retention
    // window) only when payload retention is expressly approved
    // (LT_PAYLOAD_RETENTION_APPROVED=yes, set only after written permission:
    // DATA-RIGHTS R3). Otherwise the store runs without a payload key: receipts
    // keep the response hash only and payloads are 'not-retained'. Encryption
    // alone never grants a retention right.
    const payloadKey=env.LT_PAYLOAD_RETENTION_APPROVED==='yes'?(env.LT_PAYLOAD_KEY||null):null;
    return openStore(d1Adapter(env.LT_DB),{payloadKey,clock,retention:retentionPolicy(isPublic?{}:env)});
  }
  // Every provider call needs durable budget admission first: an initialised
  // store and a successful reservation on the shared D1 counter, which
  // enforces the daily ceiling across isolates. Without admission, nothing is
  // sent: no store, an unavailable or uninitialised database, an invalid limit
  // or a failed reservation answer 503; an exhausted budget answers 429.
  // A refusal is recorded on the request's gate so that analyses which collect
  // per-source failures still answer 503 or 429, not a provider error.
  function clientFor(env,store,ledger,gate={refused:null}){
    if(!env.CG_API_KEY)return null;
    const perDay=Number(env.LT_CG_PER_DAY??(isPublic?PUBLIC_DEFAULT_PER_DAY:5000));
    let client=null;
    try{client=createClient({env:{...env,CG_API_PLAN:env.CG_API_PLAN??'pro'},ledger,clock});}catch{client=null;}
    const refuse=e=>{gate.refused=e;throw e;};
    const admit=async()=>{
      if(!client||!Number.isSafeInteger(perDay)||perDay<1)refuse(new AdmissionUnavailable('Provider budget unavailable: invalid provider configuration'));
      if(!store)refuse(new AdmissionUnavailable('Provider budget unavailable: persistent store not configured'));
      let ready=false,admitted=false;
      try{ready=await store.initialized();}catch{ready=false;}
      if(!ready)refuse(new AdmissionUnavailable('Provider budget unavailable: persistent store not initialised'));
      try{admitted=await store.spendBudget(1,perDay);}catch{refuse(new AdmissionUnavailable('Provider budget unavailable: budget admission failed'));}
      if(admitted!==true)refuse(new BudgetExceeded('Provider request budget reached; retry later'));
    };
    return {status:()=>client?client.status():{provider:'coingecko-pro',keyConfigured:true,budget:null},
      request:async(path,params,opts)=>{await admit();return client.request(path,params,opts);}};
  }
  // An analysis that swallowed every per-source refusal reports "no provider
  // observations" (502); the refusal is the real cause and is answered instead.
  function answerRefusal(response,gate){
    if(!gate.refused||response.status!==502)return response;
    return new Response(JSON.stringify({error:gate.refused.message}),{status:gate.refused instanceof BudgetExceeded?429:503,headers:new Headers(response.headers)});
  }
  return {
    async fetch(request,env){
      const store=await storeFor(env);
      const ledger=createLedger({capacity:50});
      const gate={refused:null};
      const client=clientFor(env,store,ledger,gate);
      const router=createRouter({client,ledger,store,secrets:[env.CG_API_KEY,env.LT_PAYLOAD_KEY],origin:'worker',env:isPublic?{...env,LT_COLLECTION_AUTHORIZED:undefined}:env,
        authorize:isPublic?async req=>(req.method==='GET'||req.method==='HEAD')?{ok:true,identity:'public',public:true}:{ok:false,reason:'public research profile: read-only'}:async req=>{
          const identity=await checkAccess(req.headers.get('Cf-Access-Jwt-Assertion'),env);
          if(identity==='owner')return {ok:true,identity};
          if(identity==='qualification'&&(req.method==='GET'||req.method==='HEAD'))return {ok:true,identity,readOnly:true};
          return {ok:false,reason:'Cloudflare Access owner assertion required'};
        },
        isAdmin:async(req,auth)=>!isPublic&&auth?.identity==='owner',
        rateLimit:async(req,auth)=>{if(!env.LT_RATE_LIMIT)return false;
          const key=isPublic?'longtail-public-'+(req.headers.get('CF-Connecting-IP')??'unknown'):'longtail-'+(auth?.identity??'anonymous');
          return (await env.LT_RATE_LIMIT.limit({key})).success;},
        asset:async file=>{
          const path=SERVED[file];if(!path||!env.ASSETS)return null;
          const r=await env.ASSETS.fetch(new Request(new URL(path,request.url)));
          if(!r.ok)return null;
          return {body:await r.text(),type:typeOf(file)??'application/octet-stream'};
        }});
      return answerRefusal(await router(request),gate);
    },
    // Maintenance (retention and interrupted-write recovery) runs in the first
    // slot of every hour whatever the provider state: it needs no credential
    // and never calls the provider. Collection additionally requires
    // LT_COLLECTION_AUTHORIZED=yes and a configured key; it is off by default.
    async scheduled(event,env,ctx){
      const store=await storeFor(env);
      if(!store)return;
      const date=new Date(event.scheduledTime);
      const out={cron:'ok',retention:store.retention.mode};
      if(!(await store.initialized()))out.initialized=(await store.init()).initialized;
      if(date.getUTCMinutes()<15){
        try{const r=await store.applyRetention();const rec=await store.recover();
          out.maintenance={...Object.fromEntries(Object.entries(r).filter(([k])=>k!=='cutoffs')),interruptedRuns:rec.interruptedRuns.length,chain:rec.chain.ok,chainVerified:rec.chain.verified};}
        catch(e){out.maintenance={error:e.message};}
      }
      const client=clientFor(env,store,null);
      if(isPublic)out.collection='disabled (public profile never collects)';
      else if(env.LT_COLLECTION_AUTHORIZED!=='yes')out.collection='disabled (LT_COLLECTION_AUTHORIZED not set)';
      else if(!client)out.collection='skipped (CG_API_KEY not configured)';
      else out.results=(await collectSlot(client,store,{date,env,origin:'worker-cron',clock})).map(r=>({task:r.task,status:r.status,inserted:r.inserted,error:r.error}));
      console.log(JSON.stringify(out));
    }
  };
}

export default longtailWorker();
