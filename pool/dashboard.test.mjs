import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtempDisposableSync,readFileSync,unlinkSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {generateFastWallet} from '../sdk/index.mjs';
import {initialize,coordinator} from './coordinator.mjs';
import {startDashboard} from './dashboard.mjs';

const id=()=>randomBytes(32).toString('hex');
const mockNode=()=>({
  network:id(),epoch:0,
  status(){return {network:this.network,epoch:this.epoch,validatorSuite:4,height:4,networkBits:this.networkBits,emission:{canMine:true}}},
  account:address=>({address,nonce:0})
});
async function serveStatus(node){
  const server=createServer((req,res)=>{
    assert.equal(req.url,'/api/status');
    assert.equal(req.method,'GET');
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(node.status()));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const bound=server.address();
  assert(bound && typeof bound !== 'string');
  return {url:'http://127.0.0.1:'+bound.port,close:()=>server.close()};
}

test('dashboard reads an initialized pool without its signer and requires an optional network pin',async()=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'oth-board-')),dir=temp.path,node=mockNode();
  let app,source;
  try{
    await initialize(dir,node,id());
    unlinkSync(join(dir,'signer.oth'));unlinkSync(join(dir,'vault.oth'));
    const initial=readFileSync(join(dir,'pool.sqlite'));
    await assert.rejects(startDashboard(dir,{port:0,expectedNetwork:id()}),/Pool network mismatch/);
    await assert.rejects(startDashboard(dir,{port:0,node:'http://192.0.2.1:9001'}),/loopback/);
    source=await serveStatus(mockNode());
    app=await startDashboard(dir,{port:0,node:source.url,expectedNetwork:node.network});
    const req=(path,opts)=>fetch(app.url+path,opts);
    const response=await req('/api/rounds');
    assert.equal(response.status,200);
    const value=await response.json();
    assert.equal(value.network,node.network);
    assert.equal(value.explorer,null);
    assert.deepEqual(value.stats,{enrolled:0,rounds:0,paidRounds:0,paid:0,pending:0});
    assert.deepEqual(value.rounds,[]);
    assert.equal(value.next,null);
    assert.equal((await req('/api/rounds',{headers:{origin:'https://example.invalid'}})).status,403);
    assert.equal((await req('/v1/job',{method:'POST'})).status,405);
    for(const path of ['/pool.sqlite','/signer.oth','/api/rounds?before=0','/api/rounds?before=2&before=1','/api/session'])
      assert.equal((await req(path)).status,404);
    for(const path of ['/','/dashboard.css','/dashboard.js','/oth.png','/medium.woff2','/regular.woff2','/icons.js','/web/icons.js']){
      const item=await req(path);
      assert.equal(item.status,200);
      assert.match(item.headers.get('content-security-policy'),/frame-ancestors 'none'/);
      await item.arrayBuffer();
    }
    assert.deepEqual(readFileSync(join(dir,'pool.sqlite')),initial);
    const firstClose=app.close();
    const repeated=app.close();
    await Promise.all([firstClose,repeated]);
    assert.equal(firstClose,repeated);
    await app.close();
  }finally{await app?.close();source?.close();temp.remove()}
});

test('pool snapshots paginate real coordinator jobs and never publish worker identities or signed intents',async()=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'oth-rounds-')),dir=temp.path,node=mockNode();
  let pool,app,source,fixture;
  try{
    const identity=await initialize(dir,node,id());
    pool=coordinator(dir,node);
    const worker=pool.enroll('private-worker-name',generateFastWallet().address);
    source=await serveStatus(node);
    app=await startDashboard(dir,{port:0,node:source.url});
    const snapshot=async(query='')=>{
      const response=await fetch(app.url+'/api/rounds'+query);
      assert.equal(response.status,200);
      const text=await response.text();
      for(const secret of [worker.worker,worker.token,worker.payout,identity.pool,'fake-signature'])
        assert(!text.includes(secret));
      return JSON.parse(text);
    };
    let ticket;
    for(let i=0;i<10;i++){
      node.epoch=i;
      node.networkBits=i===9?22:18;
      ticket=await pool.job(worker.token);
      await pool.submit(worker.token,{round:ticket.round,start:0,shares:[]});
    }
    const recent=await snapshot(),older=await snapshot('?before='+recent.next);
    assert.equal(recent.explorer.origin,source.url);
    assert.equal(recent.rounds.length,8);
    assert.equal(recent.rounds[0].phase,'open');
    assert.equal(recent.rounds[0].networkBits,22);
    assert.equal(recent.rounds[1].networkBits,18);
    assert.equal(recent.rounds[0].returned,1);
    assert.deepEqual(older.rounds.map(r=>r.number),[2,1]);
    assert.equal(older.next,null);
    assert.equal(recent.stats.enrolled,1);
    pool.revoke(worker.worker);
    assert.equal((await snapshot()).stats.enrolled,0);
    // In-memory-style fixture values exercise disclosure boundaries only.
    fixture=new DatabaseSync(join(dir,'pool.sqlite'));
    const claim=id().toUpperCase(),payment=id().toUpperCase();
    const stub=id=>JSON.stringify({id,signature:'fake-signature'});
    fixture.prepare("UPDATE rounds SET phase='claiming',claim=? WHERE id=?").run(stub(claim),ticket.round);
    assert.equal((await snapshot()).rounds[0].claimId,null);
    fixture.prepare("UPDATE rounds SET phase='paying',amount=14,payment=? WHERE id=?").run(stub(payment),ticket.round);
    const pending=await snapshot();
    assert.equal(pending.rounds[0].claimId,claim);
    assert.equal(pending.rounds[0].paymentId,null);
    assert.equal(pending.stats.pending,14);
    assert.equal(pending.stats.paid,0);
    fixture.prepare("UPDATE rounds SET phase='paid' WHERE id=?").run(ticket.round);
    const paid=await snapshot();
    assert.equal(paid.stats.paidRounds,1);
    assert.equal(paid.stats.pending,0);
    assert.equal(paid.stats.paid,14);
    assert.equal(paid.rounds[0].paymentId,payment);
    fixture.prepare("UPDATE rounds SET payment=? WHERE id=?").run(stub('bad'),ticket.round);
    assert.equal((await fetch(app.url+'/api/rounds')).status,503);
  }finally{fixture?.close();pool?.close();await app?.close();source?.close();temp.remove()}
});

test('dashboard recognizes the original 18 bit layout and a live difficulty table upgrade',async()=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'oth-board-target-')),dir=temp.path,node=mockNode();
  let pool,app,source,fixture;
  try{
    await initialize(dir,node,id());
    pool=coordinator(dir,node);
    const w=pool.enroll('target',generateFastWallet().address);
    const ticket=await pool.job(w.token);
    pool.close();pool=null;
    fixture=new DatabaseSync(join(dir,'pool.sqlite'));
    fixture.exec('DROP TABLE work_targets');
    source=await serveStatus(node);
    app=await startDashboard(dir,{port:0,node:source.url});
    const snapshot=async()=>fetch(app.url+'/api/rounds');
    assert.equal((await (await snapshot()).json()).rounds[0].networkBits,18);
    pool=coordinator(dir,node);
    node.epoch=1;
    node.networkBits=21;
    await pool.job(w.token);
    const rounds=(await (await snapshot()).json()).rounds;
    assert.deepEqual(rounds.map(r=>r.networkBits),[21,18]);
    assert.equal(rounds[1].id,ticket.round);
  }finally{fixture?.close();pool?.close();await app?.close();source?.close();temp.remove()}
});
