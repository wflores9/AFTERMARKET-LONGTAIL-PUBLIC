// LT-RELEASE-01 P1/P3: the Long Tail public snapshot holds only Long Tail and
// its dependencies, authored by a neutral identity, deterministic per source
// commit, with the generated README, LICENSE and NOTICE.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {scopeFiles,buildScopedCandidate,publicPackage,PUBLIC_IDENTITY,INTERNAL,LICENSE_TEXT,NOTICE_TEXT,publicReadme} from '../scripts/publication-scope.mjs';
import {excludedPath,CANDIDATE_BRANCH} from '../scripts/publication-lib.mjs';

const root=new URL('..',import.meta.url).pathname;
const git=(a,cwd,env)=>execFileSync('git',a,{cwd,encoding:'utf8',env:env?{...process.env,...env}:process.env}).trim();

test('scope of this repository: Long Tail closure only, no RC 09 code, no internal or restricted files',()=>{
  const {files}=scopeFiles(root,'HEAD');
  for(const f of ['edge/longtail/worker.mjs','edge/longtail/access.mjs','src/longtail/router.mjs','src/longtail-cli.mjs','longtail-terminal/index.html','longtail-terminal/longtail.js',
    'terminal/terminal.css','terminal/favicon.svg','scripts/build-longtail-worker.mjs','scripts/scan-history.mjs','package-lock.json','docs/longtail/publication-review.json'])
    assert.ok(files.includes(f),'included: '+f);
  for(const f of files){
    assert.ok(!excludedPath(f),'restricted path excluded: '+f);
    assert.ok(!INTERNAL.includes(f),'internal file excluded: '+f);
    assert.doesNotMatch(f,/^(edge\/observed|edge\/worker\.mjs|cloudflare\.config|vite\.config|src\/(research|derivatives|postgres|terminal)|docs\/rc|\.github\/)/,'outside Long Tail: '+f);
  }
  // Shared modules come in only through the import closure.
  for(const f of files.filter(f=>/^src\/[^/]+\.mjs$/.test(f)))assert.match(f,/^src\/(longtail-cli|longtail-store-cli|intelligence|provider|lifecycle)\.mjs$/,f);
});

test('public package.json keeps dependencies and only the scripts whose files ship',()=>{
  const raw=readFileSync(join(root,'package.json'),'utf8');
  const {files}=scopeFiles(root,'HEAD');
  const pkg=JSON.parse(publicPackage(raw,files)),src=JSON.parse(raw);
  assert.deepEqual(pkg.dependencies,src.dependencies);assert.deepEqual(pkg.devDependencies,src.devDependencies);assert.deepEqual(pkg.overrides,src.overrides);
  assert.equal(pkg.license,'MIT');assert.equal(pkg.scripts.test,'node --test');
  for(const [k,v] of Object.entries(pkg.scripts))for(const m of v.matchAll(/\b((?:src|scripts|test|edge)\/[A-Za-z0-9._/-]+\.mjs)\b/g))assert.ok(files.includes(m[1]),k+' references '+m[1]);
  for(const k of ['ingest','derivatives','build','import:postgres'])assert.equal(pkg.scripts[k],undefined,k);
});

test('generated license texts: MIT grant, copyright, marks and provider data outside the license, attribution kept',()=>{
  assert.match(LICENSE_TEXT,/^MIT License\n\nCopyright \(c\) 2026 William Flores\n/);
  assert.match(LICENSE_TEXT,/THE SOFTWARE IS PROVIDED "AS IS"/);
  assert.match(NOTICE_TEXT,/grants no right to\nuse them/);assert.match(NOTICE_TEXT,/not covered by its license/);
  const readme=publicReadme();
  assert.match(readme,/Powered by CoinGecko: <https:\/\/www\.coingecko\.com\/en\/api>/);
  assert.match(readme,/not covered by this repository's license/);
  assert.doesNotMatch(readme+NOTICE_TEXT,/@(?!coingecko)[a-z0-9-]+\.[a-z]{2,}|workers\.dev|[0-9a-f]{8}-[0-9a-f]{4}-/i,'no addresses, hosts or infrastructure ids');
});

test('snapshot build: one commit by the neutral identity, deterministic, exclusions applied',()=>{
  const dir=mkdtempSync(join(tmpdir(),'lt-scope-'));
  try{
    const src=join(dir,'src-repo');mkdirSync(src);
    git(['init','--quiet','-b','work'],src);
    const put=(p,s)=>{mkdirSync(dirname(join(src,p)),{recursive:true});writeFileSync(join(src,p),s);};
    put('package.json',JSON.stringify({name:'x',type:'module',scripts:{test:'node --test',longtail:'node src/longtail-cli.mjs',other:'node src/other.mjs'}}));
    put('package-lock.json','{}');put('.gitignore','node_modules/\n');
    put('src/longtail-cli.mjs',"import {a} from './longtail/a.mjs';\nconsole.log(a);\n");
    put('src/longtail/a.mjs',"export const a=1;// ref 0123456789abcdef01234567\n");
    put('src/other.mjs',"export const unrelated=1;\n");
    put('test/longtail-x.test.mjs',"import test from 'node:test';import '../src/longtail/a.mjs';test('x',()=>{});\n");
    put('test/longtail.test.mjs',"// excluded: embeds observed values\n");
    put('docs/longtail/ISOLATION.md','internal\n');put('docs/longtail/METHODOLOGY.md','method\n');
    const env={GIT_AUTHOR_NAME:'Private Person',GIT_AUTHOR_EMAIL:'private@example.test',GIT_COMMITTER_NAME:'Private Person',GIT_COMMITTER_EMAIL:'private@example.test',
      GIT_AUTHOR_DATE:'2026-12-01T00:00:00Z',GIT_COMMITTER_DATE:'2026-12-01T00:00:00Z'};
    git(['add','-A'],src);git(['-c','core.hooksPath=/dev/null','commit','--quiet','-m','private message'],src,env);
    const a=buildScopedCandidate(src,join(dir,'a'),new Map()),b=buildScopedCandidate(src,join(dir,'b'),new Map());
    const A=join(dir,'a'),B=join(dir,'b');
    assert.equal(git(['rev-parse','HEAD'],A),git(['rev-parse','HEAD'],B),'same source commit, same snapshot id');
    assert.equal(git(['rev-list','--all','--count'],A),'1');
    assert.equal(git(['for-each-ref','--format=%(refname)'],A),'refs/heads/'+CANDIDATE_BRANCH);
    // Dates compared as instants: git versions render UTC as Z or +00:00.
    const at=String(Date.parse('2026-12-01T00:00:00Z')/1000);
    assert.equal(git(['log','-1','--format=%an <%ae>|%cn <%ce>|%at|%ct|%s'],A),`${PUBLIC_IDENTITY.name} <${PUBLIC_IDENTITY.email}>|${PUBLIC_IDENTITY.name} <${PUBLIC_IDENTITY.email}>|${at}|${at}|AFTERMARKET Long Tail public snapshot`);
    const files=git(['ls-files'],A).split('\n');
    assert.deepEqual(files.sort(),['.env.example','.gitignore','LICENSE','NOTICE','README.md','docs/longtail/METHODOLOGY.md','package-lock.json','package.json','src/longtail-cli.mjs','src/longtail/a.mjs','test/longtail-x.test.mjs'].sort());
    // The shipped .env.example is Long Tail only and holds no key; the README carries the track's sections.
    const envx=readFileSync(join(A,'.env.example'),'utf8');
    assert.match(envx,/^# CG_API_KEY=$/m);assert.doesNotMatch(envx,/^CG_API_KEY=/m);
    assert.doesNotMatch(envx,/HELIUS|ORBITFLARE|DRIFT|JUPITER|DATABASE_URL|POSTGRES/i);
    const readme=readFileSync(join(A,'README.md'),'utf8');
    for(const h of ['## How the CoinGecko API is used','## How Solana is used','## Built during the hackathon','## Screenshots'])assert.ok(readme.includes(h),h);
    assert.deepEqual(JSON.parse(readFileSync(join(A,'package.json'),'utf8')).scripts,{test:'node --test',longtail:'node src/longtail-cli.mjs'});
    assert.equal(git(['log','--all','--format=%an%ae%cn%ce%B'],A).includes('Private'),false,'no private metadata');
    assert.equal(a.scope,'longtail-public');assert.equal(b.identity.email,PUBLIC_IDENTITY.email);
    // A restricted value in a shipped file fails the build closed and leaves nothing.
    assert.throws(()=>buildScopedCandidate(src,join(dir,'c'),new Map([['0123456789abcdef01234567','receipt-id']])),/restricted material/);
    assert.ok(!existsSync(join(dir,'c')));
  }finally{rmSync(dir,{recursive:true,force:true});}
});

// ---------- LT-RELEASE-01 closure, finding 3: private resource names ----------
import {loadPrivateNames,redactNames,PRIVATE_NAMES_FILE} from '../scripts/publication-scope.mjs';

test('private resource names: replaced by placeholders in every shipped text file; the names file never ships; residue fails closed',()=>{
  const dir=mkdtempSync(join(tmpdir(),'lt-names-'));
  try{
    const src=join(dir,'src-repo');mkdirSync(src);
    git(['init','--quiet','-b','work'],src);
    const put=(p,s)=>{mkdirSync(dirname(join(src,p)),{recursive:true});writeFileSync(join(src,p),s);};
    put('package.json',JSON.stringify({name:'x',type:'module',scripts:{test:'node --test'}}));put('package-lock.json','{}');
    put(PRIVATE_NAMES_FILE,JSON.stringify({format:'aftermarket-longtail-private-names-v1',names:[
      {value:'acme-private-staging',placeholder:'example-staging'},{value:'acme-private-staging-db',placeholder:'example-staging-db'},{value:'7777',placeholder:'1000',match:'quoted'}]}));
    put('edge/longtail/w.mjs',"export const W={name:'acme-private-staging',db:'acme-private-staging-db',ns:'7777',price:17777};\n");
    put('docs/longtail/METHODOLOGY.md','Deployed as acme-private-staging; limit 7777 is a number, not a namespace.\n');
    put('test/longtail-y.test.mjs',"import {W} from '../edge/longtail/w.mjs';import test from 'node:test';test('y',()=>{});\n");
    git(['add','-A'],src);git(['-c','core.hooksPath=/dev/null','commit','--quiet','-m','private'],src,{GIT_AUTHOR_NAME:'P',GIT_AUTHOR_EMAIL:'p@example.test',GIT_COMMITTER_NAME:'P',GIT_COMMITTER_EMAIL:'p@example.test'});
    const r=buildScopedCandidate(src,join(dir,'a'),new Map());
    const A=join(dir,'a');
    assert.equal(readFileSync(join(A,'edge/longtail/w.mjs'),'utf8'),"export const W={name:'example-staging',db:'example-staging-db',ns:'1000',price:17777};\n");
    assert.equal(readFileSync(join(A,'docs/longtail/METHODOLOGY.md'),'utf8'),'Deployed as example-staging; limit 7777 is a number, not a namespace.\n');
    assert.ok(!git(['ls-files'],A).split('\n').includes(PRIVATE_NAMES_FILE),'the names file is internal');
    for(const f of git(['ls-files'],A).split('\n'))assert.equal(readFileSync(join(A,f),'latin1').includes('acme-private'),false,'no residue: '+f);
    assert.equal(git(['log','--format=%an%ae%cn%ce%B'],A).includes('acme-private'),false);
    assert.equal(r.privateNames,3);assert.equal(r.privateNamesReplaced,4);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('private resource names: a residue that cannot be rewritten (binary file, path) fails the snapshot closed',()=>{
  const dir=mkdtempSync(join(tmpdir(),'lt-names-res-'));
  try{
    const src=join(dir,'src-repo');mkdirSync(src);
    git(['init','--quiet','-b','work'],src);
    const put=(p,s)=>{mkdirSync(dirname(join(src,p)),{recursive:true});writeFileSync(join(src,p),s);};
    put('package.json',JSON.stringify({name:'x',type:'module',scripts:{test:'node --test'}}));put('package-lock.json','{}');
    put(PRIVATE_NAMES_FILE,JSON.stringify({format:'aftermarket-longtail-private-names-v1',names:[{value:'acme-private-staging',placeholder:'example-staging'}]}));
    put('longtail-terminal/index.html','<img src="shot.webp">');put('longtail-terminal/shot.webp',Buffer.from('RIFF....acme-private-staging....'));
    put('edge/longtail/w.mjs',"export const p='longtail-terminal/index.html';\n");
    git(['add','-A'],src);git(['-c','core.hooksPath=/dev/null','commit','--quiet','-m','private'],src,{GIT_AUTHOR_NAME:'P',GIT_AUTHOR_EMAIL:'p@example.test',GIT_COMMITTER_NAME:'P',GIT_COMMITTER_EMAIL:'p@example.test'});
    assert.throws(()=>buildScopedCandidate(src,join(dir,'a'),new Map()),/private resource names: longtail-terminal\/shot\.webp/);
    assert.ok(!existsSync(join(dir,'a')),'nothing left behind');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('private resource names: a quoted name that is also a public path or prose word passes; a token name in a path fails',()=>{
  const dir=mkdtempSync(join(tmpdir(),'lt-names-path-'));
  try{
    const mk=(name,files)=>{
      const src=join(dir,name);mkdirSync(src);git(['init','--quiet','-b','work'],src);
      const put=(p,s)=>{mkdirSync(dirname(join(src,p)),{recursive:true});writeFileSync(join(src,p),s);};
      put('package.json',JSON.stringify({name:'x',type:'module',scripts:{test:'node --test'}}));put('package-lock.json','{}');
      put(PRIVATE_NAMES_FILE,JSON.stringify({format:'aftermarket-longtail-private-names-v1',names:[{value:'acme-private-staging',placeholder:'example-staging'},{value:'example-production-f',placeholder:'example-f',match:'quoted'}]}));
      for(const [p,c] of Object.entries(files))put(p,c);
      git(['add','-A'],src);git(['-c','core.hooksPath=/dev/null','commit','--quiet','-m','x'],src,{GIT_AUTHOR_NAME:'P',GIT_AUTHOR_EMAIL:'p@example.test',GIT_COMMITTER_NAME:'P',GIT_COMMITTER_EMAIL:'p@example.test'});
      return src;
    };
    const ok=mk('ok',{'terminal/mark.svg':'<svg><title>Long Tail terminal</title></svg>','edge/longtail/w.mjs':"export const m='terminal/mark.svg',w='example-production-f';\n"});
    buildScopedCandidate(ok,join(dir,'a'),new Map());
    assert.equal(readFileSync(join(dir,'a','edge/longtail/w.mjs'),'utf8'),"export const m='terminal/mark.svg',w='example-f';\n",'the quoted Worker name is replaced; the path is kept');
    assert.ok(existsSync(join(dir,'a','terminal/mark.svg')));
    const bad=mk('bad',{'longtail-terminal/acme-private-staging.png':'png','edge/longtail/w.mjs':"export const m='longtail-terminal/acme-private-staging.png';\n"});
    assert.throws(()=>buildScopedCandidate(bad,join(dir,'b'),new Map()),/private resource names: longtail-terminal\/acme-private-staging\.png/);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('private names file format: validated; longest name first; quoted names only in quotes',()=>{
  assert.deepEqual(loadPrivateNames(null),[]);
  assert.throws(()=>loadPrivateNames('{"format":"x","names":[]}'),/invalid/);
  assert.throws(()=>loadPrivateNames(JSON.stringify({format:'aftermarket-longtail-private-names-v1',names:[{value:'ab',placeholder:'x'}]})),/invalid/);
  assert.throws(()=>loadPrivateNames(JSON.stringify({format:'aftermarket-longtail-private-names-v1',names:[{value:'abcd',placeholder:'Bad Placeholder'}]})),/invalid/);
  const names=loadPrivateNames(JSON.stringify({format:'aftermarket-longtail-private-names-v1',names:[{value:'abcd',placeholder:'p'},{value:'abcd-efgh',placeholder:'q'},{value:'term',placeholder:'r',match:'quoted'}]}));
  assert.deepEqual(names.map(n=>n.value),['abcd-efgh','abcd','term']);
  assert.deepEqual(redactNames("abcd abcd-efgh xabcd 'term' term terminal",names),{text:"p q xabcd 'r' term terminal",count:3});
});

test('this repository: the private names file exists, ships nowhere, and lists the staging resources',()=>{
  if(!existsSync(join(root,PRIVATE_NAMES_FILE))){
    // Public snapshot: the names file is internal and absent; the staging profile carries placeholders.
    const build=readFileSync(join(root,'scripts/build-longtail-worker.mjs'),'utf8');
    assert.match(build,/name:'example-longtail-staging'/);assert.match(build,/rateLimitNamespace:'1000'/);
    return;
  }
  const names=loadPrivateNames(readFileSync(join(root,PRIVATE_NAMES_FILE),'utf8')).map(n=>n.value);
  const {files}=scopeFiles(root,'HEAD');
  assert.ok(!files.includes(PRIVATE_NAMES_FILE));
  for(const v of ['example-longtail-staging','example-longtail-artifacts','1000'])assert.ok(names.includes(v),v);
});
