// LT-02-R03 targeted integrity closure: publication failure containment.
// A failed qualification must never leave a candidate directory or bundle at
// the requested output paths. The first two tests drive the CLI only, so they
// reproduce the defect against the pre-R03 implementation unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync,readFileSync,readdirSync,copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,basename} from 'node:path';
import {execFileSync,spawnSync,spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const REPO=join(dirname(fileURLToPath(import.meta.url)),'..');
const CLI=join(REPO,'scripts/longtail-publication.mjs');
const GENV={...process.env,GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@example.test',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@example.test',
  GIT_AUTHOR_DATE:'2026-12-01T00:00:00Z',GIT_COMMITTER_DATE:'2026-12-01T00:00:00Z'};
const sh=(cwd,...a)=>execFileSync('git',a,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe'],env:GENV});
const LEDGER=JSON.stringify({format:'aftermarket-longtail-publication-review-v1',media:[],lines:[]});
// A small source repository with restricted material, a review ledger, the
// credential scanner and a test suite (constructed content, no provider data).
function sourceRepo({testBody="import test from 'node:test';\ntest('ok',()=>{});\n",devDependencies={}}={}){
  const dir=mkdtempSync(join(tmpdir(),'lt-stage-src-'));
  sh(dir,'init','-q','-b','main');sh(dir,'config','commit.gpgsign','false');
  const w=(p,t)=>{mkdirSync(join(dir,p,'..'),{recursive:true});writeFileSync(join(dir,p),t);};
  w('package.json',JSON.stringify({name:'fixture',private:true,type:'module',devDependencies}));
  w('test/fixtures/longtail/pools.json',JSON.stringify({data:[{address:'Qw7ErTyUiPpAsDfGhJkLmNbVcXz98765abcDEFghJKm'}]}));
  w('docs/longtail/publication-review.json',LEDGER);
  w('src/app.mjs','export const x=1;\n');
  w('test/app.test.mjs',testBody);
  mkdirSync(join(dir,'scripts'));copyFileSync(join(REPO,'scripts/scan-history.mjs'),join(dir,'scripts/scan-history.mjs'));
  sh(dir,'add','-A');sh(dir,'commit','-q','-m','fixture');
  return dir;
}
const outPath=()=>{const d=mkdtempSync(join(tmpdir(),'lt-stage-out-'));return {parent:d,out:join(d,'candidate'),evidence:join(d,'evidence')};};
const leftovers=(parent,out)=>readdirSync(parent).filter(n=>n.startsWith(basename(out)));
const cli=(cwd,...args)=>spawnSync(process.execPath,[CLI,...args],{cwd,encoding:'utf8',env:{PATH:process.env.PATH,HOME:process.env.HOME,TZ:'UTC'}});

// ══ Reproduction (CLI) ══════════════════════════════════════════════════════
test('R03-2 reproduction: unavailable test dependencies leave no candidate directory or bundle',()=>{
  const src=sourceRepo({testBody:"import test from 'node:test';\nimport 'lt-missing-dependency';\ntest('ok',()=>{});\n",devDependencies:{'lt-missing-dependency':'1.0.0'}});
  const {parent,out,evidence}=outPath();
  try{
    const r=cli(src,'qualify',out,'--evidence',evidence);
    assert.notEqual(r.status,0,'qualification fails');
    assert.equal(existsSync(out),false,'no candidate directory at the output path');
    assert.equal(existsSync(out+'.bundle'),false,'no bundle at the output path');
    assert.deepEqual(leftovers(parent,out),[],'no staging left behind');
    const m=JSON.parse(readFileSync(join(evidence,'publication-manifest.json'),'utf8'));
    assert.equal(m.verdict,'NOT qualified');assert.equal(m.artifact.published,false);
    assert.match(m.failure.reason,/test dependencies unavailable \(lt-missing-dependency\)/);
  }finally{rmSync(src,{recursive:true,force:true});rmSync(parent,{recursive:true,force:true});}
});

test('R03-2 reproduction: a failing verification test suite leaves no candidate directory or bundle',()=>{
  const src=sourceRepo({testBody:"import test from 'node:test';\nimport assert from 'node:assert';\ntest('fails',()=>assert.equal(1,2));\n"});
  const {parent,out,evidence}=outPath();
  try{
    const r=cli(src,'qualify',out,'--evidence',evidence);
    assert.notEqual(r.status,0);
    assert.equal(existsSync(out),false);assert.equal(existsSync(out+'.bundle'),false);
    assert.deepEqual(leftovers(parent,out),[]);
    const m=JSON.parse(readFileSync(join(evidence,'publication-manifest.json'),'utf8'));
    assert.equal(m.verdict,'NOT qualified');assert.equal(m.independentArtifactQualification.tests.fail,1);
  }finally{rmSync(src,{recursive:true,force:true});rmSync(parent,{recursive:true,force:true});}
});

// ══ Staged qualification ════════════════════════════════════════════════════
const Q=await import('../scripts/publication-qualify.mjs');

test('R03-2 a successful qualification publishes the release only after verification, with no staging left',()=>{
  const src=sourceRepo();const {parent,out,evidence}=outPath();
  try{
    let seen=null;
    const m=Q.qualifyPublication({root:src,out,evidence,hooks:{beforePublish:()=>{seen={out:existsSync(out),bundle:existsSync(out+'.bundle'),staging:leftovers(parent,out).length};}}});
    assert.match(m.verdict,/^sanitized/);
    assert.deepEqual(seen,{out:false,bundle:false,staging:1},'nothing is at the output paths until verification has passed');
    assert.deepEqual(m.outputs,{release:true,staging:false});
    assert.deepEqual(leftovers(parent,out).sort(),[basename(out)]);
    assert.equal(sh(join(out,'candidate'),'rev-parse','HEAD').trim(),m.candidate.head);
    assert.match(m.reproducibility.sourceTree,/deterministic/);assert.match(m.reproducibility.bundle,/environment-specific/);
  }finally{rmSync(src,{recursive:true,force:true});rmSync(parent,{recursive:true,force:true});}
});

test('R03-2 interrupted builds, scanner failures, verification failures and publish failures leave no outputs',()=>{
  const src=sourceRepo();
  const failing=join(src,'..',basename(src)+'-scanner.mjs');writeFileSync(failing,"process.stderr.write('scanner unavailable');process.exit(2);\n");
  const cases=[
    ['interrupted build',{afterBuild:()=>{throw Error('build interrupted');}},/build interrupted/,'build'],
    ['interrupted bundle',{afterBundle:()=>{throw Error('bundle interrupted');}},/bundle interrupted/,'bundle'],
    ['live-value scanner failure',{scan:()=>{throw Error('scanner crashed');}},/scanner crashed/,'verify'],
    ['credential scanner failure',{credentialScanner:failing},null,'verify'],
    ['publish failure',{beforePublish:()=>{throw Error('disk full');}},/disk full/,'publish']
  ];
  try{
    for(const [name,hooks,reason,phase] of cases){
      const {parent,out,evidence}=outPath();
      try{
        const m=Q.qualifyPublication({root:src,out,evidence,hooks});
        assert.equal(m.verdict,'NOT qualified',name);
        assert.equal(m.failure.phase,phase,name);if(reason)assert.match(m.failure.reason,reason,name);
        assert.deepEqual(m.outputs,{release:false,staging:false},name);
        assert.deepEqual(leftovers(parent,out),[],name+': output paths and staging clean');
        const written=JSON.parse(readFileSync(join(evidence,'publication-manifest.json'),'utf8'));
        assert.equal(written.verdict,'NOT qualified',name+': failure manifest written');
        if(name==='credential scanner failure')assert.equal(written.independentArtifactQualification.credentialScan.exit,2);
      }finally{rmSync(parent,{recursive:true,force:true});}
    }
  }finally{rmSync(src,{recursive:true,force:true});rmSync(failing,{force:true});}
});

test('R03-2 dependency failures are rejected before any output, including dependencies present only by declaration',()=>{
  const src=sourceRepo({devDependencies:{'lt-declared-only':'1.0.0'}});const {parent,out}=outPath();
  try{
    assert.throws(()=>Q.qualifyPublication({root:src,out}),/test dependencies unavailable \(lt-declared-only\)/);
    assert.deepEqual(leftovers(parent,out),[]);
    // Installed: accepted.
    mkdirSync(join(src,'node_modules','lt-declared-only'),{recursive:true});writeFileSync(join(src,'node_modules','lt-declared-only','package.json'),'{"name":"lt-declared-only"}');
    assert.deepEqual(Q.dependencyPreflight(src,'HEAD').required,['lt-declared-only']);
    // The repository's own test suite: every import resolves here.
    assert.ok(Q.dependencyPreflight(REPO,'HEAD').required.includes('miniflare'));
  }finally{rmSync(src,{recursive:true,force:true});rmSync(parent,{recursive:true,force:true});}
});

// A child process runs a qualification that stalls after the build; the parent
// kills it once the candidate exists in staging.
async function killedRun(src,out,signal){
  const ready=out+'-ready';
  const script=join(dirname(out),'child.mjs');
  writeFileSync(script,`import {qualifyPublication} from ${JSON.stringify(join(REPO,'scripts/publication-qualify.mjs'))};
import {writeFileSync} from 'node:fs';
qualifyPublication({root:${JSON.stringify(src)},out:${JSON.stringify(out)},hooks:{afterBuild:()=>{writeFileSync(${JSON.stringify(ready)},'1');const t=Date.now();while(Date.now()-t<60000){}}}});\n`);
  const child=spawn(process.execPath,[script],{stdio:'ignore'});
  const exited=new Promise(r=>child.on('exit',(code,sig)=>r({code,sig})));
  for(let i=0;i<600&&!existsSync(ready);i++)await new Promise(r=>setTimeout(r,50));
  assert.ok(existsSync(ready),'child reached the build');
  child.kill(signal);
  const e=await exited;rmSync(ready,{force:true});rmSync(script,{force:true});
  return e;
}
test('R03-2 a killed run (SIGKILL or SIGTERM) leaves only marked staging, never an output; the next run removes it',async()=>{
  const src=sourceRepo();const {parent,out,evidence}=outPath();
  try{
    await killedRun(src,out,'SIGKILL');
    assert.equal(existsSync(out),false);assert.equal(existsSync(out+'.bundle'),false);
    const stale=leftovers(parent,out);
    assert.equal(stale.length,1);assert.match(stale[0],/\.incomplete-\d+-[0-9a-f]{8}$/);
    assert.equal(readFileSync(join(parent,stale[0],'INCOMPLETE'),'utf8'),Q.INCOMPLETE_NOTE,'staging is marked as not an artifact');
    const m=Q.qualifyPublication({root:src,out,evidence});
    assert.equal(m.staleStagingRemoved,1);assert.match(m.verdict,/^sanitized/);
    assert.deepEqual(leftovers(parent,out).sort(),[basename(out)]);
    // SIGTERM: the default action ends the process; the same containment applies.
    const out2=join(parent,'second');
    const e=await killedRun(src,out2,'SIGTERM');
    assert.equal(e.sig,'SIGTERM');
    assert.equal(existsSync(out2),false);assert.equal(existsSync(out2+'.bundle'),false);
    assert.equal(leftovers(parent,out2).length,1);
    assert.match(Q.qualifyPublication({root:src,out:out2}).verdict,/^sanitized/);
    assert.deepEqual(leftovers(parent,out2).sort(),[basename(out2)]);
  }finally{rmSync(src,{recursive:true,force:true});rmSync(parent,{recursive:true,force:true});}
});

test('R03-2 the source tree reproduces deterministically; bundle bytes are environment-specific',()=>{
  const src=sourceRepo();const a=outPath(),b=outPath();
  try{
    const ma=Q.qualifyPublication({root:src,out:a.out}),mb=Q.qualifyPublication({root:src,out:b.out});
    assert.equal(ma.candidate.head,mb.candidate.head,'same candidate commit from the same source');
    assert.equal(ma.candidate.tree,mb.candidate.tree,'same candidate tree');
    // Another environment's git (here: bundle format v3, used by newer git
    // configurations) writes different bytes for the same content.
    const alt=join(b.parent,'alt.bundle');
    execFileSync('git',['bundle','create','--quiet','--version=3',alt,'publication'],{cwd:join(b.out,'candidate')});
    const sha=f=>execFileSync('sha256sum',[f],{encoding:'utf8'}).split(' ')[0];
    assert.notEqual(sha(alt),ma.artifact.sha256,'bundle bytes differ across pack settings');
    const c=mkdtempSync(join(tmpdir(),'lt-stage-alt-'));rmSync(c,{recursive:true});
    execFileSync('git',['clone','--quiet','--branch','publication',alt,c]);
    assert.equal(sh(c,'rev-parse','HEAD^{tree}').trim(),ma.candidate.tree,'same verified tree');
    rmSync(c,{recursive:true,force:true});
  }finally{for(const d of [src,a.parent,b.parent])rmSync(d,{recursive:true,force:true});}
});
