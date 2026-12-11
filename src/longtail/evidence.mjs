// Evidence ledger: every provider response that feeds a calculation is kept
// with its receipt (resource, timing, byte count, SHA-256). Analyses cite
// receipt ids so any number on screen can be traced to its provider payload.
import {createHash} from 'node:crypto';
import {fingerprint} from '../intelligence.mjs';

// journal: optional function receiving each receipt (the Node server appends
// receipts to a file; the Worker persists them to D1 instead).
export function createLedger({capacity=400,journal=null}={}){
  const receipts=new Map();
  return {
    record(receipt,data){
      receipts.set(receipt.id,{receipt,data});
      while(receipts.size>capacity)receipts.delete(receipts.keys().next().value);
      if(journal)journal(receipt);
    },
    list:()=>[...receipts.values()].map(r=>r.receipt).reverse(),
    get(id){
      const entry=receipts.get(id);
      if(!entry)return null;
      return {receipt:entry.receipt,verified:fingerprintBody(entry.data)===entry.receipt.sha256,payload:entry.data};
    },
    size:()=>receipts.size
  };
}
const fingerprintBody=data=>createHash('sha256').update(JSON.stringify(data)).digest('hex');

// Seal an analysis: canonical SHA-256 over method, inputs and results, with the
// receipts it depends on. Recomputing the seal detects any later alteration.
export function seal(kind,method,body,receipts){
  const sources=[...new Map(receipts.map(r=>[r.id,r])).values()].map(r=>({id:r.id,resource:r.resource,sha256:r.sha256,receivedAt:r.receivedAt,cache:r.cache}));
  const core={kind,method,body,sources:sources.map(s=>s.sha256)};
  return {kind,method,generatedAt:new Date().toISOString(),dataClass:'observed',...body,sources,seal:fingerprint(core)};
}
