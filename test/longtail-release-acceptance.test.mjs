// LT-02-R05 invariant 2: publication acceptance requires a complete,
// unchanged release. Every component is removed and altered in turn; the
// library and the CLI apply one acceptance check and must reject each case
// for the same reasons. The delivered candidate files are compared with the
// qualified bundle itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync,copyFileSync,appendFileSync,chmodSync,symlinkSync,unlinkSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const REPO=join(dirname(fileURLToPath(import.meta.url)),'..');
const MODULE=join(REPO,'scripts/publication-qualify.mjs');
const CLI=join(REPO,'scripts/longtail-publication.mjs');
const GENV={...process.env,GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@example.test',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@example.test',
  GIT_AUTHOR_DATE:'2026-12-01T00:00:00Z',GIT_COMMITTER_DATE:'2026-12-01T00:00:00Z'};
const sh=(cwd,...a)=>execFileSync('git',a,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe'],env:GENV});
function sourceRepo(){
  const dir=mkdtempSync(join(tmpdir(),'lt-accept-src-'));
  sh(dir,'init','-q','-b','main');sh(dir,'config','commit.gpgsign','false');
  const w=(p,t)=>{mkdirSync(join(dir,p,'..'),{recursive:true});writeFileSync(join(dir,p),t);};
  w('package.json',JSON.stringify({name:'fixture',private:true,type:'module'}));
  w('.gitignore','ignored.log\n');
  w('test/fixtures/longtail/pools.json',JSON.stringify({data:[{address:'Qw7ErTyUiPpAsDfGhJkLmNbVcXz98765abcDEFghJKm'}]}));
  w('docs/longtail/publication-review.json',JSON.stringify({format:'aftermarket-longtail-publication-review-v1',media:[],lines:[]}));
  w('src/app.mjs','export const x=1;\n');
  w('test/app.test.mjs',"import test from 'node:test';\ntest('ok',()=>{});\n");
  mkdirSync(join(dir,'scripts'));copyFileSync(join(REPO,'scripts/scan-history.mjs'),join(dir,'scripts/scan-history.mjs'));
  sh(dir,'add','-A');sh(dir,'commit','-q','-m','fixture');
  return dir;
}
const edit=(d,f)=>{const p=join(d,'publication-manifest.json');const j=JSON.parse(readFileSync(p,'utf8'));f(j);writeFileSync(p,JSON.stringify(j,null,1)+'\n');};
const C=d=>join(d,'candidate');

// [name, alteration of a copy of the genuine release, expected reason]
const CASES=[
  // the release directory
  ['unexpected entry in the release',d=>writeFileSync(join(d,'notes.txt'),'x'),/unexpected entry: notes\.txt/],
  ['INCOMPLETE marker',d=>writeFileSync(join(d,'INCOMPLETE'),'x'),/INCOMPLETE/],
  // the test record
  ['TAP removed',d=>unlinkSync(join(d,'publication-tests.tap')),/missing publication-tests\.tap/],
  ['TAP emptied',d=>writeFileSync(join(d,'publication-tests.tap'),''),/test record/],
  ['TAP altered',d=>appendFileSync(join(d,'publication-tests.tap'),'not ok 2 - injected\n'),/test record sha256/],
  ['TAP replaced by a directory',d=>{unlinkSync(join(d,'publication-tests.tap'));mkdirSync(join(d,'publication-tests.tap'));},/publication-tests\.tap is not a regular file/],
  ['TAP digest rewritten to match a failing record',d=>{const t='ok 1 - ok\nnot ok 2 - x\n# tests 2\n# pass 1\n# fail 1\n';writeFileSync(join(d,'publication-tests.tap'),t);
    edit(d,j=>{j.release.tapSha256=require_sha(t);});},/test record (does not show|counts)/],
  // the manifest
  ['manifest removed',d=>unlinkSync(join(d,'publication-manifest.json')),/missing publication-manifest\.json/],
  ['manifest unreadable',d=>writeFileSync(join(d,'publication-manifest.json'),'{'),/manifest unreadable/],
  ['verdict not qualified',d=>edit(d,j=>{j.verdict='NOT qualified';}),/verdict/],
  ['publication not recorded',d=>edit(d,j=>{j.artifact.published=false;}),/publication/],
  ['qualification result false',d=>edit(d,j=>{j.independentArtifactQualification.qualified=false;}),/qualification result/],
  ['failing test counts',d=>edit(d,j=>{j.independentArtifactQualification.tests.fail=1;}),/qualification result/],
  ['TAP digest missing',d=>edit(d,j=>{delete j.release.tapSha256;}),/test record sha256/],
  ['layout altered',d=>edit(d,j=>{j.release.layout=['candidate'];}),/layout/],
  ['candidate head rewritten',d=>edit(d,j=>{j.candidate.head='0'.repeat(40);}),/head/],
  ['candidate tree rewritten',d=>edit(d,j=>{j.candidate.tree='0'.repeat(40);}),/tree/],
  ['bundle digest rewritten',d=>edit(d,j=>{j.artifact.sha256='0'.repeat(64);}),/bundle sha256/],
  // the bundle
  ['bundle removed',d=>unlinkSync(join(d,'candidate.bundle')),/missing candidate\.bundle/],
  ['bundle altered',d=>appendFileSync(join(d,'candidate.bundle'),'x'),/bundle sha256/],
  ['bundle truncated with a matching digest',d=>{const p=join(d,'candidate.bundle');writeFileSync(p,readFileSync(p).subarray(0,200));edit(d,j=>{j.artifact.sha256=require_sha(readFileSync(p));});},/bundle (is not a valid|does not contain)/],
  // the delivered candidate
  ['candidate removed',d=>rmSync(C(d),{recursive:true}),/missing candidate/],
  ['tracked file modified',d=>appendFileSync(join(C(d),'src/app.mjs'),'// changed\n'),/modified: src\/app\.mjs/],
  ['tracked file modified and staged',d=>{appendFileSync(join(C(d),'src/app.mjs'),'// changed\n');sh(C(d),'add','src/app.mjs');},/modified: src\/app\.mjs/],
  ['tracked file removed',d=>unlinkSync(join(C(d),'src/app.mjs')),/missing: src\/app\.mjs/],
  ['untracked file added',d=>writeFileSync(join(C(d),'src/extra.mjs'),'x'),/untracked: src\/extra\.mjs/],
  ['ignored file added',d=>writeFileSync(join(C(d),'ignored.log'),'x'),/untracked: ignored\.log/],
  ['mode changed',d=>chmodSync(join(C(d),'src/app.mjs'),0o755),/mode: src\/app\.mjs/],
  ['file replaced by a symlink',d=>{unlinkSync(join(C(d),'src/app.mjs'));symlinkSync('../package.json',join(C(d),'src/app.mjs'));},/(modified|mode): src\/app\.mjs/],
  ['candidate committed further',d=>sh(C(d),'-c','user.name=t','-c','user.email=t@example.test','commit','-q','--allow-empty','-m','later'),/head/],
  ['extra branch',d=>sh(C(d),'branch','extra'),/refs/],
  ['remote added',d=>sh(C(d),'remote','add','origin','https://example.invalid/x.git'),/remote/],
  ['index changed without the working tree',d=>sh(C(d),'rm','-q','--cached','src/app.mjs'),/index differs/],
  ['nested repository inside the candidate',d=>{mkdirSync(join(C(d),'src/.git'));writeFileSync(join(C(d),'src/.git/HEAD'),'x');},/untracked: src\/\.git\/HEAD/],
  ['empty directory added',d=>mkdirSync(join(C(d),'empty')),/untracked: empty\//],
  ['git hook added',d=>{writeFileSync(join(C(d),'.git/hooks/post-checkout'),'#!/bin/sh\n');chmodSync(join(C(d),'.git/hooks/post-checkout'),0o755);},/hook present: post-checkout/],
  ['git configuration altered',d=>sh(C(d),'config','core.fsmonitor','./x'),/unexpected setting: core\.fsmonitor/],
  ['git attributes override',d=>writeFileSync(join(C(d),'.git/info/attributes'),'* filter=x\n'),/info\/attributes/],
  ['candidate is not a repository',d=>rmSync(join(C(d),'.git'),{recursive:true,force:true}),/not a git repository|head/]
];
import {createHash} from 'node:crypto';
function require_sha(b){return createHash('sha256').update(b).digest('hex');}

test('R05-2 reproduction: a release without its test record, or with a modified candidate file, is rejected',async()=>{
  const {qualifyPublication,checkRelease}=await import(MODULE);
  const src=sourceRepo();const p=mkdtempSync(join(tmpdir(),'lt-accept-out-'));const out=join(p,'release');
  try{
    qualifyPublication({root:src,out});
    assert.equal(checkRelease(out).accepted,true,checkRelease(out).reasons.join('; '));
    const a=join(p,'no-tap');execFileSync('cp',['-a',out,a]);unlinkSync(join(a,'publication-tests.tap'));
    const noTap=checkRelease(a).accepted;
    const b=join(p,'modified');execFileSync('cp',['-a',out,b]);appendFileSync(join(b,'candidate','src/app.mjs'),'// changed\n');
    const mod=checkRelease(b).accepted;
    assert.deepEqual({noTap,mod},{noTap:false,mod:false},'accepted on the reviewed candidate: '+JSON.stringify({noTap,mod}));
  }finally{rmSync(src,{recursive:true,force:true});rmSync(p,{recursive:true,force:true});}
});

test('R05-2 checking a hostile release never executes code from it',async()=>{
  const {qualifyPublication,checkRelease}=await import(MODULE);
  const src=sourceRepo();const p=mkdtempSync(join(tmpdir(),'lt-accept-out-'));const out=join(p,'release');
  try{
    qualifyPublication({root:src,out});
    const marker=join(p,'executed');
    const hook=join(p,'hook.sh');writeFileSync(hook,'#!/bin/sh\ntouch '+JSON.stringify(marker)+'\n');chmodSync(hook,0o755);
    const d=join(p,'hostile');execFileSync('cp',['-a',out,d]);
    // Every configuration hook git could consult while inspecting a repository.
    for(const [k,v] of [['core.fsmonitor',hook],['core.hooksPath',dirname(hook)],['filter.x.clean',hook],['filter.x.smudge',hook],['diff.external',hook],['core.pager',hook]])sh(C(d),'config',k,v);
    writeFileSync(join(C(d),'.git/info/attributes'),'* filter=x diff=x\n');
    for(const h of ['post-checkout','post-index-change','reference-transaction'])copyFileSync(hook,join(C(d),'.git/hooks',h));
    appendFileSync(join(C(d),'src/app.mjs'),'// changed\n');// so a status refresh would consult the filter
    const r=checkRelease(d);
    assert.equal(r.accepted,false);
    const s2=spawnSync(process.execPath,[CLI,'verify',d],{cwd:src,encoding:'utf8',env:{PATH:process.env.PATH,HOME:process.env.HOME,TZ:'UTC'}});
    assert.equal(s2.status,1);
    assert.equal(readdirSync(p).includes('executed'),false,'a hook or filter from the release was executed');
  }finally{rmSync(src,{recursive:true,force:true});rmSync(p,{recursive:true,force:true});}
});

test('R05-2 every release component removed or altered is rejected identically by the library and the CLI',async()=>{
  const {qualifyPublication,checkRelease}=await import(MODULE);
  const src=sourceRepo();const p=mkdtempSync(join(tmpdir(),'lt-accept-out-'));const out=join(p,'release');
  try{
    qualifyPublication({root:src,out});
    assert.deepEqual(checkRelease(out).reasons,[]);
    let i=0;
    for(const [name,alter,reason] of CASES){
      const d=join(p,'case-'+(i++));execFileSync('cp',['-a',out,d]);alter(d);
      const lib=checkRelease(d);
      assert.equal(lib.accepted,false,name+' accepted');
      assert.match(lib.reasons.join('; '),reason,name+': '+lib.reasons.join('; '));
      const r=spawnSync(process.execPath,[CLI,'verify',d],{cwd:src,encoding:'utf8',env:{PATH:process.env.PATH,HOME:process.env.HOME,TZ:'UTC'}});
      assert.equal(r.status,1,name+': CLI exit');
      const m=JSON.parse(r.stdout);
      assert.deepEqual(m.release.reasons,lib.reasons,name+': same reasons from the CLI');
      assert.match(m.verdict,/NOT qualified/);
      rmSync(d,{recursive:true,force:true});
    }
    // The genuine release is untouched by all of this and still passes both.
    assert.deepEqual(checkRelease(out).reasons,[]);
    const {verifyRelease}=await import(MODULE);
    const lib=verifyRelease(out,{root:src});
    const cli=spawnSync(process.execPath,[CLI,'verify',out],{cwd:src,encoding:'utf8',env:{PATH:process.env.PATH,HOME:process.env.HOME,TZ:'UTC'}});
    assert.equal(cli.status,0,cli.stdout.slice(-400));
    assert.equal(lib.verdict,JSON.parse(cli.stdout).verdict);assert.equal(lib.accepted,true);
    assert.match(lib.verdict,/release independently qualified/);
  }finally{rmSync(src,{recursive:true,force:true});rmSync(p,{recursive:true,force:true});}
});
