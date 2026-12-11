// Isolation from the frozen RC 09 production deployment and credential hygiene.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync,statSync,existsSync} from 'node:fs';
import {WORKER,PUBLIC_WORKER} from '../scripts/build-longtail-worker.mjs';
import {execFileSync} from 'node:child_process';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
// The private repository also holds the RC 09 code; the Long Tail public snapshot
// (scripts/publication-scope.mjs) does not. RC 09 files are checked where present,
// and their absence is asserted where they are not.
const has=p=>existsSync(new URL('../'+p,import.meta.url));

test('Worker names and rate-limit namespaces never collide with RC 09 production',()=>{
  const PRODUCTION=['example-production-e','example-production-d','example-production-f','example-production-b','example-production-a','example-production-c'];
  for(const w of [WORKER,PUBLIC_WORKER]){assert.match(w.name,/^[a-z0-9]+(-[a-z0-9]+)*$/);assert.ok(!PRODUCTION.includes(w.name));assert.match(w.d1Name,/^[a-z0-9]+(-[a-z0-9]+)*$/);assert.ok(!PRODUCTION.includes(w.d1Name));}
  assert.notEqual(WORKER.name,PUBLIC_WORKER.name);assert.notEqual(WORKER.d1Name,PUBLIC_WORKER.d1Name);
  if(!has('cloudflare.config.ts')){assert.ok(!has('edge/worker.mjs')&&!has('edge/observed'),'no RC 09 Worker code without its configuration');return;}
  const cfg=read('cloudflare.config.ts');
  assert.match(cfg,/"aftermarket-longtail-research":"aftermarket-longtail-"\+profile/);
  assert.doesNotMatch(cfg,/"example-production-c"|"aftermarket-"\+profile/);
  for(const ns of ['5101','5102','5103'])assert.ok(!cfg.includes('"'+ns+'"'),'shared namespace '+ns);
  for(const ns of ['5201','5202','5203'])assert.ok(cfg.includes('"'+ns+'"'));
});
test('the RC 09 production artifact cannot be built from this repository by default',()=>{
  if(!has('scripts/build-observed-worker.mjs')){assert.ok(!has('edge/observed'),'RC 09 observed Worker absent');return;}
  assert.throws(()=>execFileSync(process.execPath,['scripts/build-observed-worker.mjs','/nonexistent-output'],{cwd:new URL('..',import.meta.url),stdio:'pipe',env:{PATH:process.env.PATH}}));
  assert.match(read('scripts/build-observed-worker.mjs'),/AM_RC09_ARTIFACT_BUILD_AUTHORIZED!=='yes'/);
});
test('Long Tail code has no path to production bindings, databases or the edge Worker',()=>{
  for(const f of readdirSync(new URL('../src/longtail/',import.meta.url))){
    const s=read('src/longtail/'+f);
    assert.doesNotMatch(s,/from '\.\.\/\.\.\/edge|postgres|hyperdrive|MARKET_READ|AM_RESEARCH_TOKEN|env\.ASSETS|wrangler/i,f);
  }
});
test('Long Tail assets stay out of the baseline Worker public directory',()=>{
  assert.ok(statSync(new URL('../longtail-terminal/index.html',import.meta.url)).isFile());
  assert.ok(!readdirSync(new URL('../terminal/',import.meta.url)).some(f=>/longtail|charts\.js/.test(f)));
  if(has('vite.config.ts'))assert.match(read('vite.config.ts'),/publicDir:"example-production-f"/);
});
test('no credential material in the tracked tree or Long Tail sources',()=>{
  const files=execFileSync('git',['ls-files','-co','--exclude-standard'],{cwd:new URL('..',import.meta.url),encoding:'utf8'}).split('\n').filter(Boolean)
    .filter(f=>!f.startsWith('node_modules/')&&!/\.(webp|png|lock)$/.test(f)&&f!=='package-lock.json');
  const secret=/\bCG-[A-Za-z0-9]{20,}\b|x-cg-pro-api-key['"]?\s*[:=]\s*['"](?!x-cg-)[A-Za-z0-9-]{16,}|^\s*(?:export\s+)?CG_API_KEY\s*=\s*(?![\"']?\$)\S{8,}|-----BEGIN [A-Z ]*PRIVATE KEY|\bgh[pousr]_[A-Za-z0-9]{30,}/m;
  for(const f of files){let s;try{s=read(f);}catch{continue;}assert.doesNotMatch(s,secret,f);}
  assert.match(read('.gitignore'),/^\.env$/m);
});
