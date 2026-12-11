// Publication safety for CoinGecko-restricted material (docs/longtail/DATA-RIGHTS.md).
// One source of truth for what a publication candidate must never contain:
//   - restricted paths (recorded provider payloads, evidence bundles, data);
//   - documents and tests that embed observed live values from those payloads;
//   - any distinctive live value (addresses, receipt ids, seals, chain heads,
//     high-precision observed prices) harvested from every version of the
//     restricted material in the private history, wherever else it appears.
// Findings never print a harvested value: only its kind, a short SHA-256
// fingerprint and the path where it occurs.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {writeFileSync,rmSync,existsSync,readFileSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export const RESTRICTED=['test/fixtures/longtail/','docs/longtail/evidence/','evidence/restricted/','data/'];
// Files outside the restricted directories that embed observed values or
// depend on recorded provider payloads. Excluded from every publication commit.
export const EMBEDDED=['docs/longtail/ACCEPTANCE-LT-01.md','docs/longtail/ACCEPTANCE-LT-02.md',
  'test/longtail.test.mjs','test/longtail-persistence.test.mjs','test/longtail-worker.test.mjs'];
export const PUBLICATION_EXCLUDE=[...RESTRICTED,...EMBEDDED];
const esc=s=>s.replace(/[.*+?^${}()|[\]\\/]/g,'\\$&');
export const excludedPath=p=>PUBLICATION_EXCLUDE.some(x=>x.endsWith('/')?p.startsWith(x):p===x);
const restrictedSource=p=>RESTRICTED.some(x=>p.startsWith(x))||EMBEDDED.filter(x=>x.endsWith('.md')).includes(p);

const git=(args,cwd,opts={})=>execFileSync('git',args,{cwd,maxBuffer:512*1024*1024,...opts});
const fp=v=>createHash('sha256').update(v).digest('hex').slice(0,12);

// Candidate extractors shared by harvesting and scanning, so a value is found
// in exactly the textual form it was harvested in.
export const KINDS=[
  ['solana-address',/(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{32,44}(?![1-9A-HJ-NP-Za-km-z])/g],
  ['evm-address',/\b0x[0-9a-fA-F]{40}\b/g],
  ['hash-64',/\b[0-9a-f]{64}\b/g],
  ['receipt-id',/\b[0-9a-f]{24}\b/g],
  ['observed-decimal',/(?<![\d.])\d{1,9}\.\d{5,}(?![\d.])/g],
  // Millisecond-precision instants recorded from provider responses (receipt and quote times).
  ['observed-timestamp',/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\b/g]
];
// Values that are structural or public protocol constants, not observations.
// Each entry is named; anything else harvested from restricted material is a
// live value wherever it appears.
export const PUBLIC_CONSTANTS={
  ['0'.repeat(64)]:'hash-chain genesis',['0'.repeat(24)]:'zero identifier',
  So11111111111111111111111111111111111111112:'wrapped SOL mint (Solana protocol constant)',
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v:'USDC mint on Solana (issuer-published constant)',
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA:'SPL Token program (Solana protocol constant)',
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb:'Token-2022 program (Solana protocol constant)',
  '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d':'Solana mainnet genesis hash (protocol constant)'
};
const IGNORE=new Set(Object.keys(PUBLIC_CONSTANTS));
const distinctive=(kind,v)=>{
  if(IGNORE.has(v))return false;
  if(kind==='solana-address')return /\d/.test(v)&&/[a-z]/.test(v)&&/[A-Z]/.test(v);
  if(kind==='observed-decimal'){const digits=v.replace(/^0+|\./g,'').replace(/^0+/,'');return digits.length>=7;}
  if(kind==='observed-timestamp')return !v.endsWith('.000Z');  // whole seconds are constructed test clocks
  return true;
};
export function candidates(text){
  const out=[];
  for(const [kind,re] of KINDS){re.lastIndex=0;for(const m of text.matchAll(re))if(distinctive(kind,m[0]))out.push([kind,m[0]]);}
  return out;
}

// Every blob reachable in a repository (all refs and the reflog), with a path.
export function blobs(cwd){
  const listing=git(['rev-list','--objects','--all','--reflog'],cwd,{encoding:'utf8'}).trim().split('\n').filter(Boolean);
  const named=new Map();
  for(const line of listing){const i=line.indexOf(' ');if(i>0)named.set(line.slice(0,i),line.slice(i+1));}
  if(!named.size)return [];
  const types=git(['cat-file','--batch-check'],cwd,{input:[...named.keys()].join('\n')+'\n',encoding:'utf8'}).trim().split('\n');
  const ids=types.map(l=>l.split(' ')).filter(([,t])=>t==='blob').map(([id])=>id);
  if(!ids.length)return [];
  const raw=git(['cat-file','--batch'],cwd,{input:ids.join('\n')+'\n'});
  const out=[];let off=0;
  while(off<raw.length){
    const nl=raw.indexOf(10,off);const [id,,size]=raw.subarray(off,nl).toString().split(' ');
    const start=nl+1,end=start+Number(size);
    out.push({id,path:named.get(id),body:raw.subarray(start,end)});
    off=end+1;
  }
  return out;
}
const isText=b=>!b.subarray(0,8000).includes(0);

// Harvest distinctive live values from every version of restricted material.
export function harvest(cwd){
  const tokens=new Map();let sources=0;
  for(const b of blobs(cwd)){
    if(!b.path||!restrictedSource(b.path)||!isText(b.body))continue;
    sources++;
    for(const [kind,v] of candidates(b.body.toString('utf8')))if(!tokens.has(v))tokens.set(v,kind);
  }
  return {tokens,sources};
}

// Scan every reachable blob of `cwd` for restricted paths and harvested values.
// `allowExcluded` skips blobs at excluded paths (private repository report).
export function scan(cwd,tokens,{allowExcluded=false}={}){
  const findings=[];const seen=new Set();let scanned=0;
  const paths=new Set();
  for(const rev of git(['rev-list','--all','--reflog'],cwd,{encoding:'utf8'}).trim().split('\n').filter(Boolean))
    for(const p of git(['ls-tree','-r','-z','--name-only',rev],cwd,{encoding:'utf8'}).split('\0'))if(p)paths.add(p);
  for(const p of paths)if(excludedPath(p)&&!allowExcluded)findings.push({rule:'excluded-path',path:p});
  for(const b of blobs(cwd)){
    if(allowExcluded&&b.path&&excludedPath(b.path))continue;
    if(!isText(b.body))continue;
    scanned++;
    for(const [kind,v] of candidates(b.body.toString('utf8'))){
      if(tokens.get(v)!==kind)continue;
      const key=b.path+'|'+v;if(seen.has(key))continue;seen.add(key);
      findings.push({rule:'embedded-live-value',kind,fingerprint:fp(v),path:b.path??'(unnamed blob '+b.id.slice(0,12)+')'});
    }
  }
  return {scannedBlobs:scanned,paths:paths.size,findings};
}

export const REDACTION='REDACTED-OBSERVED-VALUE';
// Index filter run once per rewritten commit: replaces harvested live values
// in the listed paths' blobs. Tokens are read from a file inside .git.
const REDACTOR=`import {execFileSync} from 'node:child_process';import {readFileSync} from 'node:fs';
const [tokFile,...paths]=process.argv.slice(2);const tokens=JSON.parse(readFileSync(tokFile,'utf8'));
const g=(a,o={})=>execFileSync('git',a,{maxBuffer:256*1024*1024,...o});
for(const p of paths){const l=g(['ls-files','-s','--',p],{encoding:'utf8'}).trim();if(!l)continue;const [mode,sha]=l.split(/\\s+/);
let t=g(['cat-file','blob',sha]).toString('utf8');let changed=false;for(const v of tokens)if(t.includes(v)){t=t.split(v).join('${'REDACTED-OBSERVED-VALUE'}');changed=true;}
if(changed){const n=g(['hash-object','-w','--stdin'],{input:t,encoding:'utf8'}).trim();g(['update-index','--cacheinfo',mode+','+n+','+p]);}}`;

// Preconditions checked before any output exists. A shallow checkout cannot be
// scanned in full and is rejected. A detached checkout (CI, independent
// review) is supported: the candidate is pinned to the exact commit, never to
// whatever branch the clone happens to check out.
export function preflight(source,commit){
  const g=a=>git(a,source,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  let top;try{top=g(['rev-parse','--show-toplevel']);}catch{throw Error('publication build rejected: source is not a git repository');}
  if(g(['rev-parse','--is-shallow-repository'])!=='false')throw Error('publication build rejected: shallow checkout (reachable history incomplete; fetch full history first)');
  let sha;try{sha=g(['rev-parse','--verify',(commit??'HEAD')+'^{commit}']);}catch{throw Error('publication build rejected: commit '+commit+' does not resolve');}
  let branch=null;try{branch=g(['symbolic-ref','-q','--short','HEAD']);}catch{}
  return {top,commit:sha,detached:!branch,branch};
}

// Clone (local only), pin a single branch `publication` to the exact source
// commit, rewrite its history without the excluded paths, then redact any
// harvested live value still embedded in an older blob of a retained path.
// On any failure the output directory is removed. Returns what was rewritten
// (never the values).
export const CANDIDATE_BRANCH='publication';
export function buildCandidate(source,dir,tokens,{commit='HEAD'}={}){
  const pre=preflight(source,commit);
  if(existsSync(dir))throw Error('publication build rejected: output directory already exists');
  try{
    git(['clone','--no-local','--no-checkout','--quiet',source,dir],source);
    // The pinned commit may be on no branch (detached checkout): fetch it explicitly by its HEAD if needed.
    try{git(['cat-file','-e',pre.commit+'^{commit}'],dir,{stdio:'ignore'});}
    catch{git(['fetch','--quiet','origin','HEAD'],dir);git(['cat-file','-e',pre.commit+'^{commit}'],dir,{stdio:'ignore'});}
    git(['checkout','--quiet','-B',CANDIDATE_BRANCH,pre.commit],dir);
    for(const b of git(['for-each-ref','--format=%(refname)','refs/heads','refs/tags'],dir,{encoding:'utf8'}).trim().split('\n').filter(Boolean))
      if(b!=='refs/heads/'+CANDIDATE_BRANCH)git(['update-ref','-d',b],dir);
    git(['remote','remove','origin'],dir);
    const rm='git rm -r -q --cached --ignore-unmatch '+PUBLICATION_EXCLUDE.map(p=>"'"+p+"'").join(' ');
    execFileSync('git',['filter-branch','--force','--index-filter',rm,'--prune-empty','--',CANDIDATE_BRANCH],{cwd:dir,stdio:'ignore',env:{...process.env,FILTER_BRANCH_SQUELCH_WARNING:'1'}});
    const clean=()=>execFileSync('sh',['-c','git for-each-ref --format="%(refname)" refs/original | xargs -r -n1 git update-ref -d; git reflog expire --expire=now --all; git gc --prune=now --quiet'],{cwd:dir});
    clean();
    const residual=scan(dir,tokens).findings.filter(f=>f.rule==='embedded-live-value');
    const paths=[...new Set(residual.map(f=>f.path))];
    if(paths.length){
      writeFileSync(join(dir,'.git','lt-redact.json'),JSON.stringify([...tokens.keys()]),{mode:0o600});
      writeFileSync(join(dir,'.git','lt-redact.mjs'),REDACTOR);
      const cmd='node "$GIT_DIR/lt-redact.mjs" "$GIT_DIR/lt-redact.json" '+paths.map(p=>"'"+p.replace(/'/g,"'\\''")+"'").join(' ');
      execFileSync('git',['filter-branch','--force','--index-filter',cmd,'--',CANDIDATE_BRANCH],{cwd:dir,stdio:'ignore',env:{...process.env,FILTER_BRANCH_SQUELCH_WARNING:'1',GIT_DIR:join(dir,'.git')}});
      rmSync(join(dir,'.git','lt-redact.json'));rmSync(join(dir,'.git','lt-redact.mjs'));
      clean();
    }
    git(['reset','--quiet','--hard',CANDIDATE_BRANCH],dir);
    // Structural assertions on the output.
    const head=git(['symbolic-ref','HEAD'],dir,{encoding:'utf8'}).trim();
    const refs=git(['for-each-ref','--format=%(refname)'],dir,{encoding:'utf8'}).trim().split('\n').filter(Boolean);
    if(head!=='refs/heads/'+CANDIDATE_BRANCH||refs.length!==1)throw Error('candidate structure invalid: expected exactly one branch '+CANDIDATE_BRANCH+' at HEAD');
    return {source:pre,branch:CANDIDATE_BRANCH,excluded:PUBLICATION_EXCLUDE,redactedPaths:paths,redactedOccurrences:residual.length};
  }catch(e){rmSync(dir,{recursive:true,force:true});throw e;}
}

// ---------- content review beyond paths and harvested values ----------
// Media (screenshots, images, video, PDFs) is never published unreviewed: each
// media blob must be listed in the review ledger by content hash with a reason.
// Lines that state a market amount next to a market term (a possible
// paraphrased observation) must each be reviewed by fingerprint. The ledger
// carries fingerprints and reasons only, never the reviewed text.
export const REVIEW_LEDGER='docs/longtail/publication-review.json';
const MEDIA_EXT=/\.(png|jpe?g|gif|webp|avif|bmp|tiff?|ico|heic|pdf|mp4|m4v|mov|webm|mkv|avi|mp3|wav|ogg)$/i;
export function mediaKind(path,body){
  const h=body.subarray(0,16);
  const sig=[[[0x89,0x50,0x4e,0x47],'png'],[[0xff,0xd8,0xff],'jpeg'],[[0x47,0x49,0x46,0x38],'gif'],[[0x25,0x50,0x44,0x46],'pdf'],[[0x42,0x4d],'bmp'],[[0x1a,0x45,0xdf,0xa3],'webm']];
  for(const [bytes,k] of sig)if(bytes.every((b,i)=>h[i]===b))return k;
  if(h.subarray(0,4).toString('latin1')==='RIFF'&&h.subarray(8,12).toString('latin1')==='WEBP')return 'webp';
  if(h.subarray(4,8).toString('latin1')==='ftyp')return 'mp4/heic';
  if(path&&MEDIA_EXT.test(path))return 'media (by extension)';
  if(path&&/\.svg$/i.test(path)&&/<image\b|data:image\//i.test(body.toString('utf8')))return 'svg with embedded raster';
  return null;
}
const AMOUNT=/(?:[$€£]\s?\d[\d,]*(?:\.\d+)?\s?[kKmMbB]?\b|\b\d[\d,]*(?:\.\d+)?\s?(?:bps|basis points|%|USD|USDC|SOL)\b|\b\d+(?:\.\d+)?\s?(?:[kKmMbB]n?|million|billion)\b)/;
const TERM=/\b(price|priced|prices|reserve|reserves|liquidity|volume|spread|dispersion|deviation|market cap|mcap|tvl|fdv|traded|trading at|quoted|premium|discount|depth|slippage|funding|basis)\b/i;
export const normalizeLine=l=>l.trim().replace(/\s+/g,' ');
export const lineFingerprint=l=>createHash('sha256').update(normalizeLine(l)).digest('hex').slice(0,16);
export function observationLines(text){
  const out=[];
  for(const l of text.split('\n'))if(AMOUNT.test(l)&&TERM.test(l))out.push(lineFingerprint(l));
  return out;
}
export function loadLedger(cwd){
  const p=join(cwd,REVIEW_LEDGER);
  if(!existsSync(p))return {media:new Map(),lines:new Map()};
  const j=JSON.parse(readFileSync(p,'utf8'));
  if(j.format!=='aftermarket-longtail-publication-review-v1')throw Error('unsupported review ledger');
  for(const e of [...j.media,...j.lines])if(!e.reason||e.reason.length<12)throw Error('review ledger entry without a reason');
  return {media:new Map(j.media.map(e=>[e.sha256,e])),lines:new Map(j.lines.map(e=>[e.fingerprint,e]))};
}
// Review every reachable blob of `cwd` (all history). `allowExcluded` skips
// excluded paths (private repository report). Returns findings with paths and
// fingerprints only.
export function review(cwd,ledger,{allowExcluded=false}={}){
  const findings=[];let mediaBlobs=0,observationLinesSeen=0;const usedMedia=new Set(),usedLines=new Set(),seen=new Set();
  for(const b of blobs(cwd)){
    if(allowExcluded&&b.path&&excludedPath(b.path))continue;
    const m=mediaKind(b.path,b.body);
    if(m){
      mediaBlobs++;const h=createHash('sha256').update(b.body).digest('hex');
      if(ledger.media.has(h))usedMedia.add(h);
      else findings.push({rule:'unreviewed-media',kind:m,sha256:h.slice(0,16),path:b.path??'(unnamed blob)'});
      continue;
    }
    if(!isText(b.body))continue;
    for(const f of observationLines(b.body.toString('utf8'))){
      observationLinesSeen++;
      if(ledger.lines.has(f)){usedLines.add(f);continue;}
      const k=(b.path??'')+'|'+f;if(seen.has(k))continue;seen.add(k);
      findings.push({rule:'unreviewed-observation-phrasing',fingerprint:f,path:b.path??'(unnamed blob)'});
    }
  }
  return {mediaBlobs,observationLines:observationLinesSeen,reviewedMediaUsed:usedMedia.size,reviewedLinesUsed:usedLines.size,findings};
}

// ---------- the publication artifact ----------
// The artifact is a git bundle of the candidate. Independent qualification
// clones the bundle into a fresh directory and re-checks it there, so what is
// qualified is exactly what would be handed over.
export function bundleCandidate(dir,out){
  git(['bundle','create','--quiet',out,CANDIDATE_BRANCH],dir);
  return {path:out,sha256:createHash('sha256').update(readFileSync(out)).digest('hex')};
}
export function cloneArtifact(bundle){
  const dir=mkdtempSync(join(tmpdir(),'lt-artifact-'));rmSync(dir,{recursive:true});
  git(['clone','--quiet','--branch',CANDIDATE_BRANCH,bundle,dir],tmpdir());
  git(['bundle','verify','--quiet',bundle],dir,{stdio:'ignore'});
  git(['remote','remove','origin'],dir);
  return dir;
}
export {esc};
