// Staged publication qualification (DATA-RIGHTS R10, LT-02-R03, LT-02-R04).
//
// A candidate and its bundle are built and independently verified inside a
// sibling staging directory `<out>.incomplete-<pid>-<random>`, marked
// INCOMPLETE. A fully verified result becomes the release in one atomic step:
// the qualification manifest and test record are written into staging, the
// INCOMPLETE marker is removed, and the staging directory is renamed to
// `<out>`. The release therefore holds `candidate/`, `candidate.bundle`,
// `publication-manifest.json` and `publication-tests.tap`, all or nothing. On
// any failure the staging directory is removed and nothing exists at `<out>`;
// a failure manifest is written to the evidence directory. A run killed
// before the rename (any signal; the build is synchronous, so no handler could
// run first; power loss) leaves only the staging directory, whose name alone
// disqualifies it; the next run for the same output removes it and can retry.
// checkRelease() is the single acceptance check (library and CLI): it accepts
// only a complete release whose every component is unchanged (LT-02-R05).
//
// Reproducibility: the candidate commit and tree ids depend only on the source
// commit, the exclusion list and the harvested values (filter-branch keeps
// commit metadata), so the same source reproduces the same ids anywhere. The
// bundle's bytes depend on the local git version and pack settings; compare
// bundles by their verified head and tree, not by file hash.
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,writeFileSync,symlinkSync,readFileSync,rmSync,renameSync,readdirSync,lstatSync,readlinkSync} from 'node:fs';
import {resolve,join,dirname,basename} from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {harvest,scan as defaultScan,buildCandidate,preflight,bundleCandidate,cloneArtifact,review,loadLedger,REVIEW_LEDGER,CANDIDATE_BRANCH,PUBLIC_CONSTANTS,candidates,excludedPath} from './publication-lib.mjs';
import {buildScopedCandidate,SCOPE} from './publication-scope.mjs';

const git=(args,cwd)=>execFileSync('git',args,{cwd,encoding:'utf8',maxBuffer:256*1024*1024,stdio:['ignore','pipe','pipe']}).trim();
const STAGE_MARK='.incomplete-';
export const INCOMPLETE_NOTE='INCOMPLETE: staging for a publication qualification that has not passed. Not a publication artifact.\n';

export function headScan(cwd,tokens,commit='HEAD'){
  const out=[];
  for(const p of git(['ls-tree','-r','--name-only',commit],cwd).split('\n').filter(Boolean)){
    if(excludedPath(p))continue;
    let text;try{text=execFileSync('git',['show',commit+':'+p],{cwd,maxBuffer:64*1024*1024});}catch{continue;}
    if(text.subarray(0,8000).includes(0))continue;
    for(const [kind,v] of candidates(text.toString('utf8')))if(tokens.get(v)===kind)out.push({kind,path:p,fingerprint:createHash('sha256').update(v).digest('hex').slice(0,12)});
  }
  return out;
}

// Package name of a bare import specifier, or null for relative and builtin ones.
const NAME=/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const packageOf=spec=>{
  if(/^(node:|\.|\/|data:|file:)/.test(spec))return null;
  const parts=spec.split('/'),name=spec.startsWith('@')?parts.slice(0,2).join('/'):parts[0];
  return NAME.test(name)?name:null;
};
// The candidate's test suite runs against the source's node_modules. Every
// declared dependency and every package imported by a test file of the pinned
// commit must be installed, or the build is rejected before any output exists.
export function dependencyPreflight(root,commit,{nodeModules=join(root,'node_modules')}={}){
  const required=new Set();
  let pkg={};try{pkg=JSON.parse(execFileSync('git',['show',commit+':package.json'],{cwd:root,encoding:'utf8',stdio:['ignore','pipe','ignore']}));}catch{}
  for(const n of Object.keys({...pkg.dependencies,...pkg.devDependencies}))required.add(n);
  const files=git(['ls-tree','-r','--name-only',commit,'--','test'],root).split('\n').filter(p=>/\.(m?js|cjs)$/.test(p));
  for(const f of files){
    const text=execFileSync('git',['show',commit+':'+f],{cwd:root,encoding:'utf8',maxBuffer:64*1024*1024});
    for(const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)){const p=packageOf(m[1]);if(p&&!/^(node|bun|deno):/.test(p))required.add(p);}
  }
  const builtin=new Set(['assert','buffer','child_process','crypto','fs','os','path','url','util','stream','events','http','https','zlib','net','tls','worker_threads','readline','process','timers','module','perf_hooks','dns','querystring','string_decoder','v8','vm']);
  const missing=[...required].filter(n=>!builtin.has(n)&&!existsSync(join(nodeModules,n,'package.json'))).sort();
  if(missing.length)throw Error('publication build rejected: test dependencies unavailable ('+missing.join(', ')+'); install them first');
  return {required:[...required].filter(n=>!builtin.has(n)).sort(),nodeModules};
}

// Remove staging left by an earlier run that died without cleanup. A staging
// directory whose owning process is still alive is left alone.
export function removeStaleStaging(out){
  const removed=[];const dir=dirname(out),prefix=basename(out)+STAGE_MARK;
  if(!existsSync(dir))return removed;
  for(const name of readdirSync(dir)){
    if(!name.startsWith(prefix))continue;
    const pid=Number(name.slice(prefix.length).split('-')[0]);
    let alive=false;if(Number.isInteger(pid)&&pid>0&&pid!==process.pid){try{process.kill(pid,0);alive=true;}catch{}}
    if(alive)continue;
    rmSync(join(dir,name),{recursive:true,force:true});removed.push(name);
  }
  return removed;
}

// Independent qualification of an artifact in a fresh clone of the bundle.
export function verifyArtifact(bundle,{root,tokens,ledger,nodeModules=join(root,'node_modules'),scan=defaultScan,credentialScanner=join(root,'scripts/scan-history.mjs')}){
  const sha=createHash('sha256').update(readFileSync(bundle)).digest('hex');
  const dir=cloneArtifact(bundle);
  try{
    const refs=git(['for-each-ref','--format=%(refname)'],dir).split('\n').filter(Boolean);
    const s=scan(dir,tokens);
    const r=review(dir,ledger);
    const ownLedger=existsSync(join(dir,REVIEW_LEDGER))?readFileSync(join(dir,REVIEW_LEDGER),'utf8'):null;
    const sourceLedger=existsSync(join(root,REVIEW_LEDGER))?readFileSync(join(root,REVIEW_LEDGER),'utf8'):null;
    const secrets=spawnSync(process.execPath,[credentialScanner],{cwd:dir,encoding:'utf8'});
    if(existsSync(nodeModules))symlinkSync(nodeModules,join(dir,'node_modules'),'dir');
    const tests=spawnSync(process.execPath,['--test'],{cwd:dir,encoding:'utf8',env:{PATH:process.env.PATH,HOME:process.env.HOME,TZ:'UTC'},maxBuffer:256*1024*1024});
    const n=k=>Number((tests.stdout.match(new RegExp('^# '+k+' (\\d+)','m'))??[])[1]??NaN);
    let fixtureRefs=[];
    try{fixtureRefs=git(['grep','-l','-F','-e',"'./fixtures/longtail/'",'HEAD','--','test','src','edge'],dir).split('\n').filter(Boolean);}
    catch(e){if(e.status!==1)throw e;}
    const out={bundle:{sha256:sha,bytes:readFileSync(bundle).length},clone:{head:git(['rev-parse','HEAD'],dir),tree:git(['rev-parse','HEAD^{tree}'],dir),refs,
        commits:Number(git(['rev-list','--all','--count'],dir)),files:git(['ls-files'],dir).split('\n').length,remotes:git(['remote'],dir)?git(['remote'],dir).split('\n'):[]},
      scan:{blobs:s.scannedBlobs,paths:s.paths,findings:s.findings.length,excludedPathsPresent:s.findings.filter(f=>f.rule==='excluded-path').length,embeddedLiveValues:s.findings.filter(f=>f.rule==='embedded-live-value').length},
      review:{mediaBlobs:r.mediaBlobs,observationLines:r.observationLines,reviewedMediaUsed:r.reviewedMediaUsed,reviewedLinesUsed:r.reviewedLinesUsed,findings:r.findings,ledgerMatchesSource:ownLedger!==null&&ownLedger===sourceLedger},
      credentialScan:{exit:secrets.status,output:(secrets.stdout+secrets.stderr).trim().slice(0,400)},
      tests:{exit:tests.status,tests:n('tests'),pass:n('pass'),fail:n('fail'),skipped:n('skipped'),cancelled:n('cancelled'),fixtureReferencesInCode:fixtureRefs},
      tap:tests.stdout.split('\n').filter(l=>/^(ok|not ok|# (tests|pass|fail|skipped|cancelled|todo|duration_ms))/.test(l)).join('\n')+'\n'};
    out.qualified=refs.length===1&&refs[0]==='refs/heads/'+CANDIDATE_BRANCH&&!out.clone.remotes.length&&!s.findings.length&&!r.findings.length&&out.review.ledgerMatchesSource
      &&secrets.status===0&&tests.status===0&&out.tests.tests>0&&out.tests.fail===0&&out.tests.skipped===0&&out.tests.cancelled===0&&!fixtureRefs.length;
    return out;
  }finally{rmSync(dir,{recursive:true,force:true});}
}

export const RELEASE_FILES=Object.freeze(['candidate','candidate.bundle','publication-manifest.json','publication-tests.tap']);
const QUALIFIED_VERDICT='sanitized artifact independently qualified';
// The configuration keys a fresh candidate build writes (values unchecked
// beyond being plain booleans and the format version).
const CANDIDATE_CONFIG=['core.repositoryformatversion','core.filemode','core.bare','core.logallrefupdates'];
const HEX=n=>v=>typeof v==='string'&&new RegExp('^[0-9a-f]{'+n+'}$').test(v);
const sha256Of=b=>createHash('sha256').update(b).digest('hex');
const blobId=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
export const isStagingPath=p=>resolve(p).split(/[\\/]/).some(part=>part.includes(STAGE_MARK));
// Summary counts of a TAP record.
function tapCounts(text){
  const n=k=>{const m=text.match(new RegExp('^# '+k+' (\\d+)$','m'));return m?Number(m[1]):null;};
  return {tests:n('tests'),pass:n('pass'),fail:n('fail'),skipped:n('skipped'),cancelled:n('cancelled'),notOk:/^not ok /m.test(text)};
}
// Every entry of the delivered working tree (outside .git) as git would hash it.
function deliveredEntries(root){
  const out=new Map(),empty=[];
  const walk=rel=>{
    const names=readdirSync(join(root,rel));
    if(rel&&!names.length)empty.push(rel+'/');
    for(const name of names.sort()){
      const r=rel?rel+'/'+name:name;if(r==='.git')continue;
      const st=lstatSync(join(root,r));
      if(st.isSymbolicLink())out.set(r,{mode:'120000',id:blobId(Buffer.from(readlinkSync(join(root,r))))});
      else if(st.isDirectory())walk(r);
      else if(st.isFile())out.set(r,{mode:st.mode&0o111?'100755':'100644',id:blobId(readFileSync(join(root,r)))});
      else out.set(r,{mode:'special',id:null});
    }
  };
  walk('');
  return {entries:out,empty};
}
// The single acceptance check for a release, used by the library and the CLI
// alike. A release is accepted only if it is complete and unchanged:
//  - the path is not a staging directory and holds exactly the four release
//    entries, with the right types and no INCOMPLETE marker;
//  - the manifest records a qualified, published release with a passing
//    independent qualification, the release layout, the candidate head and
//    tree, the bundle SHA-256 and the test record SHA-256;
//  - the test record matches its digest and shows a complete passing run whose
//    counts equal the manifest;
//  - the bundle matches its digest, is a valid bundle holding exactly the
//    candidate branch at the manifest head and tree;
//  - the delivered candidate is a repository at that head and tree, with only
//    that branch and no remote, and every delivered file (contents, mode, set
//    of paths) equals the tree in the qualified bundle: nothing modified,
//    missing, unexpected or untracked, including ignored files.
// Re-running the qualification itself is verifyRelease().
export function checkRelease(dir){
  dir=resolve(dir);const reasons=[];const no=r=>reasons.push(r);
  if(isStagingPath(dir))no('staging directory, not a release');
  if(!existsSync(dir))return {accepted:false,reasons:[...reasons,'release directory missing'],candidate:null,bundleSha256:null};
  const top=lstatSync(dir);
  if(top.isSymbolicLink()||!top.isDirectory())return {accepted:false,reasons:[...reasons,'release path is not a directory'],candidate:null,bundleSha256:null};
  const names=readdirSync(dir).sort();
  for(const n of names)if(!RELEASE_FILES.includes(n))no(n==='INCOMPLETE'?'marked INCOMPLETE':'unexpected entry: '+n);
  const kind={};
  for(const f of RELEASE_FILES){
    if(!names.includes(f)){no('missing '+f);continue;}
    const st=lstatSync(join(dir,f));
    if(f==='candidate'){if(st.isDirectory()&&!st.isSymbolicLink())kind[f]=true;else no('candidate is not a directory');}
    else if(st.isFile())kind[f]=true;else no(f+' is not a regular file');
  }
  // Manifest.
  let m=null;
  if(kind['publication-manifest.json']){try{m=JSON.parse(readFileSync(join(dir,'publication-manifest.json'),'utf8'));}catch{no('manifest unreadable');}}
  const cand=m?.candidate??{},iq=m?.independentArtifactQualification,t=iq?.tests;
  if(m){
    if(!String(m.verdict??'').startsWith(QUALIFIED_VERDICT))no('manifest verdict is not qualified');
    if(m.artifact?.published!==true)no('manifest does not record publication');
    if(JSON.stringify(m.release?.layout)!==JSON.stringify(RELEASE_FILES))no('manifest release layout differs');
    if(!(iq?.qualified===true&&iq.cloneMatchesCandidate===true&&t&&t.exit===0&&t.tests>0&&t.pass===t.tests&&t.fail===0&&t.skipped===0&&t.cancelled===0))no('manifest qualification result is not a pass');
    if(!HEX(40)(cand.head))no('manifest candidate head missing');
    if(!HEX(40)(cand.tree))no('manifest candidate tree missing');
    if(!cand.branch)no('manifest candidate branch missing');
    if(!HEX(64)(m.artifact?.sha256))no('manifest bundle sha256 missing');
    if(!HEX(64)(m.release?.tapSha256))no('test record sha256 missing from the manifest');
  }
  // Test record.
  if(kind['publication-tests.tap']){
    const tap=readFileSync(join(dir,'publication-tests.tap'));
    if(m&&HEX(64)(m.release?.tapSha256)&&sha256Of(tap)!==m.release.tapSha256)no('test record sha256 differs from the manifest');
    const c=tapCounts(tap.toString('utf8'));
    if(c.tests===null)no('test record is empty or has no summary');
    else if(c.notOk||!(c.tests>0&&c.pass===c.tests&&c.fail===0&&(c.skipped??0)===0&&(c.cancelled??0)===0))no('test record does not show a passing run');
    else if(t&&(c.tests!==t.tests||c.pass!==t.pass||c.fail!==t.fail||(c.skipped??0)!==t.skipped))no('test record counts differ from the manifest');
  }
  // Bundle: digest, validity, contents.
  let tree=null,work=null;
  try{
    if(kind['candidate.bundle']){
      const bundle=join(dir,'candidate.bundle');
      if(m&&HEX(64)(m.artifact?.sha256)&&sha256Of(readFileSync(bundle))!==m.artifact.sha256)no('bundle sha256 differs from the manifest');
      try{work=cloneArtifact(bundle);}catch{no('bundle is not a valid git bundle');}
      if(work){
        const heads=git(['bundle','list-heads',bundle],work).split('\n').filter(Boolean).map(l=>l.split(' ')[1]);
        const bHead=git(['rev-parse','HEAD'],work),bTree=git(['rev-parse','HEAD^{tree}'],work);
        if(JSON.stringify(heads)!==JSON.stringify(['refs/heads/'+(cand.branch??CANDIDATE_BRANCH)]))no('bundle refs differ from the qualified release');
        if(m&&(bHead!==cand.head||bTree!==cand.tree))no('bundle does not contain the manifest candidate head and tree');
        tree=new Map();
        for(const rec of execFileSync('git',['ls-tree','-r','-z','--full-tree',bTree],{cwd:work,maxBuffer:256*1024*1024}).toString('utf8').split('\0').filter(Boolean)){
          const [meta,path]=[rec.slice(0,rec.indexOf('\t')),rec.slice(rec.indexOf('\t')+1)];const [mode,,id]=meta.split(' ');tree.set(path,{mode,id});
        }
      }
    }
    // Delivered candidate.
    if(kind.candidate){
      const c=join(dir,'candidate'),gd=join(c,'.git');
      // The candidate's own git configuration is untrusted: only plumbing
      // that runs no hooks, filters or monitors is used, with those features
      // disabled explicitly. The status of the working tree is established
      // independently below, by hashing the delivered files.
      const g=a=>git(['-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null','-c','core.untrackedCache=false','--git-dir',gd,'--work-tree',c,...a],c);
      if(!existsSync(gd)||!lstatSync(gd).isDirectory())no('candidate is not a git repository');
      else{
        // Nothing in the delivered repository may run code for its recipient
        // or redirect it: only the settings a fresh build writes, sample hooks
        // only, and no attribute or other overrides under .git/info.
        let conf=[];
        try{conf=execFileSync('git',['config','--file',join(gd,'config'),'--list','-z'],{encoding:'utf8'}).split('\0').filter(Boolean).map(l=>l.split('\n')[0]);}
        catch{no('candidate git configuration unreadable');}
        for(const k of conf)if(!CANDIDATE_CONFIG.includes(k))no('candidate git configuration has an unexpected setting: '+k);
        const hooks=existsSync(join(gd,'hooks'))?readdirSync(join(gd,'hooks')):[];
        for(const h of hooks)if(!h.endsWith('.sample'))no('candidate git hook present: '+h);
        const info=existsSync(join(gd,'info'))?readdirSync(join(gd,'info')):[];
        for(const f of info)if(!['exclude','refs'].includes(f))no('candidate git override present: info/'+f);
        let head=null,ctree=null,refs=[],remotes='',symref=null,index=null;
        try{head=g(['rev-parse','HEAD']);ctree=g(['rev-parse','HEAD^{tree}']);symref=g(['symbolic-ref','-q','HEAD']);
          refs=g(['for-each-ref','--format=%(refname)']).split('\n').filter(Boolean);remotes=g(['remote']);
          index=new Map(execFileSync('git',['-c','core.fsmonitor=false','-c','core.untrackedCache=false','--git-dir',gd,'ls-files','--stage','-z'],{cwd:c,maxBuffer:256*1024*1024}).toString('utf8').split('\0').filter(Boolean)
            .map(rec=>{const [meta,path]=[rec.slice(0,rec.indexOf('\t')),rec.slice(rec.indexOf('\t')+1)];const [mode,id,stage]=meta.split(' ');return [path,{mode,id,stage}];}));}
        catch{no('candidate repository unreadable');}
        if(m&&head!==null){
          if(head!==cand.head)no('candidate head differs from the manifest');
          if(ctree!==cand.tree)no('candidate tree differs from the manifest');
          if(symref!=='refs/heads/'+cand.branch||JSON.stringify(refs)!==JSON.stringify(['refs/heads/'+cand.branch]))no('candidate refs differ from the qualified release');
          if(remotes)no('candidate has a remote');
          // The index must describe exactly the qualified tree (no staged change).
          if(index&&tree&&(index.size!==tree.size||[...tree].some(([p,e])=>{const i=index.get(p);return !i||i.id!==e.id||i.mode!==e.mode||i.stage!=='0';})))
            no('candidate index differs from the qualified tree');
        }
      }
      // Delivered contents against the qualified bundle, independently of the
      // candidate's own object store.
      if(tree){
        const {entries,empty}=deliveredEntries(c),diff=[];
        for(const [p,e] of entries){const want=tree.get(p);
          if(!want)diff.push('untracked: '+p);else if(want.id!==e.id)diff.push('modified: '+p);else if(want.mode!==e.mode)diff.push('mode: '+p);}
        for(const p of tree.keys())if(!entries.has(p))diff.push('missing: '+p);
        for(const p of empty)diff.push('untracked: '+p);
        reasons.push(...diff.slice(0,50));
        if(diff.length>50)no((diff.length-50)+' further content differences');
      }else if(kind.candidate)no('candidate contents not compared: no valid bundle');
    }
  }finally{if(work)rmSync(work,{recursive:true,force:true});}
  return {accepted:!reasons.length,reasons,candidate:m?.candidate??null,bundleSha256:m?.artifact?.sha256??null};
}

// Release acceptance followed by independent re-qualification of the bundle.
// The CLI `verify <release-dir>` is this function.
export function verifyRelease(dir,{root=process.cwd(),nodeModules}={}){
  const release=checkRelease(dir);
  if(!release.accepted)return {accepted:false,release,verdict:'NOT qualified: incomplete or altered release',tap:''};
  const h=harvest(root);
  const v=verifyArtifact(join(resolve(dir),'candidate.bundle'),{root,tokens:h.tokens,ledger:loadLedger(root),...(nodeModules?{nodeModules}:{})});
  const matches=v.clone.head===release.candidate?.head&&v.clone.tree===release.candidate?.tree;
  const accepted=v.qualified&&matches;
  return {accepted,release:{...release,cloneMatchesManifest:matches},...v,verdict:accepted?'release independently qualified':'NOT qualified'};
}

export function writeEvidence(evidence,manifest,tap){
  if(!evidence)return;mkdirSync(evidence,{recursive:true});
  writeFileSync(join(evidence,'publication-manifest.json'),JSON.stringify(manifest,null,1)+'\n');
  writeFileSync(join(evidence,'publication-tests.tap'),tap??'');
}

export const REPRODUCIBILITY=Object.freeze({
  sourceTree:'deterministic: the candidate commit and tree ids are derived from the source commit, the exclusion list and the harvested values only (filter-branch preserves commit metadata); the same source commit reproduces the same ids in any environment.',
  bundle:'environment-specific: bundle bytes depend on the git version and pack settings (object order, delta and compression). The bundle sha256 identifies this artifact file only; compare bundles across environments by their verified candidate head and tree.'
});

// Build, verify and publish. Returns the manifest; never throws after staging
// has started (failures become a NOT qualified manifest with no outputs).
export function qualifyPublication({root=process.cwd(),out,commit='HEAD',evidence=null,nodeModules,hooks={},scope=null}){
  if(scope!==null&&scope!==SCOPE)throw Error('unknown publication scope: '+scope+' (supported: '+SCOPE+')');
  out=resolve(out??'');
  if(!out||existsSync(out)||existsSync(out+'.bundle'))throw Error('usage: qualify <new empty directory> (output or bundle already exists)');
  nodeModules=nodeModules??join(root,'node_modules');
  const staleRemoved=removeStaleStaging(out);
  // Everything that can reject the build is checked before any output exists.
  const pre=preflight(root,commit);
  const deps=dependencyPreflight(root,pre.commit,{nodeModules});
  const h=harvest(root);
  const head=headScan(root,h.tokens,pre.commit);
  if(head.length)throw Error('live values embedded in HEAD outside the exclusions: fix at source first ('+head.map(f=>f.path).join(', ')+')');
  const ledger=loadLedger(root);

  const stage=out+STAGE_MARK+process.pid+'-'+randomBytes(4).toString('hex');
  const cand=join(stage,'candidate'),bundlePath=join(stage,'candidate.bundle');
  const cleanup=()=>{try{rmSync(stage,{recursive:true,force:true});}catch{}};
  const base={format:'aftermarket-longtail-publication-v3',sourceCommit:pre.commit,sourceDetached:pre.detached,
    dependencies:{required:deps.required.length,available:true},staleStagingRemoved:staleRemoved.length,
    harvest:{values:h.tokens.size,restrictedSources:h.sources,publicConstantsAllowed:Object.keys(PUBLIC_CONSTANTS).length},
    reproducibility:{...REPRODUCIBILITY,git:git(['--version'],root)},pushed:false,repositoryVisibility:'private (unchanged)'};
  let manifest,tap='';
  try{
    mkdirSync(stage);writeFileSync(join(stage,'INCOMPLETE'),INCOMPLETE_NOTE);
    let phase='build';
    try{
      // Full history (private record) or the single-commit Long Tail public snapshot.
      const built=(scope===SCOPE?buildScopedCandidate:buildCandidate)(root,cand,h.tokens,{commit:pre.commit});
      hooks.afterBuild?.({stage,candidate:cand});
      phase='bundle';
      const artifact=bundleCandidate(cand,bundlePath);
      hooks.afterBundle?.({stage,bundle:bundlePath});
      phase='verify';
      const v=verifyArtifact(bundlePath,{root,tokens:h.tokens,ledger,nodeModules,...(hooks.scan?{scan:hooks.scan}:{}),...(hooks.credentialScanner?{credentialScanner:hooks.credentialScanner}:{})});
      tap=v.tap;
      const candidate={branch:built.branch,head:git(['rev-parse','HEAD'],cand),tree:git(['rev-parse','HEAD^{tree}'],cand)};
      const iq={...v,tap:undefined,cloneMatchesCandidate:v.clone.head===candidate.head&&v.clone.tree===candidate.tree};
      const qualified=v.qualified&&iq.cloneMatchesCandidate;
      manifest={...base,scope:built.scope??'full-history',...(built.scope?{snapshot:{files:built.files,generated:built.generated,identity:built.identity}}:{}),candidate,excluded:built.excluded,redaction:{paths:built.redactedPaths,occurrences:built.redactedOccurrences},
        artifact:{file:'<new-dir>/candidate.bundle',sha256:artifact.sha256,published:false},independentArtifactQualification:iq};
      if(qualified){
        phase='publish';
        // The single release boundary: everything is complete in staging
        // before one rename makes it the release.
        manifest.artifact.published=true;
        manifest.release={layout:RELEASE_FILES,boundary:'single atomic rename of the staging directory',tapSha256:sha256Of(tap)};
        manifest.verdict='sanitized artifact independently qualified (local only; publication requires founder licensing decision)';
        writeFileSync(join(stage,'publication-manifest.json'),JSON.stringify(manifest,null,1)+'\n');
        writeFileSync(join(stage,'publication-tests.tap'),tap);
        rmSync(join(stage,'INCOMPLETE'));
        hooks.beforePublish?.({stage});
        renameSync(stage,out);
      }else{
        manifest.verdict='NOT qualified';
        manifest.failure={phase:'verify',reason:'independent artifact qualification failed',outputs:'none (staging removed)'};
      }
    }catch(e){
      manifest={...base,artifact:{published:false},verdict:'NOT qualified',failure:{phase,reason:String(e.message).split('\n')[0].slice(0,300),outputs:'none (staging removed)'}};
    }
  }finally{cleanup();}
  manifest.outputs={release:existsSync(out),staging:existsSync(stage)};
  writeEvidence(evidence,manifest,tap);
  return manifest;
}
