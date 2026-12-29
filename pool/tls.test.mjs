import {fixtureValue} from '../tools/fixture.mjs';
// Local disposable PKI only. No service in this file listens outside IPv4 loopback.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes,X509Certificate} from 'node:crypto';
import {mkdtempDisposableSync,readFileSync,writeFileSync,copyFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {request} from 'node:https';
import {coordinator,initialize} from './coordinator.mjs';
import {serve} from './http.mjs';
import {workerClient} from './worker.mjs';
import {classify} from '../miners/proof.js';
import {GROUP,CIPHER} from '../transport/session.mjs';

const script=fileURLToPath(new URL('../transport/qkd-test-certs.ps1',import.meta.url));
const random=()=>randomBytes(32).toString('hex');
const alice='OTHWwI4cOsWgJp7KsWr5PxUyIfYo4JyX64sUnYhFuErC7fKy7WuAuNqHsRbLg';
const bob='OTHYg4Mq2PsXpT36oUyFkO2qQ6tMa4U7hLyNzYqQcDgYxQpHkZkYvAqC6aCr7';
const fixtures=(t)=>{
  function pki(){
    const temp=mkdtempDisposableSync(join(process.env.OTH_TEST_TMP||tmpdir(),'oth-qkd-'));
    t.after(()=>temp.remove());
    execFileSync('pwsh',['-NoProfile','-NonInteractive','-File',script,temp.path],{windowsHide:true});
    return temp.path;
  }
  const dir=pki(),other=pki();
  const fingerprint=(id,root=dir)=>new X509Certificate(readFileSync(join(root,id+'-cert.pem')))
    .fingerprint256.replaceAll(':','').toLowerCase();
  function profile(name,id,data,root=dir){
    const path=join(dir,name);
    mkdirSync(path);
    for(const [file,target] of [['ca.pem','ca.pem'],[id+'-cert.pem','cert.pem'],[id+'-key.pem','key.pem']])
      copyFileSync(join(root,file),join(path,target));
    writeFileSync(join(path,'transport.json'),JSON.stringify(data));
    return path;
  }
  const options={bind:'127.0.0.1',identity:'127.0.0.1',workers:[['alice',fingerprint(1)],['bob',fingerprint(2)]]};
  const worker={worker:'alice',serverSHA256:fingerprint(0)};
  return {dir,other,profile,options,worker,server:profile('server',0,options),
    client:profile('client',1,worker),bob:profile('bob',2,{...worker,worker:'bob'})};
};
test('pool mutual TLS requires the worker-specific leaf, pin, CA and enrollment token', {timeout:45000}, async t=>{
  const f=fixtures(t);
  const path=join(f.dir,'pool'),network=random();
  const emission={canMine:false,asOf:1000,nextUnlockAt:601411};
  const node={status:()=>({network,height:1,validatorSuite:4,epoch:0,emission}),account:(address)=>({address,nonce:0})};
  await initialize(path,node,random());
  const pool=coordinator(path,node);
  let http;
  try{
    const a=pool.enroll('alice',alice),b=pool.enroll('bob',bob);
    http=await serve(pool,0,f.server);
    assert.match(http.url,/^https:\/\/127\.0\.0\.1:[0-9]+$/);
    const left=workerClient(a,http.url,f.client);
    const right=workerClient(b,http.url,f.bob);
    assert.equal((await left.status()).payout,alice);
    await assert.rejects(left.job(),{code:'OTH_POOL_WAIT',retryAfter:601});
    emission.canMine=true;
    await assert.rejects(()=>left.submit(a),/pool share result/);
    await assert.rejects(()=>workerClient({...a,payout:bob},fixtureValue(http).url,f.client).status(),/mismatch/);
    const first=await left.job();
    assert.notEqual(first.start,(await right.job()).start);
    const score=classify(first),shares=[];
    for(let n=first.start;n<first.start+first.count;n++)if(score(n)===13){shares.push(n);break}
    assert.equal((await left.submit({round:first.round,start:first.start,shares})).accepted,shares.length);
    assert.equal((await left.status()).shares,shares.length);
    // A second valid worker cannot present the first worker's credential.
    await assert.rejects(()=>workerClient({...b,token:a.token},fixtureValue(http).url,f.bob).job(),/401/);
    await assert.rejects(()=>workerClient({...a,token:random()},fixtureValue(http).url,f.client).job(),/401/);
    const wrong=f.profile('badpin',1,{...f.worker,serverSHA256:random()});
    await assert.rejects(()=>workerClient(a,fixtureValue(http).url,wrong).job(),/transport/);
    const foreign=f.profile('foreign',1,f.worker,f.other);
    await assert.rejects(()=>workerClient(a,fixtureValue(http).url,foreign).job(),/transport/);
    // A trusted TLS server alone is insufficient. This client has no certificate.
    await assert.rejects(new Promise((resolve,reject)=>{
      const req=request(fixtureValue(http).url+'/v1/job',{method:'POST',agent:false,ca:readFileSync(join(f.dir,'ca.pem')),
        minVersion:'TLSv1.3',ecdhCurve:GROUP,ciphers:CIPHER,...{ALPNProtocols:['http/1.1']},
        rejectUnauthorized:true,signal:AbortSignal.timeout(4000),
        headers:{'content-type':'application/json',authorization:'Bearer '+a.token}},resolve);
      req.on('error',reject);req.end('{}');
    }),e=>e instanceof Error && 'code' in e && e.code!=='ABORT_ERR');
    pool.revoke('alice');
    await assert.rejects(()=>left.status(),/401/);
    assert.equal((await right.status()).payout,bob);

    assert.throws(()=>workerClient(a,fixtureValue(http).url),/loopback/);
    assert.throws(()=>workerClient(b,fixtureValue(http).url,f.client),/TLS profile/);
    for(const url of [http.url+'/path',http.url+'?query',http.url.replace('https:','http:'),
        http.url.replace('//','//user@'),'https://0.0.0.0:443','https://127.0.0.1:0'])
      assert.throws(()=>workerClient(a,url,f.client),/TLS profile/);
    // Validation-only checks. These use a loopback bind even if validation regresses.
    const invalid=[
      {identity:'uncovered.invalid'}, {workers:[f.options.workers[0],f.options.workers[0]]},
      {workers:[['alice',random()],['alice',random()]]}, {workers:[]},
      {workers:[['alice','invalid']]}, {rejectUnauthorized:false}];
    for(const [i,changes] of invalid.entries()){
      const config=f.profile('bad'+i,0,{...f.options,...changes});
      await assert.rejects(()=>serve(pool,0,config),/TLS profile/);
    }
    const mismatch=f.profile('mismatch',1,f.worker);
    copyFileSync(join(f.dir,'2-key.pem'),join(mismatch,'key.pem'));
    assert.throws(()=>workerClient(a,fixtureValue(http).url,mismatch),/TLS profile/);
    writeFileSync(join(mismatch,'transport.json'),Buffer.alloc(131073));
    assert.throws(()=>workerClient(a,fixtureValue(http).url,mismatch),/TLS profile/);
  }finally{await http?.close();pool.close()}
});
