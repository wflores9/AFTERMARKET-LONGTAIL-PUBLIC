// Long Tail-scoped public snapshot (LT-RELEASE-01, findings P1 and P3).
//
// The full-history candidate (publication-lib.mjs buildCandidate) preserves
// every commit, so it carries the author metadata of the private history and
// the whole AFTERMARKET codebase. The public snapshot is instead a single
// commit that holds only Long Tail and the files it needs:
//   - the import closure of the Long Tail entry points (Workers, CLIs, build,
//     qualification and publication scripts, the Long Tail tests), plus every
//     repository file those files name by path (static assets, docs, fixtures
//     that are not restricted);
//   - the Long Tail public documentation, the review ledger and lockfiles;
//   - a generated README, LICENSE (MIT, proposed) and NOTICE, and package.json
//     reduced to the scripts whose files are present.
// The commit is authored by a neutral identity with the source commit's date,
// so the same source commit always yields the same snapshot ids. The private
// repository and its history are untouched. Publication exclusions apply as
// for the full candidate; the snapshot is then qualified by the same
// independent verification (verifyArtifact).
import {execFileSync} from 'node:child_process';
import {mkdirSync,writeFileSync,existsSync,rmSync,chmodSync,readFileSync} from 'node:fs';
import {dirname,join,posix} from 'node:path';
import {preflight,excludedPath,scan,CANDIDATE_BRANCH,PUBLICATION_EXCLUDE} from './publication-lib.mjs';

export const SCOPE='longtail-public';
export const PUBLIC_IDENTITY=Object.freeze({name:'AFTERMARKET',email:'noreply@aftermarket.invalid'});
// Entry points whose import closure defines the product.
export const ENTRY_GLOBS=[/^edge\/longtail\/[^/]+\.mjs$/,/^src\/longtail-(cli|store-cli)\.mjs$/,/^scripts\/(build-longtail-worker|longtail-[a-z-]+|publication-[a-z-]+|scan-history|verify-lock)\.mjs$/,/^test\/longtail-[a-z-]+\.test\.mjs$/];
// Files included as they are (when present and not excluded).
export const INCLUDE=['package-lock.json','.gitignore','.githooks/pre-commit',
  'docs/longtail/METHODOLOGY.md','docs/longtail/DATA-RIGHTS.md','docs/longtail/publication-review.json',
  'docs/longtail/release/TERMS-AND-PRIVACY-DRAFT.md','docs/longtail/release/COINGECKO-PERMISSION-REQUEST.md'];
// Internal operating records and RC 09 code: never in the public snapshot.
export const INTERNAL=['docs/longtail/release/private-resource-names.json','scripts/build-observed-worker.mjs','docs/longtail/README.md','docs/longtail/ISOLATION.md','docs/longtail/release/RELEASE.md','docs/longtail/release/HOSTED-ACCEPTANCE.md','docs/longtail/release/SUBMISSION.md'];
// RC 09 production code and configuration: never followed, even when a Long Tail
// file names it (for example an isolation test asserting its absence).
export const RC09=/^(edge\/worker\.mjs|edge\/observed\/|cloudflare\.config|vite\.config|wrangler|src\/(research|derivatives|postgres|terminal)|scripts\/(build-observed-worker|qualify-observed-worker)\.mjs)/;
export const GENERATED=['README.md','LICENSE','NOTICE','package.json','.env.example'];
// Private resource names (staging Worker and databases, rate-limit namespace,
// RC 09 production scripts) are kept in an internal file of the private
// repository, never in shipped code. Each is replaced by a generic placeholder
// in every shipped text file; any residue anywhere in the artifact (content,
// binary files, paths or commit metadata) fails the build closed.
export const PRIVATE_NAMES_FILE='docs/longtail/release/private-resource-names.json';
const NAME_EDGE='A-Za-z0-9_-';
export function loadPrivateNames(raw){
  if(raw===null)return [];
  const doc=JSON.parse(raw);
  if(doc?.format!=='aftermarket-longtail-private-names-v1'||!Array.isArray(doc.names))throw Error('private resource names file invalid');
  const names=doc.names.map(n=>{
    if(typeof n?.value!=='string'||n.value.length<4||typeof n.placeholder!=='string'||!/^[a-z0-9-]+$/.test(n.placeholder)||!['token','quoted'].includes(n.match??'token'))
      throw Error('private resource name entry invalid');
    return {value:n.value,placeholder:n.placeholder,match:n.match??'token'};
  });
  // Longest first, so a name that contains another is replaced whole.
  return names.sort((a,b)=>b.value.length-a.value.length);
}
const esc=v=>v.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const patternOf=n=>n.match==='quoted'?new RegExp('([\'"])'+esc(n.value)+'\\1','g'):new RegExp('(?<!['+NAME_EDGE+'])'+esc(n.value)+'(?!['+NAME_EDGE+'])','g');
export function redactNames(text,names){
  let count=0;
  for(const n of names)text=text.replace(patternOf(n),(m,q)=>{count++;return n.match==='quoted'?q+n.placeholder+q:n.placeholder;});
  return {text,count};
}
const TEXT_FILE=/\.(mjs|js|cjs|json|md|html|css|svg|txt|yml|yaml|example)$|(^|\/)(\.gitignore|pre-commit|LICENSE|NOTICE)$/;
// Every occurrence of a private value, in any form, anywhere in the artifact.
export function residualNames(dir,names){
  const found=[];
  if(!names.length)return found;
  const meta=git(['log','--all','--format=%an%n%ae%n%cn%n%ce%n%B'],dir);
  const paths=git(['ls-files','-z'],dir).split('\0').filter(Boolean);
  for(const n of names){
    if(patternOf(n).test(meta))found.push({where:'commit metadata'});
    for(const p of paths){
      // Quoted names are common words ("example-production-f", "example-production-e") that are also public
      // directory and file names, so paths are checked for token names only.
      if(n.match==='token'&&patternOf(n).test(p))found.push({where:p});
      else if(patternOf(n).test(readFileSync(join(dir,p),'latin1')))found.push({where:p});
    }
  }
  return found;
}

const git=(args,cwd,opts={})=>execFileSync('git',args,{cwd,encoding:'utf8',maxBuffer:512*1024*1024,...opts});
const IMPORT=/(?:^|[;\s])(?:import|export)\s*(?:[^'"`;]*?\sfrom\s*)?['"](\.{1,2}\/[^'"]+)['"]|import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;
const PATHREF=/['"`]((?:src|edge|scripts|test|docs|longtail-terminal|terminal)\/[A-Za-z0-9._/-]+\.[a-z0-9]+)['"`]/g;

// Files of the source commit with their modes.
function treeOf(source,commit){
  const out=new Map();
  for(const rec of git(['ls-tree','-r','-z','--full-tree',commit],source).split('\0').filter(Boolean)){
    const meta=rec.slice(0,rec.indexOf('\t')),path=rec.slice(rec.indexOf('\t')+1);out.set(path,meta.split(' ')[0]);
  }
  return out;
}
const read=(source,commit,path)=>execFileSync('git',['show',commit+':'+path],{cwd:source,maxBuffer:64*1024*1024});

// The scoped file set for a source commit: closure of imports and path references.
export function scopeFiles(source,commit){
  const tree=treeOf(source,commit),keep=new Set(),queue=[];
  const add=p=>{if(tree.has(p)&&!excludedPath(p)&&!INTERNAL.includes(p)&&!RC09.test(p)&&!keep.has(p)){keep.add(p);queue.push(p);}};
  for(const p of tree.keys())if(ENTRY_GLOBS.some(re=>re.test(p)))add(p);
  for(const p of INCLUDE)add(p);
  while(queue.length){
    const p=queue.shift();
    if(!/\.(mjs|js|json|html|css)$/.test(p))continue;
    const text=read(source,commit,p).toString('utf8');
    if(/\.(mjs|js)$/.test(p))for(const m of text.matchAll(IMPORT)){const spec=m[1]??m[2];add(posix.normalize(posix.join(posix.dirname(p),spec)));}
    for(const m of text.matchAll(PATHREF))add(m[1]);
    // Static assets named by the router or pages relative to their own directory.
    if(/\.(html|css)$/.test(p))for(const m of text.matchAll(/(?:href|src)="\/?([A-Za-z0-9._-]+\.(?:css|js|svg|webp|png))"/g))add(posix.join(posix.dirname(p),m[1]));
  }
  return {files:[...keep].sort(),tree};
}

export function publicReadme(){
  return `# AFTERMARKET Long Tail

Lifecycle intelligence for long-tail crypto markets: launchpad survival, liquidity resilience and comparable-market research, built on the CoinGecko API.

Powered by CoinGecko: <https://www.coingecko.com/en/api>

## Research experiences

- **Launchpad Survival Observatory**: newly listed pools on a network, their age, liquidity and survival bands, with history from stored snapshots only.
- **Market Fingerprint**: a market's hourly behaviour profile, with explicit coverage and missing hours, and comparison with a second market on shared hours.
- **Venue Dislocation**: venue prices against the provider aggregate, one vote per venue identity, with classification rules shown.
- **Tokenized equities**: tokenized-stock markets against their reference, from the same evidence.
- **Evidence**: every provider response is receipted by SHA-256 in a hash chain; analyses carry a seal that can be recomputed.

Missing data is shown as missing. Values are never interpolated or invented. Prices from the provider are observations, not advice.

## Run locally

Requires Node.js 22.16 or later (below 23).

\`\`\`sh
npm ci
CG_API_KEY=<your CoinGecko API key> CG_API_PLAN=pro npm run longtail   # http://127.0.0.1:4180 (LT_NO_STORE=1 for live-only)
npm test
\`\`\`

The API key stays on the server. It is never sent to the browser, written to disk or logged.

## How the CoinGecko API is used

CoinGecko data is the core of every view. The server calls only an allowlisted set of CoinGecko Pro API endpoints, with the key server-side:

- \`/onchain/networks/{network}/new_pools\` and \`trending_pools\`: the cross-section behind the Observatory (pool age, reserve, turnover, venue concentration).
- \`/onchain/networks/{network}/pools/{address}\`, \`pools/multi/...\` and \`pools/{address}/ohlcv/hour|day\`: pool detail and hourly series for the Market Fingerprint.
- \`/onchain/networks/{network}/tokens/{address}/pools\`, \`/coins/{id}/tickers\`, \`/coins/{id}\` and \`/exchanges/{id}\`: venue prices and venue classification for Venue Dislocation and the tokenized-equities board.
- \`/coins/markets\`, \`/coins/{id}/market_chart\`, \`/search\` and \`/onchain/networks\`: comparison series, lookup and network list.

Every response gets a receipt (resource, time, status, size and SHA-256) in a hash chain. Analyses are sealed so they can be recomputed. Derived values are cached for at most 24 hours. Raw responses are not stored. Data is attributed "Powered by CoinGecko" with a link wherever it is shown.

## How Solana is used

Solana is the default network and the focus of the research. The Observatory reads new and trending Solana DEX pools: pool and token addresses, launch times, reserves and the DEX each pool trades on. The Market Fingerprint profiles a Solana pool's hourly behaviour. Venue Dislocation compares Solana DEX venues for a token, including tokenized equities issued on Solana, against centralized venues and the provider aggregate. Solana addresses are shown as they appear onchain. Other networks are available for comparison.

## Screenshots

Captured from the running product: \`docs/screenshots/\` (added at publication).

## Profiles

- \`edge/longtail/worker.mjs\`: private staging Worker behind Cloudflare Access.
- \`edge/longtail/public-worker.mjs\`: public read-only Worker. It allows anonymous GET only, has no admin routes, withholds provider payloads, applies a per-client rate limit and a daily provider budget, keeps at most 24 hours of provider data and never runs scheduled collection.

Build either with \`node scripts/build-longtail-worker.mjs [--profile public] <out-dir>\`. The configuration in \`scripts/build-longtail-worker.mjs\` uses placeholder resource names: set your own Worker, D1 database and rate-limit namespace before deploying.

## Built during the hackathon

The repository started on 1 December 2026, and Long Tail was built from 8 December 2026. Its research engines, store, Workers, interface and qualification tooling are all new work.

## Data and licensing

Market data comes from CoinGecko and is subject to the CoinGecko API terms. It is not covered by this repository's license. See \`docs/longtail/DATA-RIGHTS.md\` and \`docs/longtail/METHODOLOGY.md\`.

The source code is offered under the MIT License (\`LICENSE\`). Names, logos and marks are not licensed (\`NOTICE\`).

This software provides market research only. It does not execute trades, provide exchange or custody services, or give investment advice.
`;
}
export const ENV_EXAMPLE=`# AFTERMARKET Long Tail: example configuration. Never commit a real key.
# Set CG_API_KEY through your shell or secret manager (any CoinGecko paid plan key, used against the Pro API).
CG_API_PLAN=pro
# CG_API_KEY=
# Local server
LT_HOST=127.0.0.1
LT_PORT=4180
# Provider budget (requests); cannot exceed the plan
LT_CG_PER_MINUTE=60
LT_CG_PER_DAY=5000
LT_CG_CACHE_MS=60000
# LT_NO_STORE=1 runs live-only without the local store
# Retention beyond the 24-hour cache, payload retention and scheduled collection stay off
# unless the data provider grants them in writing:
# LT_HISTORY_RETENTION_APPROVED=yes
# LT_PAYLOAD_RETENTION_APPROVED=yes
# LT_COLLECTION_AUTHORIZED=yes
`;
export const LICENSE_TEXT=`MIT License

Copyright (c) 2026 William Flores

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;
export const NOTICE_TEXT=`AFTERMARKET Long Tail
Copyright (c) 2026 William Flores
AFTERMARKET — A Flores Lab Project. Flores Lab is not a registered company or
separate legal entity; the copyright holder is William Flores, an individual.

Trademarks. The AFTERMARKET name, the segmented-A mark and the brand artwork
(terminal/brand-mark.svg, terminal/brand-mark-reversed.svg,
terminal/favicon.svg) identify AFTERMARKET. The MIT License grants no right to
use them other than to describe the origin of the software.

Market data. Data shown by the software is supplied by CoinGecko
(https://www.coingecko.com/en/api) under the CoinGecko API terms. It is not
part of this repository and is not covered by its license. Displays must keep
the "Powered by CoinGecko" attribution and link.

Third-party software. Dependencies are listed in package.json and
package-lock.json and are distributed under their own licenses.
`;

// package.json with only the scripts whose referenced files are in the snapshot.
export function publicPackage(raw,files){
  const pkg=JSON.parse(raw),set=new Set(files);
  const scripts={};
  for(const [k,v] of Object.entries(pkg.scripts??{})){
    const refs=[...v.matchAll(/\b((?:src|scripts|test|edge)\/[A-Za-z0-9._/-]+\.mjs)\b/g)].map(m=>m[1]);
    if(k==='test'||(refs.length&&refs.every(r=>set.has(r))))scripts[k]=v;
  }
  if(set.has('.githooks/pre-commit'))scripts['hooks:install']='git config core.hooksPath .githooks';
  return JSON.stringify({...pkg,scripts,license:'MIT'},null,2)+'\n';
}

// Build the single-commit snapshot in <dir> on branch `publication`.
export function buildScopedCandidate(source,dir,tokens,{commit='HEAD'}={}){
  const pre=preflight(source,commit);
  if(existsSync(dir))throw Error('publication build rejected: output directory already exists');
  try{
    const {files,tree}=scopeFiles(source,pre.commit);
    const date=git(['show','-s','--format=%cI',pre.commit],source).trim();
    mkdirSync(dir,{recursive:true});
    git(['init','--quiet','-b',CANDIDATE_BRANCH],dir);
    const names=loadPrivateNames(tree.has(PRIVATE_NAMES_FILE)?read(source,pre.commit,PRIVATE_NAMES_FILE).toString('utf8'):null);
    let redactedNames=0;
    for(const p of files){
      const target=join(dir,p);mkdirSync(dirname(target),{recursive:true});
      let bytes=read(source,pre.commit,p);
      if(names.length&&TEXT_FILE.test(p)){const r=redactNames(bytes.toString('utf8'),names);bytes=Buffer.from(r.text,'utf8');redactedNames+=r.count;}
      writeFileSync(target,bytes);
      if(tree.get(p)==='100755')chmodSync(target,0o755);
    }
    writeFileSync(join(dir,'README.md'),publicReadme());
    writeFileSync(join(dir,'LICENSE'),LICENSE_TEXT);
    writeFileSync(join(dir,'NOTICE'),NOTICE_TEXT);
    writeFileSync(join(dir,'.env.example'),ENV_EXAMPLE);
    writeFileSync(join(dir,'package.json'),publicPackage(read(source,pre.commit,'package.json').toString('utf8'),files));
    const env={...process.env,GIT_AUTHOR_NAME:PUBLIC_IDENTITY.name,GIT_AUTHOR_EMAIL:PUBLIC_IDENTITY.email,GIT_COMMITTER_NAME:PUBLIC_IDENTITY.name,
      GIT_COMMITTER_EMAIL:PUBLIC_IDENTITY.email,GIT_AUTHOR_DATE:date,GIT_COMMITTER_DATE:date};
    git(['-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false','add','--all'],dir);
    git(['-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false','commit','--quiet','--no-verify','-m','AFTERMARKET Long Tail public snapshot'],dir,{env});
    // Fail closed on any embedded live value: the snapshot has no older blobs to redact.
    const residual=scan(dir,tokens).findings;
    if(residual.length)throw Error('scoped snapshot holds restricted material: '+[...new Set(residual.map(f=>f.path))].join(', '));
    const leaks=residualNames(dir,names);
    if(leaks.length)throw Error('scoped snapshot holds private resource names: '+[...new Set(leaks.map(f=>f.where))].join(', '));
    const refs=git(['for-each-ref','--format=%(refname)'],dir).trim().split('\n').filter(Boolean);
    if(refs.length!==1||refs[0]!=='refs/heads/'+CANDIDATE_BRANCH)throw Error('candidate structure invalid');
    return {source:pre,branch:CANDIDATE_BRANCH,scope:SCOPE,files:files.length+GENERATED.length,generated:GENERATED,identity:PUBLIC_IDENTITY,
      excluded:[...PUBLICATION_EXCLUDE,...INTERNAL],redactedPaths:[],redactedOccurrences:0,privateNames:names.length,privateNamesReplaced:redactedNames};
  }catch(e){rmSync(dir,{recursive:true,force:true});throw e;}
}
