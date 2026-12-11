// Cloudflare Access verification for the Long Tail staging Worker.
//
// Kept separate from edge/observed/access-jwt.mjs, which belongs to the frozen
// RC 09 observed Worker and is not modified. Returns the verified identity:
//   'owner'          an Access user assertion whose email is ACCESS_OWNER_EMAIL
//   'qualification'  an Access service-token assertion whose common_name equals
//                    ACCESS_QUAL_CLIENT_ID (only when that binding is set)
//   null             anything else (fail closed)
// Both require RS256 over the team's published keys, the exact issuer, the
// configured audience, type 'app' and valid exp/iat/nbf.
import {boundedJSON} from '../../src/provider.mjs';

function bytes(segment){
  if(!/^[A-Za-z0-9_-]+$/.test(segment))throw Error('Invalid JWT encoding');
  return Uint8Array.from(atob(segment.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
}
const decode=segment=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes(segment)));
// User assertions carry aud as an array; service-token assertions carry a single string.
const auds=c=>Array.isArray(c?.aud)?c.aud.filter(a=>typeof a==='string'):typeof c?.aud==='string'?[c.aud]:[];
export const QUAL_CLIENT_ID=/^[a-f0-9]{32}\.access$/;

export function longtailAccess({clock=Date.now,fetchImpl=fetch,onReject=()=>{}}={}){
  let cache;
  // onReject receives a reason code and claim names only (plus audience tags on an
  // audience failure): never other claim values, tokens or keys.
  return async (assertion,env)=>{
    let claims;const deny=reason=>{try{onReject({reason,claims:claims?Object.keys(claims).sort():null,
      // Audience tags are public application identifiers (not secrets); they make audience failures diagnosable.
      ...(reason==='audience'&&claims?{aud:auds(claims).filter(a=>/^[a-f0-9]{64}$/.test(a))}:{})});}catch{}return null;};
    try{
      const {ACCESS_TEAM_HOST:host,ACCESS_AUD:audience,ACCESS_OWNER_EMAIL:owner,ACCESS_QUAL_CLIENT_ID:qual}=env;
      if(!/^[a-z0-9][a-z0-9-]{0,62}\.cloudflareaccess\.com$/.test(host??'')||
         !/^[a-f0-9]{64}$/.test(audience??'')||
         !/^[^\s@]+@[^\s@]+$/.test(owner??'')||
         typeof assertion!=='string'||assertion.length>8192)return deny(typeof assertion==='string'?'configuration':'no-assertion');
      const parts=assertion.split('.');
      if(parts.length!==3)return deny('malformed');
      const [header,payload,signature]=parts;
      const {alg,kid}=decode(header);
      claims=decode(payload);const now=clock(),epoch=Math.floor(now/1000);
      if(alg!=='RS256'||!/^[a-zA-Z0-9_-]{1,128}$/.test(kid??'')||
         claims.iss!=='https://'+host||!auds(claims).includes(audience)||claims.type!=='app'||
         !Number.isSafeInteger(claims.exp)||claims.exp<=epoch||
         !Number.isSafeInteger(claims.iat)||claims.iat>epoch||
         (claims.nbf!==undefined&&(!Number.isSafeInteger(claims.nbf)||claims.nbf>epoch)))return deny(alg!=='RS256'?'alg':claims.iss!=='https://'+host?'issuer':!auds(claims).includes(audience)?'audience':claims.type!=='app'?'type':'time');
      let identity=null;
      if(claims.email!==undefined){
        if(claims.email===owner&&typeof claims.sub==='string'&&claims.sub)identity='owner';
      }else if(typeof qual==='string'&&QUAL_CLIENT_ID.test(qual)&&claims.common_name===qual)identity='qualification';
      if(!identity)return deny(claims.email!==undefined?'not-owner':typeof qual==='string'&&QUAL_CLIENT_ID.test(qual)?'not-qualification-token':'service-token-disabled');
      if(cache?.host!==host||cache.expires<=now){
        const url='https://'+host+'/cdn-cgi/access/certs';
        const pending=(async()=>{
          const response=await fetchImpl(url,{redirect:'manual',signal:AbortSignal.timeout(3000)});
          if(response.redirected||(response.url&&response.url!==url))throw Error('Unexpected Access key origin');
          const jwks=await boundedJSON(response,32768);
          if(!Array.isArray(jwks?.keys)||jwks.keys.length>16)throw Error('Invalid Access keys');
          return jwks.keys;
        })();
        cache={host,expires:now+300000,pending,keys:new Map()};
        pending.catch(()=>{if(cache?.pending===pending)cache=undefined;});
      }
      const current=cache;
      const keys=await current.pending;
      if(!current.keys.has(kid)){
        const candidates=keys.filter(key=>key.kid===kid&&key.kty==='RSA'&&(!key.alg||key.alg==='RS256'));
        if(candidates.length!==1)return deny('unknown-key');
        current.keys.set(kid,crypto.subtle.importKey('jwk',candidates[0],
          {name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']));
      }
      const ok=await crypto.subtle.verify('RSASSA-PKCS1-v1_5',await current.keys.get(kid),
        bytes(signature),new TextEncoder().encode(header+'.'+payload));
      return ok?identity:deny('signature');
    }catch{return deny('error');}
  };
}
