// Bounded response parser for server/operator-side read-only clients.
export async function boundedJSON(response,maxBytes=1048576){
  if(!response.ok)throw Error('upstream HTTP '+response.status);
  if(!response.body)throw Error('empty upstream body');
  const reader=response.body.getReader();let size=0;const parts=[];
  try{
    for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>maxBytes){await reader.cancel();throw Error('upstream body limit');}parts.push(value);}
  }finally{reader.releaseLock();}
  const buf=new Uint8Array(size);let offset=0;for(const p of parts){buf.set(p,offset);offset+=p.byteLength;}
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buf));
}
const alphabet='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function publicKey(s){
  if(typeof s!=='string'||s.length<32||s.length>44)return false;
  let n=0n;for(const c of s){const d=alphabet.indexOf(c);if(d<0)return false;n=n*58n+BigInt(d);}
  let bytes=0;while(n>0n){bytes++;n>>=8n;}
  return bytes+(s.match(/^1*/)?.[0].length??0)===32;
}
export function atomic(s){return typeof s==='string'&&/^[1-9][0-9]{0,19}$/.test(s)&&BigInt(s)<=18446744073709551615n;}

export function retryDelay(header,now){
  if(typeof header==='string'&&/^\d+$/.test(header))return Math.max(60000,Math.min(86400000,Number(header)*1000));
  const date=Date.parse(header??'');return Number.isFinite(date)?Math.max(60000,Math.min(86400000,date-now)):60000;
}
