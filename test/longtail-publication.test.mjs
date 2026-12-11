// LT-02-R01 R8: publication safety. A throwaway repository with constructed
// restricted material (no provider data) proves that the candidate build
// removes restricted paths from every commit, redacts live values embedded in
// older blobs of retained files, and that the scan covers the whole reachable
// history, documentation included.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {harvest,scan,buildCandidate,candidates,excludedPath,PUBLICATION_EXCLUDE,PUBLIC_CONSTANTS,REDACTION} from '../scripts/publication-lib.mjs';

// Constructed values in the shape of live observations (not real data).
const POOL='Zx9QwErTyUiPpAsDfGhJkLmNbVcXz7654321abcDEFgh';
const PRICE='123.4567891';
const SEAL='ab'.repeat(32);
const sh=(cwd,...a)=>execFileSync('git',a,{cwd,encoding:'utf8',env:{...process.env,GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@example.test',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@example.test'}});
function repo(){
  const dir=mkdtempSync(join(tmpdir(),'lt-pub-src-'));
  sh(dir,'init','-q','-b','main');sh(dir,'config','commit.gpgsign','false');
  const w=(p,t)=>{mkdirSync(join(dir,p,'..'),{recursive:true});writeFileSync(join(dir,p),t);};
  w('test/fixtures/longtail/pools.json',JSON.stringify({data:[{address:POOL,price:Number(PRICE)}]}));
  w('docs/longtail/evidence/LT-02/manifest.json',JSON.stringify({seal:SEAL}));
  w('src/app.mjs','export const POOL_FALLBACK=\''+POOL+'\';\n');
  w('docs/notes.md','Observed reference '+PRICE+' and seal '+SEAL+'.\n');
  w('src/constants.mjs','export const WSOL=\'So11111111111111111111111111111111111111112\';\n');
  sh(dir,'add','-A');sh(dir,'commit','-q','-m','one');
  w('src/app.mjs','export const POOL_FALLBACK=null;\n');w('docs/notes.md','Observed values are kept in restricted evidence only.\n');
  sh(dir,'add','-A');sh(dir,'commit','-q','-m','two');
  sh(dir,'branch','side');
  return dir;
}

test('R8 harvest covers every version of restricted material and never treats named public constants as live values',()=>{
  const dir=repo();
  try{
    const h=harvest(dir);
    assert.equal(h.tokens.get(POOL),'solana-address');assert.equal(h.tokens.get(PRICE),'observed-decimal');assert.equal(h.tokens.get(SEAL),'hash-64');
    assert.ok(!h.tokens.has('So11111111111111111111111111111111111111112'));
    assert.ok(Object.values(PUBLIC_CONSTANTS).every(v=>typeof v==='string'&&v.length>5),'every allowed constant is named');
    assert.deepEqual(candidates('x 1.23 4.5678901 '+'0'.repeat(64)).map(c=>c[1]),['4.5678901']);
    for(const p of PUBLICATION_EXCLUDE)assert.equal(excludedPath(p.endsWith('/')?p+'x.json':p),true,p);
    assert.equal(excludedPath('test/longtail-remediation.test.mjs'),false);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('R8 the private history is scanned in full: older blobs and documentation are found',()=>{
  const dir=repo();
  try{
    const h=harvest(dir);
    const f=scan(dir,h.tokens,{allowExcluded:true}).findings;
    const paths=new Set(f.map(x=>x.path));
    assert.ok(paths.has('src/app.mjs'),'value removed from HEAD but still in history');
    assert.ok(paths.has('docs/notes.md'),'documentation is scanned');
    assert.ok(f.every(x=>x.fingerprint&&!JSON.stringify(x).includes(POOL)),'findings never print the value');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('R8 the candidate build removes restricted paths from all commits and redacts embedded values; its full scan is clean',()=>{
  const src=repo(),out=join(mkdtempSync(join(tmpdir(),'lt-pub-out-')),'candidate');
  try{
    const h=harvest(src);
    const built=buildCandidate(src,out,h.tokens);
    assert.deepEqual(built.redactedPaths.sort(),['docs/notes.md','src/app.mjs']);
    assert.equal(sh(out,'remote').trim(),'','no remote is configured');
    // LT-02-R02: the candidate is pinned to the exact source commit on a single branch; other branches are not carried.
    assert.deepEqual(sh(out,'for-each-ref','--format=%(refname:short)').trim().split('\n'),['publication'],'exactly one rewritten branch');
    const s=scan(out,h.tokens);
    assert.equal(s.findings.length,0,JSON.stringify(s.findings));
    const all=sh(out,'log','--all','-p');
    for(const v of [POOL,PRICE,SEAL])assert.ok(!all.includes(v));
    assert.ok(all.includes(REDACTION));
    assert.ok(all.includes('So11111111111111111111111111111111111111112'),'public constants are kept');
    assert.ok(!sh(out,'log','--all','--name-only','--format=').split('\n').some(p=>excludedPath(p)));
    assert.equal(sh(src,'log','--all','-p').includes(POOL),true,'the private source is never modified');
  }finally{rmSync(src,{recursive:true,force:true});rmSync(join(out,'..'),{recursive:true,force:true});}
});
