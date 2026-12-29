import {fixtureValue} from '../tools/fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {mkdtempDisposableSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {generateFastWallet, Orethium} from '../sdk/index.mjs';
import {MINING_REWARD,validProof,miningChallenge} from '../ledger/mining.mjs';
import {start} from '../server.mjs';
import {coordinator,initialize,split} from './coordinator.mjs';
import {serve} from './http.mjs';
import {runWorker,solve,workerClient} from './worker.mjs';
import {parseRequest,classify} from '../miners/proof.js';

const a='OTHWwI4cOsWgJp7KsWr5PxUyIfYo4JyX64sUnYhFuErC7fKy7WuAuNqHsRbLg';
const b='OTHYg4Mq2PsXpT36oUyFkO2qQ6tMa4U7hLyNzYqQcDgYxQpHkZkYvAqC6aCr7';
const pin='1'.repeat(64);
const credential=()=>randomBytes(32).toString('hex');
const add=(sum,item)=>sum+item.amount;
test('a read-only reader cannot initialize or issue pool work',async()=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'oth-pool-reader-'));
  const state={network:pin,validatorSuite:4,height:1,epoch:0,emission:{canMine:true},readOnly:true};
  const node={status:()=>state,account:(address)=>({address,nonce:0})};
  let pool;
  try{
    await assert.rejects(initialize(temp.path,node,credential()),/writable/);
    assert(!existsSync(join(temp.path,'pool.sqlite')));
    state.readOnly=false;
    await initialize(temp.path,node,credential());
    pool=coordinator(temp.path,node);
    const w=pool.enroll('desk',a);
    state.readOnly=true;
    await assert.rejects(pool.job(w.token),/writable/);
    assert.equal(pool.stats(w.token).assigned,0);
  }finally{pool?.close();temp.remove()}
});
test('credential files are exclusive and failed rotation keeps the previous worker active',async()=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'oth-pool-enroll-'));
  const node={status:()=>({network:pin,validatorSuite:4,height:1,epoch:0})};
  const path=join(temp.path,'worker.json'),other=join(temp.path,'rotated.json');
  let pool;
  try{
    await initialize(temp.path,node,credential());
    pool=coordinator(temp.path,node);
    pool.enrollFile('desk',a,path);
    const first=readFileSync(path,'utf8'),{token}=JSON.parse(first);
    assert.equal(pool.status(token).payout,a);
    assert.throws(()=>fixtureValue(pool).enrollFile('desk',b,other),/immutable/);
    assert(!existsSync(other),'An invalid address must not leave an empty credential file');
    assert.throws(()=>fixtureValue(pool).enrollFile('desk',a,path),{code:'EEXIST'});
    assert.throws(()=>fixtureValue(pool).enrollFile('desk',a,join(temp.path,'missing','worker.json')),{code:'ENOENT'});
    pool.close();pool=coordinator(temp.path,node);
    assert.equal(readFileSync(path,'utf8'),first);
    assert.equal(pool.status(token).payout,a);
    pool.enrollFile('desk',a,other);
    assert.throws(()=>fixtureValue(pool).status(token),/authentication/);
    assert.equal(pool.status(JSON.parse(readFileSync(other,'utf8')).token).payout,a);
  }finally{pool?.close();temp.remove()}
});
test('proportional split conserves micro-OTH and resolves equal remainders by address',()=>{
  const rows=[{to:b,count:1},{to:a,count:1}];
  assert.deepEqual(split(1,rows),[{to:a,amount:1}]);
  assert.deepEqual(split(19,rows),[{to:a,amount:10},{to:b,amount:9}]);
  assert.equal(split(MINING_REWARD,[{to:a,count:2**32-1},{to:b,count:1}]).reduce(add,0),MINING_REWARD);
  for(const n of [0,null,-3,0.3,MINING_REWARD+1])assert.throws(()=>split(n,rows));
  for(const invalid of [[],[rows[0],rows[0]],[{to:'invalid',count:1}],[{to:a,count:0}]])assert.throws(()=>split(1,invalid));
});
test('worker status accepts finalized ledger IDs and preserves the lowercase round format',async()=>{
  const worker={token:credential(),worker:'test',network:pin,from:a,payout:b};
  const status={name:worker.worker,payout:b,from:a,network:pin,round:'a'.repeat(64),
    phase:'claimed',shares:3,forAddress:20,claimId:'A'.repeat(64),paymentId:null};
  const http=await serve({status:()=>status},0);
  try{
    const client=workerClient(worker,http.url);
    assert.deepEqual(await client.status(),status);
    status.paymentId='B'.repeat(64);
    status.phase='paid';
    assert.deepEqual(await client.status(),status);
    status.round=status.round.toUpperCase();
    await assert.rejects(client.status(),/Unexpected pool status/);
    status.round=status.round.toLowerCase();
    status.paymentId=fixtureValue(status.paymentId).toLowerCase();
    await assert.rejects(client.status(),/Unexpected pool status/);
  }finally{await http.close()}
});
test('worker status rechecks a credential rotated during request processing',async()=>{
  const worker={token:credential(),worker:'test',network:pin,from:a,payout:b};
  let rotated=false;
  const http=await serve({
    identify(){rotated=true;return {name:worker.worker}},
    status(){
      if(rotated)throw Error('Worker authentication failed');
      return {name:worker.worker,payout:b,from:a,network:pin,round:null,phase:'idle',
        shares:0,forAddress:0,claimId:null,paymentId:null};
    }
  },0);
  try{
    const client=workerClient(worker,http.url);
    await assert.rejects(client.status(),/Worker authentication failed/);
  }finally{await http.close()}
});
test('desktop, native verifier and phone agree on the public ticket and solution',async()=>{
  const ticket={format:'OTH-POOL-1',worker:'fixture',network:pin,from:a,payout:b,epoch:0,nonce:1,
    round:miningChallenge(pin,a,1,0),start:131072,count:65536};
  for(const patch of [{network:'2'.repeat(64)},{start:131071},{count:1},{payout:a},{token:'test'},{worker:'x.y'}])
    assert.throws(()=>parseRequest(JSON.stringify({...ticket,...patch})));
  const packet=await solve(ticket);
  assert.deepEqual(packet.shares,[135158,137208,140430,142740,153225,173415]);
  assert(validProof(ticket.round,packet.shares.at(-1)));
  await assert.rejects(()=>solve(ticket,{signal:AbortSignal.abort()}),/abort/i);
  await assert.rejects(()=>solve(ticket,{deadline:0}),/ended/);
});
test('continuous worker crosses rounds and waits for settlement, but never resends uncertain shares',async()=>{
  const makeTicket=(nonce)=>({format:'OTH-POOL-1',worker:'fixture',network:pin,from:a,payout:b,epoch:0,nonce,
    round:miningChallenge(pin,a,nonce,0),start:131072,count:65536});
  const first=makeTicket(1),second=makeTicket(3);
  let assigned=0,submitted=0;
  const mock={
    job:async()=>++assigned===1?first:second,
    submit:async (packet)=>{
      if(++submitted===1){
        assert.equal(packet.round,first.round);
        return {shareBits:13,solution:packet.shares.at(-1)};
      }
      assert.equal(packet.round,second.round);
      throw Error('Share acknowledgment lost');
    }
  };
  await assert.rejects(runWorker(mock,AbortSignal.timeout(15000),()=>{}),/acknowledgment lost/);
  assert.equal(assigned,2);
  assert.equal(submitted,2);
  const stop=new AbortController();
  await runWorker({...mock,job:async()=>{stop.abort();return first}},stop.signal,()=>{});
  assert.equal(submitted,2);
  await assert.rejects(runWorker(mock),/stop signal/);
});
test('foreground consent, roster pin and wait signals protect pool sessions',async()=>{
  const tmp=mkdtempDisposableSync(join(tmpdir(),'oth-attended-pool-'));
  const state={network:pin,validatorSuite:4,height:1,epoch:0,emission:{canMine:false,nextUnlockAt:600590,asOf:1000}};
  const node={status:()=>state,account:(address)=>({address,nonce:0})};
  let pool,http;
  try{
    const path=join(tmp.path,'desk.json'),password=credential();
    await initialize(tmp.path,node,password);
    pool=coordinator(tmp.path,node);
    assert.throws(()=>fixtureValue(pool).reviewAutomatic(),/enrollments/);
    pool.enrollFile('desk',a,path);
    const worker=JSON.parse(readFileSync(path,'utf8'));
    for(const [script,action,arg,input] of [['operator','auto',tmp.path,'AUTO PAY'],['worker','run',path,'MINE']]){
      const result=spawnSync(process.execPath,[fileURLToPath(new URL('./'+script+'.mjs',import.meta.url)),action,arg],
        {input:input+'\n',encoding:'utf8',timeout:10000,windowsHide:true});
      assert.equal(result.status,1);
      assert.match(result.stderr,/interactive terminal/);
    }
    assert.equal(pool.stats(worker.token).assigned,0);
    http=await serve(pool,0);
    const client=workerClient(worker,http.url);
    await assert.rejects(client.job(),{code:'OTH_POOL_WAIT',retryAfter:600});
    state.emission.nextUnlockAt=601411;
    await assert.rejects(client.job(),{code:'OTH_POOL_WAIT',retryAfter:601});
    state.emission.asOf=601410;
    await assert.rejects(client.job(),{code:'OTH_POOL_WAIT',retryAfter:1});
    const session=pool.reviewAutomatic();
    assert(!JSON.stringify(session.policy).includes(worker.token));
    assert.equal(session.policy.workers[0].payout,a);
    assert.equal(session.policy.maximumPerRoundMicroOTH,3_802_570_652);
    assert.throws(()=>Object.assign(session.policy.workers[0],{payout:b}),TypeError);
    pool.enroll('new',b);
    await assert.rejects(session.run(password,AbortSignal.timeout(5000)),/roster changed/);
    await assert.rejects(session.run(password,AbortSignal.timeout(5000)),/new foreground/);
    const stop=new AbortController();
    await runWorker(client,stop.signal,()=>stop.abort());
    assert.equal(pool.stats(worker.token).assigned,0);
    state.emission.closed=true;
    await assert.rejects(client.job(),/Mining has ended/);
    state.emission={...state.emission,canMine:true,closed:false};
    assert.equal((await client.job()).start,0);
  }finally{await http?.close();pool?.close();tmp.remove()}
});
test('worker revocation, loopback isolation, round expiry and stale tickets',async()=>{
  const tmp=mkdtempDisposableSync(join(tmpdir(),'oth-sim-pool-'));
  const state={network:pin,validatorSuite:4,height:8,epoch:0,emission:{canMine:true}};
  const mock={status:()=>state,account:(address)=>({address,nonce:0})};
  let pool,http;
  try{
    await initialize(tmp.path,mock,credential());
    pool=coordinator(tmp.path,mock);
    http=await serve(pool,0);
    const left=pool.enroll('left',a);
    const client=workerClient(left,http.url);
    const ticket=await client.job();
    assert.deepEqual(await client.job(),ticket);
    await assert.rejects(()=>workerClient({...left,network:'3'.repeat(64)},fixtureValue(http).url).job(),/enrollment/);
    assert.throws(()=>workerClient(left,'http://192.0.2.1:9001'),/loopback/);
    const post=(headers)=>fetch(fixtureValue(http).url+'/v1/job',{method:'POST',body:'{}',
      headers:{'content-type':'application/json',authorization:'Bearer '+left.token,...headers}});
    assert.equal((await post({origin:'http://example.invalid'})).status,403);
    assert.equal((await post({authorization:'Bearer '+credential()})).status,401);
    const packet={round:ticket.round,start:ticket.start,shares:[]};
    const right=pool.enroll('right',b);
    await assert.rejects(()=>fixtureValue(pool).submit(right.token,packet),/assignment/);
    await assert.rejects(()=>fixtureValue(pool).submit(left.token,{...packet,shares:[65536]}),/range/);
    const level=classify(ticket);
    let invalid=0;
    while(level(invalid))invalid++;
    await assert.rejects(()=>fixtureValue(pool).submit(left.token,{...packet,shares:[invalid]}),/Invalid share/);
    state.height++;
    state.epoch++;
    await assert.rejects(()=>fixtureValue(pool).submit(left.token,packet),/Stale/);
    assert.notEqual((await client.job()).round,ticket.round);
    assert.equal(fixtureValue(pool.report(ticket.round).latest).phase,'expired');
    assert.throws(()=>fixtureValue(pool).enroll('left',b),/immutable/);
    pool.revoke('left');
    await assert.rejects(()=>client.job(),/authentication/);
    state.network='3'.repeat(64);
    await assert.rejects(()=>fixtureValue(pool).job(right.token),/network mismatch/);
    const closing=http.close(),repeated=http.close();
    await Promise.all([closing,repeated]);
    assert.equal(closing,repeated);
    await http.close();
    pool.close();
    pool.close();
  }finally{await http?.close();pool?.close();tmp.remove()}
});

test('four local validators confirm a pool claim and a single recoverable hybrid payout', {timeout:90000},async()=>{
  const tmp=mkdtempDisposableSync(join(tmpdir(),'oth-live-pool-')),password=credential();
  const dir=join(tmp.path,'pool');
  let server,pool,http;
  try{
    server=await start({dir:join(tmp.path,'node'),password:credential(),port:0,hybridValidators:4});
    const node=new Orethium(server.url);
    const {network,pool:from}=await initialize(dir,node,password);
    await assert.rejects(()=>initialize(dir,node,password),/fresh/);
    pool=coordinator(dir,node);
    const accounts=[generateFastWallet().address,generateFastWallet().address];
    const tokens=accounts.map((addr,i)=>fixtureValue(pool).enroll('desk'+i,addr));
    assert(!readFileSync(join(dir,'pool.sqlite')).includes(tokens[0].token));
    http=await serve(pool,0);
    const workers=tokens.map(c=>workerClient(c,fixtureValue(http).url));
    const tickets=await Promise.all(workers.map(w=>w.job()));
    assert.notEqual(tickets[0].start,tickets[1].start);
    let round=tickets[0].round, solution, attempts=0;
    // Credit a second worker first even when the first ticket already wins.
    // Rechecking one fixed ticket is bounded and never targets a user installation.
    const level=classify(tickets[1]);
    for(let j=0;j<8;j++){
      const ticket=j?await workers[1].job():tickets[1];
      let n=ticket.start;
      while(n<ticket.start+65536&&level(n)!==13)n++;
      const response={round,start:ticket.start,shares:n<ticket.start+65536?[n]:[]};
      assert.equal((await workers[1].submit(response)).accepted,response.shares.length);
      if(!response.shares.length)continue;
      assert((await workers[1].submit(response)).replayed);
      await assert.rejects(()=>workers[1].submit({...response,shares:[]}),/Conflicting/);
      break;
    }
    // Bound the disposable test to 128 tickets.
    for(let i=0;i<128&&solution===undefined;i++){
      const ticket=i?await workers[0].job():tickets[0];
      const result=await solve(ticket);
      const ack=await workers[0].submit(result);
      attempts++;
      if(ack.solution!==null)solution=ack.solution;
    }
    assert(validProof(round,solution));
    await assert.rejects(()=>workers[0].job(),/settlement/);
    await assert.rejects(()=>fixtureValue(pool).settle(round,credential()),/authenticate/);
    assert.equal(fixtureValue(pool.report().latest).phase,'won');
    await http.close();http=null;
    const submit=node.submit.bind(node);
    node.submit=async txs=>{await submit(txs);throw Error('Test dropped the commit acknowledgment')};
    await assert.rejects(pool.reviewAutomatic().run(password,AbortSignal.timeout(15000)),/acknowledgment/);
    assert.throws(()=>fixtureValue(pool).reviewAutomatic(),/Unresolved/);
    pool.close();
    pool=coordinator(dir,node);
    const getBlock=node.block.bind(node);
    node.block=async height=>({...await getBlock(height),votes:[]});
    await assert.rejects(()=>fixtureValue(pool).settle(round,password),/quorum/);
    node.block=getBlock;
    const claim=(await pool.settle(round,password)).latest;
    assert.equal(fixtureValue(claim).phase,'claimed');
    assert.throws(()=>fixtureValue(pool).reviewAutomatic(),/Unresolved/);
    assert.equal(fixtureValue(claim).actualReward,MINING_REWARD);
    assert.equal(fixtureValue(claim).payments.length,2);
    assert.equal(fixtureValue(claim).payments.reduce(add,0),fixtureValue(claim).actualReward);
    await assert.rejects(()=>fixtureValue(pool).settle(round,password,credential()),/digest/);
    await assert.rejects(()=>fixtureValue(pool).settle(round,password,fixtureValue(claim).approval),/acknowledgment/);
    assert.throws(()=>fixtureValue(pool).reviewAutomatic(),/Unresolved/);
    pool.close();pool=coordinator(dir,node);
    const final=(await pool.settle(round,password,fixtureValue(claim).approval)).latest;
    assert.equal(fixtureValue(final).phase,'paid');
    assert.deepEqual((await pool.settle(round,password,fixtureValue(claim).approval)).latest,final);
    const status=await node.status();
    assert.equal(status.height,2);
    assert.equal(status.emission.mined,fixtureValue(claim).actualReward);
    assert.equal((await node.account(from)).balance,0);
    for(const p of fixtureValue(claim).payments)assert.equal((await node.account(p.to)).balance,p.amount);
    assert.equal((await node.receipt(fixtureValue(claim).claimId)).tx.action.network,network);
    assert.equal((await node.receipt(fixtureValue(final).paymentId)).tx.action.type,'multiTransfer');
    assert.equal(status.emission.canMine,false);
    await assert.rejects(pool.job(tokens[1].token),/No mining budget/);
    console.log(JSON.stringify({scope:'Isolated local dual-signature pool',workers:2,attempts,solution,
      ...final,validatorCount:status.validators.length,heights:status.height,reconciledBothDroppedAcknowledgments:true}));
  }finally{await http?.close();pool?.close();await server?.close();tmp.remove()}
});

test('separate foreground worker and signer settle a hybrid reward and wait for the next slot',{timeout:90000},async()=>{
  const tmp=mkdtempDisposableSync(join(tmpdir(),'oth-auto-pool-')),password=credential();
  const dir=join(tmp.path,'pool'),stop=new AbortController();
  const signal=AbortSignal.any([stop.signal,AbortSignal.timeout(80000)]);
  let server,pool,operator,http;
  try{
    server=await start({dir:join(tmp.path,'node'),password:credential(),port:0,hybridValidators:4});
    const node=new Orethium(server.url);
    const {pool:from}=await initialize(dir,node,password);
    pool=coordinator(dir,node);
    const wallet=generateFastWallet().address;
    const worker=pool.enroll('desk',wallet);
    pool.setTarget('desk',15);
    http=await serve(pool,0);
    const client=workerClient(worker,http.url);
    operator=coordinator(dir,new Orethium(server.url));
    const records=[];
    let tickets=0;
    const {run}=operator.reviewAutomatic();
    const sessions=await Promise.allSettled([
      run(password,signal,text=>{
        records.push(JSON.parse(text));
        if(records.length===2)stop.abort();
      }).finally(()=>stop.abort()),
      runWorker(client,signal,text=>{
        if(text.startsWith('{'))assert(++tickets<=128,'Exceeded the isolated test range budget');
      }).finally(()=>stop.abort())
    ]);
    for(const s of sessions)if(s.status==='rejected')throw s.reason;
    assert.deepEqual(records.map(row=>row.phase),['claimed','paid']);
    const paid=records[1];
    assert.equal(paid.actualReward,MINING_REWARD);
    assert.deepEqual(paid.payments,[{to:wallet,amount:MINING_REWARD}]);
    assert.equal((await node.receipt(paid.claimId)).verified,true);
    assert.equal((await node.receipt(paid.paymentId)).verified,true);
    assert.equal((await node.account(wallet)).balance,MINING_REWARD);
    assert.equal((await node.account(from)).balance,0);
    assert.equal((await node.status()).height,2);
    await assert.rejects(client.job(),error=>error instanceof Error&&'code' in error&&error.code==='OTH_POOL_WAIT'&&
      'retryAfter' in error&&typeof error.retryAfter==='number'&&error.retryAfter>0&&error.retryAfter<=601);
    assert.equal((await client.stats()).assigned,tickets);
  }finally{stop.abort();await http?.close();operator?.close();pool?.close();await server?.close();tmp.remove()}
});
