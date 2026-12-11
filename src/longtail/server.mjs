// AFTERMARKET Long Tail research server (Node). Serves the analytical terminal
// and the shared JSON API (router.mjs) backed by live CoinGecko Pro
// observations and, when configured, the persistent local store. The provider
// credential stays in this process; browser responses never contain it.
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {appendFileSync,mkdirSync} from 'node:fs';
import {join,extname,normalize,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {timingSafeEqual,createHash} from 'node:crypto';
import {createClient} from './coingecko.mjs';
import {createLedger} from './evidence.mjs';
import {createRouter,SECURITY_HEADERS,STATIC,TYPES} from './router.mjs';

export {SECURITY_HEADERS};
const ROOT=fileURLToPath(new URL('../../',import.meta.url));
const sameSecret=(a,b)=>{const x=createHash('sha256').update(String(a)).digest(),y=createHash('sha256').update(String(b)).digest();return timingSafeEqual(x,y);};

export async function readAsset(file){
  if(!Object.values(STATIC).includes(file))return null;
  const path=normalize(join(ROOT,file));
  if(!path.startsWith(ROOT))return null;
  const type=TYPES[extname(path)];
  return {body:await readFile(path,'utf8'),type};
}

// Node adapter: IncomingMessage -> Request, Response -> ServerResponse.
export function nodeHandler(router){
  return async(req,res)=>{
    let response;
    try{
      const chunks=[];let size=0;
      for await(const c of req){size+=c.length;if(size>65536)throw Error('body too large');chunks.push(c);}
      const headers=new Headers();for(const [k,v] of Object.entries(req.headers))if(typeof v==='string')headers.set(k,v);
      response=await router(new Request(new URL(req.url,'http://'+(req.headers.host??'localhost')),{method:req.method,headers,body:['GET','HEAD'].includes(req.method)||!chunks.length?undefined:Buffer.concat(chunks)}));
    }catch{response=new Response('{"error":"bad request"}',{status:400,headers:{...SECURITY_HEADERS,'Content-Type':'application/json; charset=utf-8'}});}
    res.writeHead(response.status,Object.fromEntries(response.headers));
    res.end(req.method==='HEAD'?undefined:Buffer.from(await response.arrayBuffer()));
  };
}

// Backwards-compatible factory used by the LT-01 tests: a router over an
// in-memory ledger and a live client, as a Node request handler.
export function createApp({client,ledger,store=null,secret=process.env.CG_API_KEY,env={}}={}){
  return nodeHandler(createRouter({client,ledger,store,secrets:[secret],asset:readAsset,env}));
}

export async function start({env=process.env,port=Number(env.LT_PORT??4180),host=env.LT_HOST??'127.0.0.1',store=null}={}){
  const journal=env.LT_EVIDENCE_JOURNAL?(mkdirSync(dirname(env.LT_EVIDENCE_JOURNAL),{recursive:true}),r=>appendFileSync(env.LT_EVIDENCE_JOURNAL,JSON.stringify(r)+'\n')):null;
  const ledger=createLedger({journal});
  let client=null;
  try{client=createClient({env,ledger});}catch(e){if(!env.LT_ALLOW_NO_PROVIDER)throw e;}
  // Local admin endpoints are disabled unless LT_ADMIN_TOKEN is set; the token
  // travels in the x-longtail-token header and is compared in constant time.
  const isAdmin=async request=>!!env.LT_ADMIN_TOKEN&&env.LT_ADMIN_TOKEN.length>=24&&sameSecret(request.headers.get('x-longtail-token')??'',env.LT_ADMIN_TOKEN);
  const router=createRouter({client,ledger,store,secrets:[env.CG_API_KEY,env.LT_ADMIN_TOKEN,env.LT_PAYLOAD_KEY],isAdmin,asset:readAsset,env,origin:'local'});
  const server=createServer(nodeHandler(router));
  return new Promise(resolve=>server.listen(port,host,()=>resolve({server,client,ledger,store,url:'http://'+host+':'+server.address().port})));
}
