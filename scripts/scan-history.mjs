import {execFileSync} from 'node:child_process';

function git(args,options={}){
  try{return execFileSync('git',args,{maxBuffer:64*1024*1024,stdio:['pipe','pipe','pipe'],...options});}
  catch{throw Error('Local history could not be read completely');}
}
const listing=git(['rev-list','--objects','--all','--reflog'],{encoding:'utf8'}).trim().split('\n');
const entries=new Map(listing.filter(Boolean).map(line=>{
  const [oid,...name]=line.split(' ');
  return [oid,name.join(' ')];
}));
const revisions=git(['rev-list','--all','--reflog'],{encoding:'utf8'}).trim().split('\n');
const paths=new Set();
for(const rev of revisions){
  for(const path of git(['ls-tree','-r','-z','--name-only',rev],{encoding:'utf8'}).split('\0'))if(path)paths.add(path);
}
const rules=[
  ['private-key-header',/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ['github-token',/\b(?:gh[pousr]_[a-zA-Z0-9]{30,}|github_pat_[a-zA-Z0-9_]{30,})\b/],
  ['orbitflare-license',/\bORBIT-[A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{6}\b/],
  ['aws-access-key',/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['service-token',/\b(?:sk-proj-|sk-ant-|xox[baprs]-)[A-Za-z0-9_-]{20,}/],
  ['dotenv-secret',/^\s*(?:export\s+)?(?:CG_API_KEY|JUP_API_KEY|AM_JUP_PREDICTION_KEY|AM_HELIUS_RPC_KEY|AM_ORBITFLARE_LICENSE_KEY|AM_RESEARCH_TOKEN|AM_BACKUP_HMAC_KEY)\s*=\s*['"]?[A-Za-z0-9_-]{16,}/m],
  ['database-env-secret',/^\s*(?:export\s+)?AM_[A-Z_]+_URL\s*=\s*['"]?postgres(?:ql)?:\/\/[^\s:/]+:[^\s@]+@/m],
  ['sqlite-binary',/^SQLite format 3\x00/],
  ['postgres-archive',/^PGDMP/]
];
const findings=[];
for(const path of paths){
  const file=path.split('/').at(-1);
  if((file.startsWith('.env')&&file!=='.env.example')||file.startsWith('.dev.vars')||
    /(?:^|\/)(?:data|node_modules|\.cloudflare|\.aws|\.codex|\.agents|coverage)\//.test(path)||/\.(?:sqlite3?|dump|pgpass|pem|p12|pfx)(?:-wal|-shm)?$/i.test(path)){
    findings.push({rule:'sensitive-path',path});
  }
}
const objects=git(['cat-file','--batch'],{input:[...entries.keys()].join('\n')+'\n'});
let offset=0,blobs=0;
while(offset<objects.length){
  const boundary=objects.indexOf(10,offset);
  if(boundary<0)throw Error('Incomplete object header');
  const [oid,type,length]=objects.toString('utf8',offset,boundary).split(' ');
  const size=Number(length);
  if(!Number.isSafeInteger(size)||size<0||boundary+size+1>=objects.length)throw Error('Incomplete object');
  const payload=objects.toString('latin1',boundary+1,boundary+1+size);
  if(type==='blob')blobs++;
  if(type==='blob'||type==='commit'||type==='tag'){
    for(const [rule,pattern] of rules)if(pattern.test(payload))findings.push({rule,oid,path:entries.get(oid)});
  }
  offset=boundary+size+2;
}
console.log(JSON.stringify({method:'Local refs and reflogs, known signatures and forbidden paths',revisions:revisions.length,
  blobs,paths:paths.size,findings},null,2));
if(findings.length)process.exitCode=1;
