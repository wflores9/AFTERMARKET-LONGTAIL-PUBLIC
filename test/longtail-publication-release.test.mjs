// LT-02-R04 final defect closure: atomic publication.
// The candidate directory, its bundle and the qualification manifest are
// released through one atomic rename. A run killed immediately before, during
// or after publication leaves either nothing at the output path (and a retry
// succeeds) or a complete release that passes the release check. Incomplete
// material is never accepted as a qualified release.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync,readFileSync,readdirSync,copyFileSync,renameSync,appendFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,basename} from 'node:path';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const REPO=join(dirname(fileURLToPath(import.meta.url)),'..');
const MODULE=join(REPO,'scripts/publication-qualify.mjs');
const CLI=join(REPO,'scripts/longtail-publication.mjs');
const GENV={...process.env,GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@example.test',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@example.test',
  GIT_AUTHOR_DATE:'2026-12-01T00:00:00Z',GIT_COMMITTER_DATE:'2026-12-01T00:00:00Z'};
const sh=(cwd,...a)=>execFileSync('git',a,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe'],env:GENV});
// Constructed source repository (no provider data).
function sourceRepo(){
  const dir=mkdtempSync(join(tmpdir(),'lt-release-src-'));
  sh(dir,'init','-q','-b','main');sh(dir,'config','commit.gpgsign','false');
  const w=(p,t)=>{mkdirSync(join(dir,p,'..'),{recursive:true});writeFileSync(join(dir,p),t);};
  w('package.json',JSON.stringify({name:'fixture',private:true,type:'module'}));
  w('test/fixtures/longtail/pools.json',JSON.stringify({data:[{address:'Qw7ErTyUiPpAsDfGhJkLmNbVcXz98765abcDEFghJKm'}]}));
  w('docs/longtail/publication-review.json',JSON.stringify({format:'aftermarket-longtail-publication-review-v1',media:[],lines:[]}));
  w('src/app.mjs','export const x=1;\n');
  w('test/app.test.mjs',"import test from 'node:test';\ntest('ok',()=>{});\n");
  mkdirSync(join(dir,'scripts'));copyFileSync(join(REPO,'scripts/scan-history.mjs'),join(dir,'scripts/scan-history.mjs'));
  sh(dir,'add','-A');sh(dir,'commit','-q','-m','fixture');
  return dir;
}
const outDir=()=>{const p=mkdtempSync(join(tmpdir(),'lt-release-out-'));return {parent:p,out:join(p,'release')};};
const atPath=(parent,out)=>readdirSync(parent).filter(n=>n.startsWith(basename(out)));

// Run a qualification in a child process that kills itself (SIGKILL: no
// cleanup of any kind) at a chosen point: just before publication, or
// immediately before or after the n-th rename the publisher performs.
async function interrupted(src,out,point){
  const script=join(dirname(out),'child-'+point.replace(/\W/g,'_')+'.mjs');
  writeFileSync(script,`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const point=${JSON.stringify(point)};const real=fs.renameSync;let n=0;
fs.renameSync=(a,b)=>{const i=n++;if(point==='rename'+i+'-before')process.kill(process.pid,'SIGKILL');real(a,b);if(point==='rename'+i+'-after')process.kill(process.pid,'SIGKILL');};
syncBuiltinESMExports();
const {qualifyPublication}=await import(${JSON.stringify(MODULE)});
qualifyPublication({root:${JSON.stringify(src)},out:${JSON.stringify(out)},hooks:point==='before-publication'?{beforePublish:()=>process.kill(process.pid,'SIGKILL')}:{}});
`);
  const child=spawn(process.execPath,[script],{stdio:'ignore'});
  const r=await new Promise(res=>child.on('exit',(code,sig)=>res({code,sig})));
  rmSync(script,{force:true});
  return r;
}

const POINTS=['before-publication','rename0-before','rename0-after','rename1-before','rename1-after'];

test('R04-2 reproduction and invariant: interruption before, during or after publication leaves nothing or a complete release; retry works',async()=>{
  const src=sourceRepo();const runs=[];
  try{
    // Phase 1 (the exact interruption): kill at each point and inspect the output path.
    for(const point of POINTS){
      const r={point,...outDir()};runs.push(r);
      await interrupted(src,r.out,point);
      assert.equal(existsSync(r.out)&&!(existsSync(join(r.out,'candidate.bundle'))&&existsSync(join(r.out,'publication-manifest.json'))),false,
        point+': incomplete final output at the output path (candidate directory without its bundle and manifest)');
      assert.equal(existsSync(r.out+'.bundle'),false,point+': no bundle outside the release');
    }
    // Phase 2 (recovery): a complete release is accepted; otherwise a retry succeeds.
    const {checkRelease,qualifyPublication}=await import(MODULE);
    for(const {point,parent,out} of runs){
      if(existsSync(out)){
        const c=checkRelease(out);assert.equal(c.accepted,true,point+': '+c.reasons.join('; '));
      }else{
        const m=qualifyPublication({root:src,out});
        assert.match(m.verdict,/^sanitized/,point+': retry');
        assert.equal(checkRelease(out).accepted,true,point+': retried release accepted');
      }
      assert.deepEqual(atPath(parent,out),[basename(out)],point+': only the release remains after recovery');
    }
  }finally{rmSync(src,{recursive:true,force:true});for(const r of runs)rmSync(r.parent,{recursive:true,force:true});}
});

test('R04-2 the release holds the candidate, bundle and manifest, and appears in one step',async()=>{
  const {qualifyPublication,checkRelease}=await import(MODULE);
  const src=sourceRepo();const {parent,out}=outDir();
  try{
    let seen=null;
    const m=qualifyPublication({root:src,out,hooks:{beforePublish:({stage})=>{seen={out:existsSync(out),stage:readdirSync(stage).sort()};}}});
    assert.match(m.verdict,/^sanitized/);
    assert.deepEqual(seen,{out:false,stage:['candidate','candidate.bundle','publication-manifest.json','publication-tests.tap']},
      'complete and unmarked in staging, nothing at the output path, immediately before the release');
    assert.deepEqual(readdirSync(out).sort(),['candidate','candidate.bundle','publication-manifest.json','publication-tests.tap']);
    const inside=JSON.parse(readFileSync(join(out,'publication-manifest.json'),'utf8'));
    assert.equal(inside.candidate.head,m.candidate.head);assert.equal(inside.artifact.sha256,m.artifact.sha256);
    assert.deepEqual(m.outputs,{release:true,staging:false});
    assert.equal(checkRelease(out).accepted,true);
    assert.throws(()=>qualifyPublication({root:src,out}),/already exists/,'a release is never overwritten');
  }finally{rmSync(src,{recursive:true,force:true});rmSync(parent,{recursive:true,force:true});}
});

test('R04-2 incomplete or altered artifacts are never accepted as qualified releases',async()=>{
  const {qualifyPublication,checkRelease}=await import(MODULE);
  const src=sourceRepo();const {parent,out}=outDir();
  try{
    qualifyPublication({root:src,out});
    const copy=name=>{const d=join(parent,name);execFileSync('cp',['-a',out,d]);return d;};
    const cases=[
      ['staging name',()=>copy(basename(out)+'.incomplete-1-deadbeef'),/staging/],
      ['INCOMPLETE marker',()=>{const d=copy('marked');writeFileSync(join(d,'INCOMPLETE'),'x');return d;},/INCOMPLETE/],
      ['bundle missing',()=>{const d=copy('nobundle');rmSync(join(d,'candidate.bundle'));return d;},/candidate\.bundle/],
      ['candidate missing',()=>{const d=copy('nocand');rmSync(join(d,'candidate'),{recursive:true});return d;},/candidate/],
      ['manifest missing',()=>{const d=copy('nomanifest');rmSync(join(d,'publication-manifest.json'));return d;},/manifest/],
      ['not qualified verdict',()=>{const d=copy('notq');const p=join(d,'publication-manifest.json');const j=JSON.parse(readFileSync(p,'utf8'));j.verdict='NOT qualified';writeFileSync(p,JSON.stringify(j));return d;},/verdict/],
      ['bundle altered',()=>{const d=copy('altered');appendFileSync(join(d,'candidate.bundle'),'x');return d;},/sha256/],
      ['candidate moved',()=>{const d=copy('moved');sh(join(d,'candidate'),'-c','user.name=t','-c','user.email=t@example.test','commit','-q','--allow-empty','-m','later');return d;},/head/],
      ['legacy two-path layout',()=>{const d=join(parent,'legacy');execFileSync('cp',['-a',join(out,'candidate'),d]);copyFileSync(join(out,'candidate.bundle'),d+'.bundle');return d;},/manifest/]
    ];
    for(const [name,make,reason] of cases){
      const d=make();const c=checkRelease(d);
      assert.equal(c.accepted,false,name);assert.match(c.reasons.join('; '),reason,name);
      // The CLI release check refuses it as well.
      const r=spawnSync(process.execPath,[CLI,'verify',d],{cwd:src,encoding:'utf8',env:{PATH:process.env.PATH,HOME:process.env.HOME,TZ:'UTC'}});
      assert.notEqual(r.status,0,name+': verify refuses');
    }
    // A bundle inside a staging directory is refused outright.
    const st=join(parent,basename(out)+'.incomplete-2-cafebabe');mkdirSync(st);copyFileSync(join(out,'candidate.bundle'),join(st,'candidate.bundle'));
    const r=spawnSync(process.execPath,[CLI,'verify',join(st,'candidate.bundle')],{cwd:src,encoding:'utf8',env:{PATH:process.env.PATH,HOME:process.env.HOME,TZ:'UTC'}});
    assert.notEqual(r.status,0);assert.match(r.stderr+r.stdout,/staging/);
    // The genuine release passes the CLI release check.
    const ok=spawnSync(process.execPath,[CLI,'verify',out],{cwd:src,encoding:'utf8',env:{PATH:process.env.PATH,HOME:process.env.HOME,TZ:'UTC'}});
    assert.equal(ok.status,0,ok.stdout.slice(-400));assert.match(ok.stdout,/release independently qualified/);
  }finally{rmSync(src,{recursive:true,force:true});rmSync(parent,{recursive:true,force:true});}
});
