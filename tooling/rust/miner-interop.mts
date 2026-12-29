import {fixtureValue} from '../tools/fixture.mjs';
// Explicit interoperability rehearsal. Creates a fresh wallet and Suite 04
// loopback network. Pairing capability and temporary keys never enter argv.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtempDisposableSync,writeFileSync,readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {verifyTx} from '../ledger/index.mjs';
import {miningChallenge,validProof} from '../ledger/mining.mjs';
import {solve} from '../pool/worker.mjs';
import {Orethium,generateEnvelopeWallet,signTx} from '../sdk/index.mjs';
import {start} from '../server.mjs';

if (!process.argv[2]) throw Error('Provide the locally built oth executable path');
const cli=resolve(process.argv[2]), run=promisify(execFile);
const cmd=(...args:string[])=>run(cli,args,{windowsHide:true,timeout:60_000});
const temp=mkdtempDisposableSync(join(tmpdir(),'oth-native-miner-'));
const jobFile=join(temp.path,'work.json');
const save=(data:unknown)=>writeFileSync(jobFile,JSON.stringify(data),{mode:0o600});
// Opt-in, single synthetic batch on the existing WebGPU implementation.
// No wallet credentials or live work are loaded in the browser.
async function shaderCheck(vector:{hex:string,start:number,count:number,bits:number}) {
  const {chromium}=await import('playwright-core');
  const shader=readFileSync(new URL('../web/gpu.js',import.meta.url));
  const host=createServer((req,res)=>{
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; connect-src 'none'");
    if(req.url==='/gpu.js') {
      res.setHeader('Content-Type','text/javascript');
      res.end(shader);
    } else if(req.url==='/') {
      res.setHeader('Content-Type','text/html');
      res.end('<!doctype html><title>Offline WebGPU vector test</title>');
    } else res.writeHead(404).end();
  });
  let browser;
  try {
    host.listen(0,'127.0.0.1');
    await once(host,'listening');
    const address=host.address();
    assert(address && typeof address==='object');
    browser=await chromium.launch({channel:'chrome',headless:true});
    const page=await browser.newPage();
    await page.goto('http://127.0.0.1:'+address.port);
    const result=await page.evaluate(async ({hex,start,count,bits})=>{
      /** @type {typeof import('../web/gpu.js')} */
      const {openGpu}:typeof import('../web/gpu.js')=await import(new URL('/gpu.js',location.origin).href);
      const gpu=await openGpu();
      try {return {hit:await gpu.scan(hex,start,count,bits),software:gpu.software};}
      finally {gpu.close();}
    },vector);
    assert.equal(result.hit,173415);
    console.log('PASS • WebGPU matched the Rust ticket. Software adapter reported: '+result.software);
    return result.hit;
  } finally {
    try {if(browser) await browser.close();} finally {host.close();}
  }
}
const job={
  format:'OTH-WORK-1',network:'1'.repeat(64),
  from:'OTHWwI4cOsWgJp7KsWr5PxUyIfYo4JyX64sUnYhFuErC7fKy7WuAuNqHsRbLg',nonce:1,epoch:0,
};
let server:Awaited<ReturnType<typeof start>>|undefined,child:import('node:child_process').ChildProcess|undefined;
try {
  const proof=async (workers: number)=>JSON.parse((await cmd('proof',jobFile,String(workers))).stdout);
  const round=miningChallenge(job.network,job.from,job.nonce,job.epoch);
  save(job);
  assert.deepEqual(await proof(1),{nonce:1,epoch:0,solution:173415});
  assert.deepEqual(await proof(3),await proof(1));
  const vector=JSON.parse((await cmd('gpu-job',jobFile,'131072','65536')).stdout);
  assert.deepEqual(vector,{hex:round,start:131072,count:65536,bits:18});
  const candidate=process.argv.includes('--gpu')?await shaderCheck(vector):173415;
  assert.match((await cmd('gpu-verify',jobFile,'131072','65536',String(candidate))).stdout,/VALID GPU PROOF/);
  await assert.rejects(cmd('gpu-verify',jobFile,'131072','100',String(candidate)),/outside/);
  await assert.rejects(cmd('gpu-verify',jobFile,'131072','65536','173416'),/target/);
  await assert.rejects(proof(0),/threads/);
  save({...job,networkBits:19});
  assert(validProof(round,(await proof(3)).solution,19));
  const ticket={...job,format:'OTH-POOL-1',worker:'CPU_1',round,
    payout:'OTHYg4Mq2PsXpT36oUyFkO2qQ6tMa4U7hLyNzYqQcDgYxQpHkZkYvAqC6aCr7',start:131072,count:65536};
  for(const t of [ticket,{...ticket,format:'OTH-POOL-2',shareBits:16,networkBits:22},
      {...ticket,start:2**32-ticket.count}]) {
    save(t);
    assert.deepEqual(await proof(3),await solve(t));
  }
  save({...ticket,start:1});
  await assert.rejects(proof(2),/assignment/);
  console.log('PASS • Rust CPU work matches the solo and pool workers, adaptive targets and final 32-bit range');

  server=await start({dir:join(temp.path,'node'),port:0,testnetPort:0,
    password:randomBytes(32).toString('hex'),hybridValidators:4});
  const rpc=new Orethium(server.url), owner=generateEnvelopeWallet(4);
  const {network,genesis,validatorSuite}=await rpc.status();
  assert(genesis);
  assert.equal(validatorSuite,4);
  await rpc.faucet(owner.address);
  const {id,token}=await rpc.request('mining/session',{op:'open',from:owner.address});
  const port=Number(new URL(server.url).port);
  const pairing={format:'OTH-PAIR-1',network,from:owner.address,port,token};
  save({...pairing,network:'0'.repeat(64)});
  await assert.rejects(cmd('mine',jobFile,genesis,'2'),/paired Suite 04/);
  save(pairing);
  await assert.rejects(proof(1));
  await assert.rejects(cmd('mine',jobFile,'0'.repeat(64),'2'),/pin mismatch/);
  // An independently paired worker checks a known candidate before handing
  // it to the wallet. It has no authority to finalize a ledger credit.
  const second=await rpc.request('mining/session',{op:'open',from:owner.address});
  const pairPath=join(temp.path,'link.json'),gpuPath=join(temp.path,'gpu.json');
  writeFileSync(pairPath,JSON.stringify({...pairing,token:second.token}),{mode:0o600});
  const gpuWork=(await cmd('gpu-job',pairPath,genesis)).stdout;
  assert(!gpuWork.includes(second.token));
  writeFileSync(gpuPath,gpuWork,{mode:0o600});
  const {solution}=JSON.parse((await cmd('proof',gpuPath,'2')).stdout);
  const gpuArgs=['gpu-return',pairPath,genesis,gpuPath,String(solution),'1',String(solution)];
  assert.match((await cmd(...gpuArgs)).stdout,/RETURNED TO WALLET/);
  const device=await rpc.request('mining/session',{op:'poll',id:second.id,claims:0,earned:0});
  assert.equal(device.solution,solution);
  assert.equal((await rpc.account(owner.address)).nonce,0);
  const worker=cmd('mine',jobFile,genesis,'2');
  child=worker.child;
  const done=worker.then(result=>result,()=>null);
  /** @returns {Promise<import('../sdk/index.mjs').Action>} */
  async function pollCandidate(nonce: number):Promise<import('../sdk/index.mjs').Action> {
    const until=Date.now()+25_000;
    while(Date.now()<until && fixtureValue(child).exitCode===null) {
      const {job:next,solution}=await rpc.request('mining/session',{op:'poll',id,claims:0,earned:0});
      if(next && solution!==null){
        assert.equal(next.network,network);
        assert.equal(next.from,owner.address);
        assert.equal(next.nonce,nonce);
        assert(validProof(miningChallenge(network,next.from,nonce,next.epoch),solution,next.networkBits??18));
        return {type:'mine',network,epoch:next.epoch,solution};
      }
      await delay(100);
    }
    throw Error('No candidate received from paired miner');
  }
  // Spend before signing the first candidate. The same running worker
  // must discard the superseded counter and automatically return new work.
  await pollCandidate(1);
  await rpc.send(owner,{type:'transfer',to:generateEnvelopeWallet(4).address,amount:1});
  await assert.rejects(cmd(...gpuArgs),/Stale GPU job/);
  await rpc.request('mining/session',{op:'close',id:second.id});
  console.log('PASS • Pinned device relay accepted an in-range proof, rejected stale work and could not sign');
  const claim=await pollCandidate(2);
  const before=await rpc.account(owner.address);
  const signed=signTx(owner,2,claim);
  assert(verifyTx(signed));
  for(const idx of [1,3310]){
    const signature=Buffer.from(signed.signature,'base64');
    signature[idx]^=1;
    assert(!verifyTx({...signed,signature:signature.toString('base64')}));
  }
  const reward=(await rpc.status()).emission.reward;
  assert(reward>0);
  await rpc.submit([signed]);
  const after=await rpc.account(owner.address);
  assert.equal(after.mined,reward);
  assert.equal(after.balance,before.balance+reward);
  const final=await rpc.block((await rpc.status()).height);
  assert.equal(final.votes.length,4);
  assert.equal(final.txs[0].id,signed.id);
  const paused=await rpc.request('mining/session',{op:'poll',id,claims:1,earned:reward});
  assert.equal(paused.job,null);
  assert.equal(paused.solution,null);
  assert.equal(child.exitCode,null);
  await rpc.request('mining/session',{op:'close',id});
  const output=await done;
  assert(output,'Worker must stop cleanly after wallet revocation');
  assert.equal(output.stdout,'');
  assert(!output.stderr.includes(token) && !output.stderr.includes(id));
  assert.match(output.stderr,/session ended/);
  console.log('PASS • Paired CPU miner refreshed a stale nonce, delivered a wallet-signed claim, credited the exact reward and stopped on revocation');
} finally {
  if(child && child.exitCode===null) child.kill();
  try { if(server) await server.close(); } finally { temp.remove(); }
}
