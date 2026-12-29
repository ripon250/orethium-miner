import {fixtureValue} from '../tools/fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Orethium,generateFastWallet} from '../sdk/index.mjs';
import {start} from '../server.mjs';
import {coordinator,initialize} from './coordinator.mjs';
import {serve} from './http.mjs';
import {solve,workerClient} from './worker.mjs';
import {shareChecker,adaptiveTarget,weight} from './work10.mjs';
import {verifyReceipt,confirmReceipt} from './receipt.mjs';
import {validProof} from '../ledger/mining.mjs';

const random=()=>randomBytes(32).toString('hex');
const tmp=()=>mkdtempDisposableSync(join(tmpdir(),'oth-target-'));
test('pool work targets retain previous assignments across upgrade, policy changes and restart',async()=>{
  assert.equal(adaptiveTarget([1,2,3,4]),13);
  for(const [n,want] of [[100,16],[130,15],[260,14],[501,13]]){
    assert.equal(adaptiveTarget([1,n,n,5000,n]),want);
    assert.equal(weight(want),2**(want-13));
  }
  for(const value of [12,17,13.1,'13'])assert.throws(()=>weight(value));
  const temp=tmp();
  let pool;
  try{
    const network=random();
    const mock={status:()=>({network,validatorSuite:4,height:1,epoch:0,emission:{canMine:true}}),account:(address)=>({address,nonce:0})};
    await initialize(temp.path,mock,random());
    pool=coordinator(temp.path,mock);
    const worker=pool.enroll('slow',generateFastWallet().address);
    const old=await pool.job(worker.token);
    assert.equal(old.format,'OTH-POOL-1');
    pool.close();pool=null;
    // Restore a legacy coordinator schema including one unfinished job.
    const db=new DatabaseSync(join(temp.path,'pool.sqlite'));
    db.exec('DROP TABLE work_log; DROP TABLE target_policy');db.close();
    pool=coordinator(temp.path,mock);
    pool.setTarget('slow',15);
    assert.deepEqual(await pool.job(worker.token),old);
    const oversized=new Array(257);
    oversized.slice=()=>assert.fail('Length check must precede copying');
    await assert.rejects(pool.submit(worker.token,{round:old.round,start:old.start,shares:oversized}),/Invalid response/);
    const callerShares=[];
    const pending=pool.submit(worker.token,{round:old.round,start:old.start,shares:callerShares});
    callerShares.push(old.start+old.count);
    assert.equal((await pending).accepted,0);
    assert.equal(pool.stats(worker.token).shares,0);
    const next=await pool.job(worker.token);
    assert.equal(next.shareBits,15);
    pool.setTarget('slow','auto');
    pool.close();pool=coordinator(temp.path,mock);
    assert.deepEqual(await pool.job(worker.token),next);
    const easy=shareChecker(next.round,13),hard=shareChecker(next.round,15);
    let n=next.start;
    for(let j=0;j<5;j++){
      const ticket=await pool.job(worker.token);
      await pool.submit(worker.token,{round:ticket.round,start:ticket.start,shares:[]});
    }
    assert.equal(pool.stats(worker.token).mode,'auto');
    while(n<next.start+65536&&(!easy(n)||hard(n)))n++;
    if(n<next.start+65536)await assert.rejects(pool.submit(worker.token,{round:next.round,start:next.start,shares:[n]}),/Invalid share/);
    assert.throws(()=>fixtureValue(pool).setTarget('slow',17));
    assert.throws(()=>fixtureValue(pool).setTarget('unregistered',13));
    assert.throws(()=>fixtureValue(pool).stats(random()));
    // A round must still commit to its original address, nonce and epoch
    // before a worker can retrieve it or the operator can approve a claim.
    const records=new DatabaseSync(join(temp.path,'pool.sqlite'));
    try{
      records.prepare('UPDATE rounds SET epoch=epoch+1 WHERE id=?').run(old.round);
      assert.throws(()=>fixtureValue(pool).report(old.round),/Invalid stored mining round/);
      assert.throws(()=>fixtureValue(pool).reviewAutomatic(),/Invalid stored mining round/);
      records.prepare('UPDATE rounds SET epoch=epoch-1 WHERE id=?').run(old.round);
      records.prepare('UPDATE rounds SET baseline=-1 WHERE id=?').run(old.round);
      assert.throws(()=>fixtureValue(pool).report(old.round),/Invalid pool counter/);
      records.prepare('UPDATE rounds SET baseline=0 WHERE id=?').run(old.round);
      assert.equal(fixtureValue(pool.report(old.round).latest).round,old.round);
    }finally{records.close()}
    pool.revoke('slow');
    assert.throws(()=>fixtureValue(pool).stats(worker.token));
  }finally{pool?.close();temp.remove()}
});
test('mixed targets settle by work units and a dual-signed paid statement verifies offline and against certified blocks', {timeout:90000},async()=>{
  const temp=tmp(),password=random(),dir=join(temp.path,'pool');
  let app,pool,service;
  try{
    app=await start({dir:join(temp.path,'chain'),password:random(),hybridValidators:4,port:0});
    const node=new Orethium(app.url);
    const {network,pool:from}=await initialize(dir,node,password);
    pool=coordinator(dir,node);
    const a=pool.enroll('high',generateFastWallet().address),b=pool.enroll('low',generateFastWallet().address);
    service=await serve(pool,0);
    const high=workerClient(a,service.url),low=workerClient(b,service.url);
    pool.setTarget('high',15);
    const ticket=await high.job();
    assert.equal(ticket.format,'OTH-POOL-2');
    const {round}=ticket;
    const pin=(await node.block(0)).hash;
    assert.throws(()=>fixtureValue(pool).receipt(round,password),/confirmed/);
    // Guarantee a visible 13-bit contribution alongside 15-bit work.
    for(let i=0;i<12;i++){
      const t=await low.job();
      const enough=shareChecker(t.round,13);
      let n=t.start;
      while(n<t.start+t.count&&(!enough(n)||validProof(t.round,n)))n++;
      const shares=n<t.start+t.count?[n]:[];
      const ack=await low.submit({round,start:t.start,shares});
      if(ack.accepted)break;
    }
    assert.equal((await low.stats()).units,1);
    for(let i=0;i<160;i++){
      const t=i?await high.job():ticket;
      const result=await solve(t);
      const ack=await high.submit(result);
      assert.equal(ack.units,ack.accepted*4);
      assert.equal(ack.shareBits,15);
      assert((await high.submit(result)).replayed);
      if(ack.solution!==null)break;
    }
    const stat=await high.stats();
    assert(stat.shares>0&&stat.units===4*stat.shares&&stat.assigned===stat.returned);
    const plan=(await pool.settle(round,password)).latest;
    assert.equal((await high.status()).claimId,fixtureValue(plan).claimId);
    const actual=(await pool.settle(round,password,fixtureValue(plan).approval)).latest;
    assert.equal(fixtureValue(actual).phase,'paid');
    const workerStatus=await low.status();
    assert.equal(workerStatus.paymentId,fixtureValue(actual).paymentId);
    assert.equal(workerStatus.forAddress,fixtureValue(actual).payments.find((p)=>p.to===b.payout).amount);
    assert.equal(fixtureValue(fixtureValue(actual).counts.find(x=>x.to===a.payout)).count,stat.units);
    assert.equal(fixtureValue(fixtureValue(actual).counts.find(x=>x.to===b.payout)).count,1);
    const receipt=pool.receipt(round,password);
    const expected={from,network,round};
    const offline=verifyReceipt(receipt,expected);
    assert.equal(offline.certifiedInclusion,false);
    assert.deepEqual(offline.payments,fixtureValue(actual).payments);
    assert.equal(offline.units,stat.units+1);
    for(const privateValue of [a.token,b.token,password,'"high"','"low"'])assert(!JSON.stringify(receipt).includes(privateValue));
    const inputs={pin,origins:[app.url],claimHeight:1,paymentHeight:2};
    const confirmed=await confirmReceipt(receipt,expected,inputs);
    assert(confirmed.certifiedInclusion);
    assert.equal(confirmed.paymentId,fixtureValue(actual).paymentId);
    await assert.rejects(confirmReceipt(receipt,expected,{...inputs,pin:random()}));
    for(const position of [10,5000]){
      const bytes=Buffer.from(receipt.signature,'base64');bytes[position]^=1;
      assert.throws(()=>verifyReceipt({...receipt,signature:bytes.toString('base64')},expected),/signature/);
    }
    assert.throws(()=>verifyReceipt(receipt,{...expected,round:random()}));
    const modified=structuredClone(receipt);
    modified.body.records[0].shares=[];
    assert.throws(()=>verifyReceipt(modified,expected));
    console.log(JSON.stringify({mixedTargets:[13,15],shares:offline.shares,weightedUnits:offline.units,
      certifiedInclusion:true,amount:offline.amount,participants:offline.payments.length}));
  }finally{await service?.close();pool?.close();await app?.close();temp.remove()}
});
