// Shared HTTP router for the Long Tail terminal (Fetch API). The Node research
// server and the Cloudflare Worker both call it, so the API, its security
// headers and its error handling are qualified once.
import {ATTRIBUTION,BudgetExceeded,AdmissionUnavailable} from './coingecko.mjs';
import {runObservatory,NETWORKS} from './observatory.mjs';
import {runFingerprint} from './fingerprint.mjs';
import {runDislocation} from './dislocation.mjs';
import {runEquities} from './equities.mjs';
import {observatoryHistory,dislocationHistoryFor,equitiesHistory,watchlistStatus,recompute,recordHistoryAnalysis} from './research.mjs';
import {collectSlot,runTask,watchlist,venueClassFrom} from './collector.mjs';

export const SECURITY_HEADERS={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer',
  'Content-Security-Policy':"default-src 'none'; script-src 'self'; img-src 'self' data:; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'Permissions-Policy':'camera=(), microphone=(), geolocation=()','Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Resource-Policy':'same-origin'};
export const STATIC={'/':'longtail-terminal/index.html','/legal':'longtail-terminal/legal.html','/longtail.js':'longtail-terminal/longtail.js','/charts.js':'longtail-terminal/charts.js','/longtail.css':'longtail-terminal/longtail.css',
  '/terminal.css':'terminal/terminal.css','/brand-mark.svg':'terminal/brand-mark.svg','/brand-mark-reversed.svg':'terminal/brand-mark-reversed.svg','/favicon.svg':'terminal/favicon.svg'};
export const TYPES={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml'};

// Read-only identities (the hosted qualification service token) may reach only
// these routes, only with GET or HEAD. None of them calls the provider,
// reserves budget or writes to the store; payload excerpts are withheld.
export const READ_ONLY_API=[/^\/api\/health$/,/^\/api\/networks$/,/^\/api\/history\/(observatory|dislocation|equities)$/,/^\/api\/store$/,/^\/api\/analyses$/,
  /^\/api\/evidence$/,/^\/api\/evidence\/[0-9a-f]{24}$/,/^\/api\/evidence\/recompute\/[0-9a-f]{64}$/];
export const readOnlyAllowed=(method,path)=>(method==='GET'||method==='HEAD')&&(Object.hasOwn(STATIC,path)||READ_ONLY_API.some(re=>re.test(path)));
// Content type of a static file, from its extension only: an upstream asset
// service's header is never trusted (a missing or wrong type with nosniff
// makes browsers show the HTML source instead of the application).
export const typeOf=file=>TYPES[(file.match(/\.[a-z0-9]+$/i)??[''])[0].toLowerCase()]??null;

// Public identities (the anonymous public research profile) may use the
// research routes, including live provider routes under the rate limit and the
// daily provider budget, only with GET or HEAD. Never admin, never a write
// request; payload excerpts are withheld.
export const PUBLIC_API=[/^\/api\/health$/,/^\/api\/networks$/,/^\/api\/(observatory|fingerprint|dislocation|equities|search)$/,
  /^\/api\/history\/(observatory|dislocation|equities)$/,/^\/api\/store$/,/^\/api\/analyses$/,
  /^\/api\/evidence$/,/^\/api\/evidence\/[0-9a-f]{24}$/,/^\/api\/evidence\/recompute\/[0-9a-f]{64}$/];
export const publicAllowed=(method,path)=>(method==='GET'||method==='HEAD')&&(Object.hasOwn(STATIC,path)||PUBLIC_API.some(re=>re.test(path)));

class HttpError extends Error{constructor(status,m){super(m);this.status=status;}}

// options:
//   client      CoinGecko client or null (live routes then answer 503)
//   ledger      in-memory evidence ledger (used when no store is configured)
//   store       persistent store or null
//   secrets     strings that must never appear in a response
//   authorize   async (request) -> {ok, identity?, reason?}; every route requires it
//   isAdmin     async (request, auth) -> boolean; gates POST /api/admin/*
//   rateLimit   async (request, auth) -> boolean (true = allowed)
//   asset       async (path) -> {body, type} | null
//   env         settings (watchlist, budgets)
export function createRouter({client=null,ledger=null,store=null,secrets=[],authorize=async()=>({ok:true}),isAdmin=async()=>false,rateLimit=async()=>true,asset=async()=>null,env={},origin='local'}={}){
  const guard=secrets.filter(s=>typeof s==='string'&&s.length>=8);
  // HTTPS-only deployments (the Worker) also pin transport security.
  const transport=origin==='worker'?{'Strict-Transport-Security':'max-age=31536000'}:{};
  const respond=(status,body,type='application/json; charset=utf-8',extra={})=>{
    let payload=typeof body==='string'||body instanceof Uint8Array?body:JSON.stringify(body);
    // Last-line defence: a response must never carry a credential.
    if(typeof payload==='string'&&guard.some(s=>payload.includes(s))){status=500;payload=JSON.stringify({error:'response withheld'});type='application/json; charset=utf-8';}
    return new Response(payload,{status,headers:{...SECURITY_HEADERS,...transport,'Content-Type':type,...extra}});
  };
  const json=(status,body)=>respond(status,body);
  const fail=e=>{
    if(e instanceof HttpError)return json(e.status,{error:e.message});
    if(e instanceof BudgetExceeded)return json(429,{error:e.message});
    if(e instanceof AdmissionUnavailable)return json(503,{error:e.message});
    const m=e?.message??'';
    if(/^(invalid|Unsupported)/.test(m))return json(400,{error:m});
    if(/^Provider|^No provider observations/.test(m))return json(502,{error:m});
    return json(500,{error:'research unavailable'});
  };
  const wrap=data=>({...data,attribution:ATTRIBUTION});
  // Request-scoped: the identity mode never leaks between concurrent requests.
  // 'owner' (full), 'read-only' (qualification token: no provider, no writes)
  // or 'public' (anonymous research: no admin, payloads withheld).
  function apiFor(mode){
  const readOnly=mode==='read-only',withhold=mode!=='owner';
  const requireInitialized=async()=>{if(store&&!(await store.initialized()))throw new HttpError(503,'persistent store not initialised: run the authorized maintenance operation (scheduled maintenance or owner POST /api/admin/init)');};
  const live=()=>{if(readOnly)throw new HttpError(403,'read-only identity: provider routes not permitted');if(!client)throw new HttpError(503,'Live provider unavailable: credential not configured in this environment');return client;};
  // Persist a live analysis: its receipts (payloads sealed when a key exists)
  // and its seal, so the Evidence Inspector can recompute it later.
  const keep=async(result,params,entries)=>{
    if(!store||readOnly)return result;
    try{
      const run={id:'live-'+result.generatedAt+'-'+result.kind,kind:'live:'+result.kind,origin,startedAt:result.generatedAt};
      await store.persistRun({run,entries,analyses:[{seal:result.seal,kind:result.kind,method:result.method,params:result.missing?.length?{...params,missing:result.missing}:params,generatedAt:result.generatedAt,receiptIds:result.sources.map(s=>s.id),resultDigest:result.seal}]});
      result.persisted=true;
    }catch{result.persisted=false;}
    return result;
  };
  // Capture the provider payloads behind a live run so they can be persisted.
  const capture=()=>{
    const entries=[];
    const c=live();
    return {entries,client:{...c,request:async(...a)=>{const r=await c.request(...a);entries.push(r);return r;}}};
  };

  const recordHistory=async r=>{if(!readOnly)await recordHistoryAnalysis(store,r).catch(()=>{});};
  async function api(request,url,auth){
    const q=url.searchParams,p=url.pathname;
    if(request.method==='POST'){
      if(!p.startsWith('/api/admin/'))throw new HttpError(405,'method not allowed');
      if(!(await isAdmin(request,auth)))throw new HttpError(403,'owner authorization required');
      if(request.headers.get('x-longtail-admin')!=='1')throw new HttpError(403,'admin header required');
      if(!store)throw new HttpError(503,'persistent store not configured');
      // Explicit, owner-authorized initialisation; idempotent.
      if(p==='/api/admin/init')return json(200,await store.init());
      await requireInitialized();
      if(p==='/api/admin/collect'){
        const task=q.get('task');
        if(!task)return json(200,{results:await collectSlot(live(),store,{env,origin})});
        if(!['observatory','tracked','dislocation','equities','venues'].includes(task))throw Error('invalid task');
        const coin=q.get('coin')??undefined;if(task==='dislocation'&&!watchlist(env).includes(coin))throw Error('invalid coin (not on watchlist)');
        return json(200,{results:[await runTask(live(),store,{task,coin,network:'solana'},{origin,perDay:Number(env.LT_CG_PER_DAY??5000)})]});
      }
      if(p==='/api/admin/retention')return json(200,{retention:await store.applyRetention()});
      if(p==='/api/admin/verify')return json(200,{chain:await store.verifyChain()});
      throw new HttpError(404,'not found');
    }
    // Every GET route other than health and networks may read the store: an
    // uninitialised store is reported, never created, during request handling.
    if(p.startsWith('/api/admin/'))throw new HttpError(404,'not found');
    if(p!=='/api/health'&&p!=='/api/networks')await requireInitialized();
    if(p==='/api/health')return json(200,{status:'ok',product:'aftermarket-longtail',dataClass:'observed',origin,
      provider:client?client.status():{provider:'coingecko-pro',keyConfigured:false},store:store?{kind:store.adapter.kind,payloads:store.payloadRetention}:null,
      identity:mode==='public'?{public:true}:auth.identity?{verified:true}:null,attribution:ATTRIBUTION});
    if(p==='/api/networks')return json(200,{networks:Object.entries(NETWORKS).map(([id,name])=>({id,name}))});
    if(p==='/api/observatory'){
      const network=q.get('network')??'solana';const {entries,client:c}=capture();
      return json(200,wrap(await keep(await runObservatory(c,{network}),{network},entries)));
    }
    if(p==='/api/fingerprint'){
      const hours=q.has('hours')?Number(q.get('hours')):168;
      return json(200,wrap(await runFingerprint(live(),{a:q.get('a'),b:q.get('b')||null,hours})));
    }
    if(p==='/api/dislocation'){
      const coin=q.get('coin'),thresholdBps=q.has('threshold')?Number(q.get('threshold')):50;
      const {entries,client:c}=capture();
      const venueClass=store?await venueClassFrom(store):new Map();
      const r=await runDislocation(c,{coin,thresholdBps,venueClass});
      // Classification receipts are already stored; only the new provider entries are persisted.
      return json(200,wrap(await keep(r,{coin,thresholdBps,chainLimit:6},entries)));
    }
    if(p==='/api/equities'){const {entries,client:c}=capture();return json(200,wrap(await keep(await runEquities(c),{pages:entries.length||1},entries)));}
    if(p==='/api/search'){
      const term=(q.get('q')??'').trim();
      if(term.length<2||term.length>40||!/^[\p{L}\p{N} .\-]+$/u.test(term))throw Error('invalid search');
      const r=await live().request('/api/v3/search',{query:term},{ttlMs:600000});
      return json(200,wrap({coins:(r.data?.coins??[]).slice(0,12).map(c=>({id:c.id,name:c.name,symbol:c.symbol,rank:c.market_cap_rank??null})),sources:[r.receipt]}));
    }
    if(p.startsWith('/api/history/')||p==='/api/store'||p==='/api/analyses'||p.startsWith('/api/evidence/recompute/')){
      if(!store)throw new HttpError(503,'persistent store not configured in this environment');
    }
    if(p==='/api/history/observatory'){const r=await observatoryHistory(store,{network:q.get('network')??'solana',until:q.get('until')??undefined,hours:q.get('hours')??undefined});await recordHistory(r);return json(200,wrap(r));}
    if(p==='/api/history/dislocation'){const r=await dislocationHistoryFor(store,{coin:q.get('coin'),until:q.get('until')??undefined,hours:q.get('hours')??undefined,thresholdBps:q.get('threshold')??50});await recordHistory(r);return json(200,wrap(r));}
    if(p==='/api/history/equities'){const r=await equitiesHistory(store,{until:q.get('until')??undefined,hours:q.get('hours')??undefined});await recordHistory(r);return json(200,wrap(r));}
    if(p==='/api/store'){
      const cut=store.cutoffs();
      const [counts,chain,runs,coins,conflicts]=await Promise.all([store.counts(),store.verifyChain(),
        store.all('SELECT id,kind,origin,started_at,finished_at,status,requests,rows,duplicates,conflicts,error FROM lt_runs WHERE started_at>? ORDER BY started_at DESC LIMIT 25',[cut.run]),
        watchlistStatus(store),store.all('SELECT tbl,key,first_digest,second_digest,detected_at,receipt_id FROM lt_conflicts WHERE detected_at>? ORDER BY detected_at DESC LIMIT 20',[cut.observation])]);
      return json(200,wrap({counts,chain,retention:{...store.retention,cutoffs:cut},payloads:store.payloadRetention,
        collection:env.LT_COLLECTION_AUTHORIZED==='yes'?'authorized':'disabled',watchlist:{coins:watchlist(env),status:coins},runs,conflicts,
        policy:'Payloads sealed with AES-256-GCM (gzip, receipt-bound associated data) and expired after '+store.retention.payloadHours+' hours; provider-derived observations expire after '+store.retention.observationHours+' hours. '+store.retention.basis+' Expired rows are never read, even before maintenance deletes them.'}));
    }
    if(p==='/api/analyses'){
      const kind=q.get('kind');if(kind&&!/^[a-z-]{3,40}$/.test(kind))throw Error('invalid kind');
      const floor=store.cutoffs().observation;
      const rows=kind?await store.all('SELECT seal,kind,method,params,generated_at,receipt_ids FROM lt_analyses WHERE kind=? AND generated_at>? ORDER BY generated_at DESC LIMIT 50',[kind,floor])
        :await store.all('SELECT seal,kind,method,params,generated_at,receipt_ids FROM lt_analyses WHERE generated_at>? ORDER BY generated_at DESC LIMIT 50',[floor]);
      return json(200,{analyses:rows.map(r=>({seal:r.seal,kind:r.kind,method:r.method,params:JSON.parse(r.params),generatedAt:r.generated_at,receipts:JSON.parse(r.receipt_ids).length}))});
    }
    if(p.startsWith('/api/evidence/recompute/'))return json(200,await recompute(store,p.slice(24)));
    if(p==='/api/evidence'){
      if(store)return json(200,{receipts:await store.receipts({limit:Math.min(Number(q.get('limit')??100)||100,300)}),persistent:true,attribution:ATTRIBUTION});
      return json(200,{receipts:ledger?.list()??[],persistent:false,attribution:ATTRIBUTION});
    }
    if(p.startsWith('/api/evidence/')){
      const id=p.slice(14);
      if(!/^[0-9a-f]{24}$/.test(id))throw Error('invalid receipt id');
      let entry=ledger?.get(id)??null;
      if(!entry&&store){
        const r=await store.receipt(id);
        if(!r)return json(404,{error:'receipt not retained'});
        if(!r.payload)return json(200,{receipt:r.receipt,verified:r.verified,payloadBytes:0,payloadExcerpt:null,reason:withhold&&/^payload not retained/.test(r.reason??'')?'payload not retained: only the response hash is kept':r.reason,attribution:ATTRIBUTION});
        entry={receipt:r.receipt,verified:r.verified,payload:r.payload};
      }
      if(!entry)return json(404,{error:'receipt not retained'});
      if(withhold)return json(200,{receipt:entry.receipt,verified:entry.verified,payloadBytes:null,payloadExcerpt:null,reason:readOnly?'payload withheld from read-only identity':'payload withheld in the public build: the hash and its verification are shown instead of provider content',attribution:ATTRIBUTION});
      const text=JSON.stringify(entry.payload,null,1);
      return json(200,{receipt:entry.receipt,verified:entry.verified,payloadBytes:text.length,payloadExcerpt:text.slice(0,120000),truncated:text.length>120000,attribution:ATTRIBUTION});
    }
    throw new HttpError(404,'not found');
  }
  return api;
  }

  return async function handle(request){
    let url;try{url=new URL(request.url);}catch{return json(400,{error:'bad request'});}
    const method=request.method;
    if(!['GET','HEAD','POST'].includes(method))return json(405,{error:'method not allowed'});
    try{
      const auth=await authorize(request);
      if(!auth?.ok)return json(403,{error:'access denied',reason:auth?.reason??'unauthorized'});
      const mode=auth.readOnly===true?'read-only':auth.public===true?'public':'owner';
      if(mode==='read-only'&&!readOnlyAllowed(method,url.pathname))return json(403,{error:'route not permitted for read-only identity'});
      if(mode==='public'&&!publicAllowed(method,url.pathname))return json(method==='GET'||method==='HEAD'?404:405,{error:method==='GET'||method==='HEAD'?'not found':'method not allowed'});
      if(url.pathname.startsWith('/api/')){
        if(!(await rateLimit(request,auth)))return json(429,{error:'rate limit exceeded'});
        return await apiFor(mode)(request,url,auth);
      }
      if(method==='POST')return json(405,{error:'method not allowed'});
      const file=STATIC[url.pathname];
      const a=file?await asset(file):null;
      if(!a)return respond(404,'Not found','text/plain; charset=utf-8');
      return respond(200,a.body,a.type);
    }catch(e){return fail(e);}
  };
}
