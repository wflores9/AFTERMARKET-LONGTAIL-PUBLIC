#!/usr/bin/env node
// Public-release check for CoinGecko-restricted material (see docs/longtail/DATA-RIGHTS.md).
// Recorded provider responses, screenshots of provider data and evidence
// bundles are licensed for this private research use only. Nothing under the
// restricted paths may appear in any history intended for public release.
//
//   node scripts/public-release-check.mjs            fail if restricted material is in HEAD or history
//   node scripts/public-release-check.mjs --report   print the findings, exit 0
//   node scripts/public-release-check.mjs --build <dir>
//        clone this repository into <dir> (local only, never pushed) and rewrite
//        its history without the restricted paths, then re-check the result.
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';

import {RESTRICTED,harvest,buildCandidate,scan} from './publication-lib.mjs';
export {RESTRICTED};
const RESTRICTED_RE=new RegExp('^('+RESTRICTED.map(p=>p.replace(/[.*+?^${}()|[\]\\/]/g,'\\$&')).join('|')+')');
const git=(args,cwd)=>execFileSync('git',args,{encoding:'utf8',cwd,maxBuffer:256*1024*1024});

export function findings(cwd=process.cwd()){
  const head=git(['ls-files'],cwd).split('\n').filter(p=>RESTRICTED_RE.test(p));
  const history=new Set();
  for(const line of git(['log','--all','--name-only','--format='],cwd).split('\n'))if(RESTRICTED_RE.test(line))history.add(line);
  return {head,history:[...history].sort()};
}

const args=process.argv.slice(2);
if(args[0]==='--build'){
  // Superseded by scripts/longtail-publication.mjs qualify, which also scans
  // embedded live values and runs the suite on the candidate. Kept as an alias.
  const dir=resolve(args[1]??'');
  if(!args[1]||existsSync(dir))throw Error('usage: --build <new empty directory>');
  const h=harvest(process.cwd());
  const built=buildCandidate(process.cwd(),dir,h.tokens);
  const f=findings(dir),s=scan(dir,h.tokens);
  console.log(JSON.stringify({sanitized:dir,remote:'none (local only)',restrictedInHead:f.head.length,restrictedInHistory:f.history.length,embeddedFindings:s.findings.length,redactedPaths:built.redactedPaths},null,1));
  process.exit(f.head.length||f.history.length||s.findings.length?1:0);
}
const f=findings();
console.log(JSON.stringify({check:'public-release',restricted:RESTRICTED,inHead:f.head.length,inHistory:f.history.length,
  verdict:f.head.length||f.history.length?'NOT releasable: restricted CoinGecko material present (private repository use only)':'no restricted paths found',
  sample:[...f.history].slice(0,10)},null,1));
if(!args.includes('--report')&&(f.head.length||f.history.length))process.exit(1);
