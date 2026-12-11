#!/usr/bin/env node
// Sanitized publication candidate for AFTERMARKET-LONGTAIL (DATA-RIGHTS R10).
// Builds locally, never pushes, never adds a remote. The repository stays
// private; publication itself is a separate founder decision (AGENTS.md §10–11).
//
//   node scripts/longtail-publication.mjs report
//        harvest live values from every version of restricted material and list
//        where they occur outside the publication exclusions (HEAD and history)
//   node scripts/longtail-publication.mjs qualify <new-dir> [--evidence <dir>] [--commit <rev>] [--scope longtail-public]
//        (--scope longtail-public: single-commit Long Tail snapshot with a neutral
//        author, generated README, LICENSE, NOTICE; see publication-scope.mjs)
//        preflight (rejects shallow or unresolvable sources and unavailable test
//        dependencies before any output), build the candidate pinned to the
//        exact commit (detached checkouts supported) and its bundle in a
//        staging directory, qualify the bundle independently in a fresh clone
//        (paths, embedded live values, media and observation-phrasing review,
//        credentials, test suite), and only then release <new-dir> (candidate/,
//        candidate.bundle, publication-manifest.json, publication-tests.tap)
//        in one atomic rename. A failure at any stage leaves nothing there.
//   node scripts/longtail-publication.mjs verify <release-dir> | <artifact.bundle> [--evidence <dir>]
//        release check (complete, unaltered, never a staging directory) and
//        independent re-qualification; a bare bundle gets content checks only
import {execFileSync} from 'node:child_process';
import {existsSync,statSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {harvest,scan,review,loadLedger,REVIEW_LEDGER,PUBLICATION_EXCLUDE,PUBLIC_CONSTANTS} from './publication-lib.mjs';
import {headScan,verifyArtifact,writeEvidence,qualifyPublication,verifyRelease,isStagingPath} from './publication-qualify.mjs';

const root=process.cwd();
const git=(args,cwd)=>execFileSync('git',args,{cwd,encoding:'utf8',maxBuffer:256*1024*1024}).trim();
const [cmd,arg]=process.argv.slice(2);
const opt=name=>{const i=process.argv.indexOf(name);return i>0?process.argv[i+1]:null;};

if(cmd==='report'){
  const h=harvest(root);
  const head=headScan(root,h.tokens);
  const all=scan(root,h.tokens,{allowExcluded:true}).findings;
  const r=review(root,loadLedger(root),{allowExcluded:true});
  console.log(JSON.stringify({check:'publication-report',harvestedValues:h.tokens.size,restrictedSources:h.sources,publicConstantsAllowed:Object.values(PUBLIC_CONSTANTS),
    excluded:PUBLICATION_EXCLUDE,embeddedInHead:head,embeddedInHistoryOutsideExclusions:all.length,
    review:{mediaBlobs:r.mediaBlobs,observationLines:r.observationLines,unreviewed:r.findings},
    note:'History occurrences of harvested values outside the exclusions are redacted by the candidate build; HEAD occurrences and unreviewed media or observation phrasing must be fixed at source or reviewed in '+REVIEW_LEDGER+'.'},null,1));
  process.exit(head.length||r.findings.length?1:0);
}else if(cmd==='qualify'){
  // Staged: outputs appear only after independent verification passes; any
  // failure leaves neither <new-dir> nor <new-dir>.bundle (publication-qualify.mjs).
  if(!arg)throw Error('usage: qualify <new empty directory>');
  const evidence=opt('--evidence')?resolve(opt('--evidence')):null;
  let manifest;
  try{manifest=qualifyPublication({root,out:arg,commit:opt('--commit')??'HEAD',evidence,scope:opt('--scope')});}
  catch(e){
    // Rejected before any output (usage, preflight, dependencies, embedded values).
    manifest={format:'aftermarket-longtail-publication-v3',verdict:'NOT qualified',artifact:{published:false},
      failure:{phase:'preflight',reason:String(e.message).split('\n')[0].slice(0,300),outputs:'none (rejected before any output)'},
      outputs:{release:existsSync(resolve(arg))}};
    writeEvidence(evidence,manifest,'');
  }
  console.log(JSON.stringify(manifest,null,1));
  process.exit(manifest.verdict.startsWith('sanitized')?0:1);
}else if(cmd==='verify'){
  const target=resolve(arg??'');
  if(!arg||!existsSync(target))throw Error('usage: verify <release-dir> | <artifact.bundle>');
  // Nothing inside a staging directory is ever accepted.
  if(isStagingPath(target)){console.error('refused: '+target+' is inside a staging directory (an interrupted or unqualified run), not a release');process.exit(1);}
  const ev=opt('--evidence')?resolve(opt('--evidence')):null,src=git(['rev-parse','HEAD'],root);
  if(statSync(target).isDirectory()){
    // The same acceptance check as the library: verifyRelease -> checkRelease.
    const r=verifyRelease(target,{root});
    const manifest={format:'aftermarket-longtail-publication-verify-v3',sourceCommit:src,...r,tap:undefined};
    writeEvidence(ev,manifest,r.tap);
    console.log(JSON.stringify(manifest,null,1));
    process.exit(r.accepted?0:1);
  }
  const h=harvest(root);
  const v=verifyArtifact(target,{root,tokens:h.tokens,ledger:loadLedger(root)});
  const ok=v.qualified;
  const manifest={format:'aftermarket-longtail-publication-verify-v3',sourceCommit:src,...v,tap:undefined,
    verdict:ok?'artifact independently qualified (bundle only; not a release check)':'NOT qualified'};
  writeEvidence(ev,manifest,v.tap);
  console.log(JSON.stringify(manifest,null,1));
  process.exit(ok?0:1);
}else{
  console.error('usage: longtail-publication.mjs report | qualify <new-dir> [--evidence <dir>] [--commit <rev>] | verify <release-dir>|<bundle> [--evidence <dir>]');process.exit(2);
}
