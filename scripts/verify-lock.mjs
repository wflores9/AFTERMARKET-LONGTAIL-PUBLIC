import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

const pkg=JSON.parse(readFileSync('package.json','utf8'));
const data=readFileSync('package-lock.json');
const lock=JSON.parse(data);
assert.equal(lock.lockfileVersion,3);
const entries=Object.entries(lock.packages);
const root=lock.packages[''];
for(const key of ['name','version','engines','dependencies','devDependencies'])assert.deepEqual(root[key],pkg[key]);
for(const [name,entry] of entries.filter(([name])=>name)){
  assert.match(name,/^node_modules\//);
  const url=new URL(entry.resolved);
  assert.equal(url.origin,'https://registry.npmjs.org');
  assert.equal(url.username+url.password+url.search+url.hash,'');
  assert.match(url.pathname,/\.tgz$/);
  assert.match(entry.integrity,/^sha512-[A-Za-z0-9+/]{86}==$/);
  if(name.endsWith('/ws'))assert.equal(entry.version,pkg.overrides.ws);
}
assert.ok(entries.some(([name])=>name.endsWith('/ws')));
console.log('Verified registry and integrity metadata for '+(entries.length-1)+' locked packages');
console.log('Lockfile SHA-256 '+createHash('sha256').update(data).digest('hex'));
