#!/usr/bin/env node
// Qualification gate for commits, pushes and pull requests.
//   pre-commit  credential and forbidden-path scan of the staged tree, then the full test suite
//   pre-push    full test suite and the local history security scan
//   ci          full test suite, tree scan and the public-release report (non-blocking report)
// A failing step exits non-zero, which aborts the commit or push. Install with
// `npm run hooks:install` (sets core.hooksPath to .githooks).
import {execFileSync,spawnSync} from 'node:child_process';

const mode=process.argv[2];
const RULES=[
  ['private-key-header',/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ['github-token',/\b(?:gh[pousr]_[a-zA-Z0-9]{30,}|github_pat_[a-zA-Z0-9_]{30,})\b/],
  ['aws-access-key',/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['service-token',/\b(?:sk-proj-|sk-ant-|xox[baprs]-)[A-Za-z0-9_-]{20,}/],
  ['coingecko-key',/\bCG-[A-Za-z0-9]{20,}\b/],
  ['cloudflare-token',/\b(?:CLOUDFLARE_API_TOKEN|CF_API_TOKEN)\s*[=:]\s*['"]?[A-Za-z0-9_-]{30,}/],
  ['dotenv-secret',/^\s*(?:export\s+)?(?:CG_API_KEY|LT_PAYLOAD_KEY|LT_ADMIN_TOKEN|AM_[A-Z_]*(?:KEY|TOKEN))\s*=\s*['"]?(?!\$)[A-Za-z0-9_+/=-]{16,}/m],
  ['sqlite-binary',/^SQLite format 3\x00/]
];
const FORBIDDEN=/(^|\/)(\.env(?!\.example$)[^/]*|\.dev\.vars[^/]*|payload\.key|[^/]+\.(?:db|db-wal|db-shm|sqlite3?|pem|p12|pfx|key))$|^(data|node_modules|\.wrangler|\.cloudflare|coverage|dist)\//;
// The recorded canary used by tests is not a credential.
const ALLOW=[/CG-canary-/];

const git=args=>execFileSync('git',args,{encoding:'utf8',maxBuffer:64*1024*1024});
function scan(paths,read){
  const findings=[];
  for(const p of paths){
    if(FORBIDDEN.test(p)){findings.push({rule:'forbidden-path',path:p});continue;}
    let text;try{text=read(p);}catch{continue;}
    const clean=ALLOW.reduce((t,a)=>t.replace(new RegExp(a.source+'[A-Za-z0-9-]*','g'),''),text);
    for(const [rule,re] of RULES)if(re.test(clean))findings.push({rule,path:p});
  }
  return findings;
}
const step=(name,cmd,args)=>{
  process.stdout.write('[gate] '+name+'\n');
  const r=spawnSync(cmd,args,{stdio:'inherit',env:{...process.env,NODE_NO_WARNINGS:'1'}});
  if(r.status!==0){console.error('[gate] FAILED: '+name+' — commit/push refused. Fix the failure; do not bypass the hook.');process.exit(1);}
};
const report=(name,findings)=>{
  if(findings.length){console.error('[gate] FAILED: '+name);for(const f of findings)console.error('  '+f.rule+'  '+f.path);process.exit(1);}
  console.log('[gate] '+name+': clean');
};

if(mode==='pre-commit'){
  const staged=git(['diff','--cached','--name-only','--diff-filter=ACMR','-z']).split('\0').filter(Boolean);
  report('staged credential scan ('+staged.length+' files)',scan(staged,p=>git(['show',':'+p])));
  step('full test suite','npm',['test','--silent']);
}else if(mode==='pre-push'){
  step('full test suite','npm',['test','--silent']);
  step('history security scan','node',['scripts/scan-history.mjs']);
}else if(mode==='ci'){
  const tracked=git(['ls-files','-z']).split('\0').filter(Boolean);
  report('tree credential scan ('+tracked.length+' files)',scan(tracked,p=>execFileSync('cat',[p],{encoding:'latin1',maxBuffer:64*1024*1024})));
  step('full test suite','npm',['test','--silent']);
  step('publication report: no live value embedded in HEAD outside the exclusions','node',['scripts/longtail-publication.mjs','report']);
  spawnSync('node',['scripts/public-release-check.mjs','--report'],{stdio:'inherit'});
}else{console.error('usage: longtail-gate <pre-commit|pre-push|ci>');process.exit(2);}
