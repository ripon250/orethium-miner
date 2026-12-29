import {test} from 'node:test';
import assert from 'node:assert/strict';
import {miningChallenge, validProof} from '../ledger/mining.mjs';
import {parseRequest,parsePair,parseRelay,challenge,checker,classify} from './proof.js';
import {shareChecker} from '../pool/work10.mjs';
import {solve} from '../pool/worker.mjs';

const request = {format:'OTH-WORK-1',network:'1'.repeat(64),from:'OTHWwI4cOsWgJp7KsWr5PxUyIfYo4JyX64sUnYhFuErC7fKy7WuAuNqHsRbLg',nonce:1,epoch:0};
test('local pairing rejects extra fields and requires a solo job bound to the reviewed address and network',()=>{
  const pair={format:'OTH-PAIR-1',network:request.network,from:request.from,port:19748,token:'a'.repeat(64)};
  assert.deepEqual(parsePair(JSON.stringify(pair)),pair);
  assert.throws(()=>parseRequest(JSON.stringify(pair)));
  for(const patch of [{port:1023},{port:65536},{port:2000.5},{port:'19748'},{token:'x'.repeat(64)},
    {host:'127.0.0.1'},{from:request.from.toUpperCase()},{network:'abc'},{secret:'never'}])
    assert.throws(()=>parsePair(JSON.stringify({...pair,...patch})));
  const check=(patch)=>parseRelay(JSON.stringify({job:request,claims:0,earned:0,...patch}),pair);
  assert.deepEqual(check({}).job,request);
  assert.equal(check({job:null}).job,null);
  assert.equal(check({claims:1,earned:3802570652,job:null,nextUnlockAt:0}).earned,3802570652);
  assert.throws(()=>parseRelay('{"claims":0,"earned":-0,"job":null}',pair));
  assert.throws(()=>parseRelay(JSON.stringify({claims:0,earned:0,job:request}).replace('"epoch":0','"epoch":-0'),pair));
  for(const patch of [{claims:-1},{earned:1.25},{earned:1e16},{error:'Expired'},{job:{}},
    {claims:1,earned:800_000_000_000_001},{claims:2,earned:1},{claims:0,earned:5},
    {nextUnlockAt:'soon'},{nextUnlockAt:-1},{extra:'invalid'},
    {job:{...request,network:'2'.repeat(64)}},{job:{...request,networkBits:18}},
    {job:{...request,from:'OTHYg4Mq2PsXpT36oUyFkO2qQ6tMa4U7hLyNzYqQcDgYxQpHkZkYvAqC6aCr7'}}])
    assert.throws(()=>check(patch));
});
test('offline challenge and proof match the native verifier', () => {
  const data = parseRequest(JSON.stringify(request));
  const expected = miningChallenge(data.network,data.from,data.nonce,data.epoch);
  assert.equal(Buffer.from(challenge(data)).toString('hex'),expected);
  const verify = checker(data);
  assert(verify(173415));
  assert(validProof(expected,173415));
  for (const n of [0,173414,173416,0xffffffff,0x100000000,-1,-0,0.5]) {
    assert.equal(verify(n),validProof(expected,n));
  }
  assert.equal(checker({...data,epoch:1})(173415),false);
  assert.equal(checker({...data,nonce:2})(173415),false);
});

test('offline import accepts only a bounded work request', () => {
  for (const patch of [{format:'OTH-SIGNED-1'}, {extra:true}, {epoch:-1}, {nonce:0}, {nonce:'1'},
      {epoch:1.2}, {from:request.from.toUpperCase()}, {network:'A'.repeat(64)}]) {
    assert.throws(() => parseRequest(JSON.stringify({...request,...patch})));
  }
  assert.throws(() => parseRequest(' '.repeat(3000)+JSON.stringify(request)));
  assert.throws(() => parseRequest('invalid'));
});

test('phone and desktop agree on weighted shares and adaptive network targets',async()=>{
  const ticket={...request,format:'OTH-POOL-2',worker:'phone',payout:'OTHYg4Mq2PsXpT36oUyFkO2qQ6tMa4U7hLyNzYqQcDgYxQpHkZkYvAqC6aCr7',
    shareBits:16,networkBits:22,start:131072,count:65536,round:Buffer.from(challenge(request)).toString('hex')};
  for(const patch of [{networkBits:18},{networkBits:0},{networkBits:23},{networkBits:null},{networkBits:'21'},
    {shareBits:13},{shareBits:17},{shareBits:15.5},{shareBits:null},{format:'OTH-POOL-1'},{extra:0}]){
    assert.throws(()=>parseRequest(JSON.stringify({...ticket,...patch})));
  }
  for(const shareBits of [14,15,16]){
    const data=parseRequest(JSON.stringify({...ticket,shareBits}));
    const level=classify(data),qualifies=shareChecker(data.round,shareBits);
    // A valid old proof at 18 bits is still a share, but cannot end a 22-bit job.
    assert.equal(level(173415),shareBits);
    assert(!checker(data)(173415));
    for(const n of [131072,135158,137208,140430,142740,153225,173415,196607])
      assert.equal(Boolean(level(n)),qualifies(n));
  }
  const result=await solve(ticket);
  assert.deepEqual(result.shares,[137208,173415]);
});
