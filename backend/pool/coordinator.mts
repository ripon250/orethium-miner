import type { SQLInputValue } from 'node:sqlite';
import type { Orethium, VerifiedReceipt, Tx as ApiTransaction } from '../sdk/index.mjs';
import type { Transaction } from '../records.mjs';
import type { Block } from '../network/protocol.mjs';
import type { WorkRecord } from './receipt.mjs';
type Password=string|undefined;
type Wallet=ReturnType<typeof generateFastWallet>;
export interface SharePacket {round:string;start:number;shares:number[]}
// Orethium local pool coordinator. HTTP workers never load the pool signing key.
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as sleep} from 'node:timers/promises';
import {createHash, randomBytes} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {openVault,protect,unprotect} from '../services/vault.mjs';
import {generateFastWallet,validAddress,signTx,authenticatedSigner,keyVersion} from '../ledger/signatures.mjs';
import {applyBlock,createDevGenesis} from '../ledger/index.mjs';
import {committee,genesisBlock,execute,verifyCertificate} from '../network/protocol.mjs';
import {miningChallenge,validProof} from '../ledger/mining.mjs';
import {MINING_REWARD} from '../ledger/emission.mjs';

import {RANGE,SHARE_BITS,MAX_WAIT_SECONDS,adaptiveTarget,isTarget,weight,checkShares} from './work10.mjs';
import {split} from './split.mjs';
import {signReceipt} from './receipt.mjs';
export {RANGE,SHARE_BITS,split};
const hash=(data:string)=>createHash('sha256').update(data).digest('hex');
const check:(ok:unknown,message:string)=>asserts ok=(ok,message)=>{if(!ok)throw Error(message)};
const counter=(n:unknown):n is number=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=0&&!Object.is(n,-0);
// Check the storage boundary before arithmetic or constructing a signing
// intent. Reject unexpected storage classes instead of coercing them.
function storedNumber(value:unknown){
  if(typeof value!=='number'||!counter(value))throw Error('Invalid pool counter');
  return value;
}
function storedText(value:unknown){
  if(typeof value!=='string'||!value)throw Error('Invalid pool text field');
  return value;
}
const ident=(s:unknown):s is string=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const workerName=(name:unknown):name is string=>typeof name==='string'&&/^[A-Za-z0-9_-]{1,32}$/.test(name);
const file=(dir:string)=>join(dir,'pool.sqlite');
const role='pool-only-04';
function key<T>(dir:string,password:Password,operation:(k:Buffer)=>T){
  const vault=openVault(dir,password), k=vault.derive(role);
  try{return operation(k)}
  finally{k.fill(0);vault.close()}
}
function create(dir:string,password:Password,network:string){
  check(ident(network),'Invalid node network');
  mkdirSync(dir,{recursive:true,mode:0o700});
  for(const name of ['pool.sqlite','signer.oth','vault.oth','network','faucet.oth'])
    check(!existsSync(join(dir,name)),'Use a fresh dedicated pool directory');
  const wallet=generateFastWallet();
  const clear=Buffer.from(JSON.stringify(wallet));
  try{
    key(dir,password,k=>writeFileSync(join(dir,'signer.oth'),protect(k,role,clear),{flag:'wx',mode:0o600}));
  }finally{clear.fill(0)}
  writeFileSync(file(dir),'',{flag:'wx',mode:0o600});
  const db=new DatabaseSync(file(dir));
  try{
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE identity(network TEXT PRIMARY KEY, address TEXT NOT NULL, height INTEGER NOT NULL) STRICT;
      CREATE TABLE workers(name TEXT PRIMARY KEY,payout TEXT NOT NULL,token TEXT UNIQUE,enabled INTEGER NOT NULL) STRICT;
      CREATE TABLE rounds(id TEXT PRIMARY KEY,epoch INTEGER,nonce INTEGER,baseline INTEGER,
        phase TEXT NOT NULL,solution INTEGER,claim TEXT,amount INTEGER,payment TEXT) STRICT;
      CREATE UNIQUE INDEX unfinished ON rounds((1)) WHERE phase IN ('open','won','claiming','claimed','paying');
      CREATE TABLE jobs(round TEXT REFERENCES rounds(id),start INTEGER,name TEXT REFERENCES workers(name),
        result TEXT,PRIMARY KEY(round,start)) STRICT;
      CREATE UNIQUE INDEX pending ON jobs(round,name) WHERE result IS NULL;
      CREATE TABLE shares(round TEXT REFERENCES rounds(id),candidate INTEGER,name TEXT REFERENCES workers(name),
        PRIMARY KEY(round,candidate)) STRICT;`);
    db.prepare('INSERT INTO identity VALUES(?,?,0)').run(network,wallet.address);
    db.exec('COMMIT');
    return {network,pool:wallet.address};
  }finally{db.close()}
}

export async function initialize(dir:string,node:Orethium,password:Password){
  const state=await node.status();
  check(!state.readOnly,'Use a writable full node for pool work');
  check(state.validatorSuite===4,'Use a suite 04 node');
  return create(dir,password,state.network);
}

// Payouts use the independently replayed account change. A receipt or a
// coordinator-supplied quote by itself cannot authorize a reward amount.
async function replaySettlement(node:Orethium,network:string,from:string,tx:Transaction,receipt:VerifiedReceipt){
  check(counter(receipt.height)&&receipt.height>0,'Invalid settlement height');
  const {genesis,keys}=await node.request('committee');
  const validators=committee(keys);
  let state=createDevGenesis(genesis.treasury,keys);
  check(state.network===network&&keys.every(k=>keyVersion(k)===4),'Pool committee mismatch');
  let parent:Block=genesisBlock(state,keys);
  for(let height=1;height<=receipt.height;height++){
    const block=await node.block(height);
    verifyCertificate(validators,block);
    state=execute(parent,state,block,applyBlock);
    parent=block;
  }
  check(parent.hash===receipt.blockHash&&parent.txs.some(t=>t.id===tx.id)&&
    state.accounts[from]?.nonce===tx.nonce,'Missing finalized settlement');
  return state.accounts[from].mined;
}
export function coordinator(dir:string,node:Orethium){
  check(existsSync(file(dir)),'Initialize a dedicated pool first');
  const db=new DatabaseSync(file(dir),{timeout:3000});
  db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;');
  // Legacy jobs carry 13 bits and are worth one unit. Add only side tables
  // so the original rows and previously signed payout plans stay unchanged.
  db.exec(`CREATE TABLE IF NOT EXISTS target_policy(
     name TEXT PRIMARY KEY REFERENCES workers(name), mode INTEGER NOT NULL CHECK(mode=0 OR mode BETWEEN 13 AND 16)) STRICT;
    CREATE TABLE IF NOT EXISTS work_log(
     round TEXT NOT NULL,start INTEGER NOT NULL,name TEXT NOT NULL REFERENCES workers(name),
     bits INTEGER NOT NULL CHECK(bits BETWEEN 13 AND 16),created INTEGER NOT NULL,elapsed INTEGER,
     PRIMARY KEY(round,start),FOREIGN KEY(round,start) REFERENCES jobs(round,start)) STRICT;
    CREATE INDEX IF NOT EXISTS worker_samples ON work_log(name,created DESC);
    CREATE INDEX IF NOT EXISTS worker_jobs ON jobs(name,round);
    CREATE INDEX IF NOT EXISTS worker_shares ON shares(name,round);`);
  const get=(sql:string,...values:SQLInputValue[])=>db.prepare(sql).get(...values);
  const all=(sql:string,...values:SQLInputValue[])=>db.prepare(sql).all(...values);
  const run=(sql:string,...values:SQLInputValue[])=>db.prepare(sql).run(...values);
  const transaction=<T,>(fn:()=>T)=>{
    db.exec('BEGIN IMMEDIATE');
    try{const value=fn();db.exec('COMMIT');return value}
    catch(e){db.exec('ROLLBACK');throw e}
  };
  const identity=get('SELECT * FROM identity');
  const network=storedText(identity?.network),address=storedText(identity?.address);
  check(ident(network)&&validAddress(address),'Invalid pool identity');
  const from=address;
  function readRound(sql:string,...values:SQLInputValue[]){
    const row=get(sql,...values);
    if(!row)return undefined;
    const id=storedText(row.id),phase=storedText(row.phase);
    const nonce=storedNumber(row.nonce),epoch=storedNumber(row.epoch),baseline=storedNumber(row.baseline);
    check(['open','won','claiming','claimed','paying','paid','expired'].includes(phase)&&
      id===miningChallenge(network,from,nonce,epoch),'Invalid stored mining round');
    return {id,phase,nonce,epoch,baseline,amount:row.amount===null?null:storedNumber(row.amount),
      solution:row.solution===null?null:storedNumber(row.solution),
      claim:row.claim===null?null:storedText(row.claim),payment:row.payment===null?null:storedText(row.payment)};
  }
  const active=()=>readRound("SELECT * FROM rounds WHERE phase NOT IN ('paid','expired')");
  const lookup=(id:string)=>readRound('SELECT * FROM rounds WHERE id=?',id);
  const worker=(token:string|undefined)=>{
    check(ident(token),'Worker authentication failed');
    const w=get('SELECT name,payout FROM workers WHERE enabled=1 AND token=?',hash(token));
    check(w&&workerName(w.name)&&validAddress(w.payout)&&w.payout!==from,'Worker authentication failed');
    return {name:storedText(w.name),payout:storedText(w.payout)};
  };
  function register(name:string,payout:string,path?:string){
    check(workerName(name)&&validAddress(payout)&&payout!==from,'Invalid worker or payout address');
    return transaction(()=>{
      const existing=get('SELECT * FROM workers WHERE name=?',name);
      check(!existing||existing.payout===payout,'Payout address is immutable');
      check(existing||storedNumber(get('SELECT count(*) AS n FROM workers')?.n)<1024,'Pool enrollment limit reached');
      const token=randomBytes(32).toString('hex');
      run(`INSERT INTO workers VALUES(?,?,?,1) ON CONFLICT(name)
           DO UPDATE SET token=excluded.token,enabled=1`,name,payout,hash(token));
      const credential={worker:name,network,from,payout,token};
      // Save and flush before the SQL commit. A failed file creation or
      // write rolls back the token update, keeping the last login valid.
      if(path!==undefined)writeFileSync(path,JSON.stringify(credential)+'\n',{flag:'wx',mode:0o600,flush:true});
      return credential;
    });
  }
  function enroll(name:string,payout:string){return register(name,payout)}
  function enrollFile(name:string,payout:string,path:string){
    check(typeof path==='string'&&path.length>0,'Specify a new worker credential file');
    register(name,payout,path);
  }
  function revoke(name:string){
    check(workerName(name),'Invalid worker');
    check(run('UPDATE workers SET token=NULL,enabled=0 WHERE name=?',name).changes===1,'Unknown worker');
    return {revoked:name};
  }
  function setTarget(name:string,mode:number|"auto"){
    check(workerName(name)&&get('SELECT 1 FROM workers WHERE name=?',name),'Unknown worker');
    check(mode==='auto'||isTarget(mode),'Choose auto or 13–16 bits');
    run('INSERT INTO target_policy VALUES(?,?) ON CONFLICT(name) DO UPDATE SET mode=excluded.mode',
      name,mode==='auto'?0:mode);
    return {worker:name,mode,applies:'future tickets only'};
  }
  function target(name:string){
    const mode=storedNumber(get('SELECT mode FROM target_policy WHERE name=?',name)?.mode??SHARE_BITS);
    check(mode===0||isTarget(mode),'Invalid stored worker target');
    if(mode)return {mode,bits:mode};
    const samples=all('SELECT elapsed FROM work_log WHERE name=? AND elapsed IS NOT NULL ORDER BY created DESC,rowid DESC LIMIT 5',name);
    return {mode:'auto',bits:adaptiveTarget(samples.map(row=>storedNumber(row.elapsed)))};
  }
  db.exec('CREATE TABLE IF NOT EXISTS work_targets(round TEXT PRIMARY KEY,bits INTEGER NOT NULL CHECK(bits BETWEEN 18 AND 22)) STRICT');
  function networkTarget(round:string){
    const bits=storedNumber(get('SELECT bits FROM work_targets WHERE round=?',round)?.bits??18);
    check(bits>=18&&bits<=22,'Invalid stored network target');
    return bits;
  }
  const targetField=(round:string)=>networkTarget(round)>18?{networkBits:networkTarget(round)}:{};
  const targetForJob=(round:string,start:number)=>storedNumber(get('SELECT bits FROM work_log WHERE round=? AND start=?',round,start)?.bits??SHARE_BITS);
  async function snapshot(){
    const s=await node.status();
    check(!s.readOnly,'Use a writable full node for pool work');
    check(s.validatorSuite===4&&s.network===network&&s.treasury!==from,'Pool network mismatch');
    const a=await node.account(from);
    check(a.address===from&&counter(a.nonce)&&counter(a.mined??0)&&counter(s.epoch)&&counter(s.height),'Invalid node response');
    const networkBits=s.networkBits??18;
    check(Number.isInteger(networkBits)&&networkBits>=18&&networkBits<=22,'Invalid network target');
    const {canMine,closed,remaining,nextUnlockAt,asOf}=s.emission??{};
    const wait=counter(nextUnlockAt)&&counter(asOf)&&nextUnlockAt>asOf
      ?Math.min(MAX_WAIT_SECONDS,Math.ceil((nextUnlockAt-asOf)/1000)):2;
    return {networkBits,height:s.height,nonce:a.nonce+1,baseline:a.mined??0,epoch:s.epoch,
      canMine:canMine===true,ended:closed===true||remaining===0,wait};
  }
  function matchHeight(s:Snapshot){
    check(run('UPDATE identity SET height=? WHERE height<=?',s.height,s.height).changes===1,'State moved back, retry');
  }
  function current(s:Snapshot){
    matchHeight(s);
    check(!s.ended,'Mining has ended');
    if(!s.canMine)throw Object.assign(Error('No mining budget available'),{retryAfter:s.wait});
    const id=miningChallenge(network,from,s.nonce,s.epoch);
    const r=active();
    if(r?.id===id){
      check(r.phase==='open','Solution found, awaiting settlement');
      check(r.baseline===s.baseline&&s.networkBits===networkTarget(id),'Unexpected mining balance or target');
    }else{
      if(r){
        check(['open','won'].includes(r.phase),'Wait for settlement before fetching another job');
        check(s.epoch>r.epoch||s.nonce>r.nonce,'Stale network snapshot');
        run("UPDATE rounds SET phase='expired' WHERE id=?",r.id);
      }
      run("INSERT INTO rounds(id,epoch,nonce,baseline,phase) VALUES(?,?,?,?,'open')",id,s.epoch,s.nonce,s.baseline);
      run('INSERT INTO work_targets VALUES(?,?)',id,s.networkBits);
    }
    return id;
  }
  async function job(token:string){
    worker(token);
    const s=await snapshot();
    return transaction(()=>{
      const {name,payout}=worker(token), round=current(s);
      const pending=get('SELECT start FROM jobs WHERE round=? AND name=? AND result IS NULL',round,name);
      check(pending||storedNumber(get('SELECT count(*) AS n FROM jobs WHERE round=? AND name=?',round,name)?.n)<256,'Worker range limit reached');
      const start=pending?storedNumber(pending.start):storedNumber(get('SELECT count(*) AS n FROM jobs WHERE round=?',round)?.n)*RANGE;
      check(start%RANGE===0&&start<=2**32-RANGE,'Round exhausted. Wait for a new epoch.');
      const bits=pending?targetForJob(round,start):target(name).bits;
      if(!pending){
        run('INSERT INTO jobs VALUES(?,?,?,NULL)',round,start,name);
        run('INSERT INTO work_log VALUES(?,?,?,?,?,NULL)',round,start,name,bits,Date.now());
      }
      const version=bits===SHARE_BITS?{format:'OTH-POOL-1'}:{format:'OTH-POOL-2',shareBits:bits};
      return {...version,...targetField(round),network,from,nonce:s.nonce,epoch:s.epoch,round,start,count:RANGE,worker:name,payout};
    });
  }
  async function submit(token:string,packet:SharePacket){
    worker(token);
    check(packet&&Object.keys(packet).sort().join()==='round,shares,start','Invalid response fields');
    const {round,start,shares:submitted}=packet;
    check(ident(round)&&counter(start)&&start%RANGE===0&&start<=2**32-RANGE&&
          Array.isArray(submitted)&&submitted.length<=256,'Invalid response');
    // Freeze the validated candidates against caller edits while snapshot() awaits the node.
    const shares=submitted.slice();
    const bits=targetForJob(round,start);
    const solution=checkShares(round,start,bits,shares,networkTarget(round));
    const digest=hash(JSON.stringify(shares));
    const s=await snapshot();
    return transaction(()=>{
      const {name}=worker(token);
      const ticket=get('SELECT * FROM jobs WHERE round=? AND start=? AND name=?',round,start,name);
      check(ticket,'Unknown worker assignment');
      check(targetForJob(round,start)===bits,'Assignment changed');
      const ack={round,start,...targetField(round),accepted:shares.length,solution,shareBits:bits,units:shares.length*weight(bits)};
      if(ticket.result){
        check(ticket.result===digest,'Conflicting response');
        return {...ack,replayed:true};
      }
      check(round===current(s),'Stale round');
      for(const n of shares)run('INSERT INTO shares VALUES(?,?,?)',round,n,name);
      run('UPDATE jobs SET result=? WHERE round=? AND start=?',digest,round,start);
      run('UPDATE work_log SET elapsed=max(0,?-created) WHERE round=? AND start=?',Date.now(),round,start);
      if(solution!==null)run("UPDATE rounds SET phase='won',solution=? WHERE id=?",solution,round);
      return {...ack,replayed:false};
    });
  }
  type Snapshot=Awaited<ReturnType<typeof snapshot>>;
  function summary(r:ReturnType<typeof readRound>){
    if(!r)return null;
    const counts=all(`SELECT w.payout AS 'to',sum(1 << (coalesce(t.bits,13)-13)) AS count FROM shares s
       JOIN workers w ON s.name=w.name LEFT JOIN work_log t ON t.round=s.round AND t.start=(s.candidate/65536)*65536
       WHERE s.round=? GROUP BY w.payout ORDER BY w.payout`,r.id)
       .map(row=>({to:storedText(row.to),count:storedNumber(row.count)}));
    const payments=r.amount?split(r.amount,counts):null;
    return {round:r.id,phase:r.phase,solution:r.solution,epoch:r.epoch,nonce:r.nonce,counts,
      actualReward:r.amount,payments,approval:payments?hash(JSON.stringify([network,from,r.id,payments])):null,
      claimId:r.claim?JSON.parse(r.claim).id:null,paymentId:r.payment?JSON.parse(r.payment).id:null};
  }
  const report=(id?:string)=>({network,from,latest:summary(id?lookup(id):readRound('SELECT * FROM rounds ORDER BY rowid DESC LIMIT 1'))});
  function unlocked<T>(password:Password,operation:(wallet:Wallet)=>T){
    check(existsSync(join(dir,'vault.oth')),'Original vault is missing');
    return key(dir,password,k=>{
      const bytes=unprotect(k,role,readFileSync(join(dir,'signer.oth'),'utf8'));
      try{
        const wallet=JSON.parse(bytes.toString('utf8'));
        check(wallet.address===from,'Pool key mismatch');
        return operation(wallet);
      }finally{bytes.fill(0)}
    });
  }
  function sign(password:Password,nonce:number,action:Transaction["action"]){
    return unlocked(password,wallet=>{
      const tx=signTx(wallet,nonce,{...action,network});
      check(authenticatedSigner(tx)===from,'Signer mismatch');
      return tx;
    });
  }
  function receipt(id:string,password:Password){
    check(ident(id),'Specify a paid round');
    const body=transaction(()=>{
      const r=lookup(id);
      check(r?.phase==='paid','Round has no confirmed payout');
      const records:WorkRecord[]=[];
      const rows=db.prepare(`SELECT s.candidate AS n,w.payout AS destination,j.start AS start,coalesce(t.bits,13) AS bits
        FROM shares s JOIN workers w ON s.name=w.name
        JOIN jobs j ON j.round=s.round AND j.name=s.name AND j.start=(s.candidate/65536)*65536
        LEFT JOIN work_log t ON t.round=s.round AND t.start=j.start
        WHERE s.round=? ORDER BY s.candidate`);
      for(const {n,destination,start,bits} of rows.iterate(id)){
        if(records.at(-1)?.start!==start)records.push({start:storedNumber(start),to:storedText(destination),bits:storedNumber(bits),shares:[]});
        records[records.length-1].shares.push(storedNumber(n));
      }
      check(r.amount!==null&&r.claim&&r.payment,'Missing settlement data');
      const claim=JSON.parse(r.claim);
      check(claim.action.network===network,'Pool network mismatch');
      return {format:'OTH-SHARES-1',...targetField(id),round:id,records,amount:r.amount,claim,payment:JSON.parse(r.payment)};
    });
    return unlocked(password,wallet=>signReceipt(body,wallet));
  }
  // Persist a signed intent before submitting. If a response is lost, consult
  // the original transaction and nonce before sending exactly that intent again.
  async function settle(id:string,password:Password,approval?:string){
    return settleIntent(id,password,approval);
  }
  async function settleIntent(id:string,password:Password,approval:string|undefined,session?:{verify():void}){
    check(ident(id),'Specify the exact round');
    const pay=approval!==undefined;
    const phase=pay?'paying':'claiming';
    const s=await snapshot();
    const tx=transaction(()=>{
      matchHeight(s);
      const r=lookup(id);
      check(r,'Unknown round');
      if(session){
        session.verify();
        check(r.phase===(pay?'claimed':'won'),'Round changed. Reconcile manually before continuing.');
        // Before any signature, a temporarily exhausted or stale challenge
        // can wait for an eligible worker request. Never retry a signed intent.
        if(!pay){
          check(!s.ended,'Mining has ended');
          check(r.nonce===s.nonce,'Pool nonce changed');
          if(!s.canMine||r.epoch!==s.epoch)return null;
        }
      }
      if(r.phase==='paid'||(!pay&&['claimed','paying'].includes(r.phase)))return null;
      check(r.phase===phase||r.phase===(pay?'claimed':'won'),'Round is not ready');
      const plan=summary(r);
      check(plan,"Missing settlement plan");
      if(pay)check(ident(approval)&&approval===plan.approval,'Check the payout plan and approve its exact digest');
      const action=pay?{type:'multiTransfer',payments:plan.payments,memo:'OTH pool '+id}:
        {type:'mine',epoch:r.epoch,solution:r.solution};
      const nonce=pay?r.nonce+1:r.nonce;
      if(r.phase===phase){
        const pending:Transaction=JSON.parse(storedText(pay?r.payment:r.claim));
        check(pending.nonce===nonce&&authenticatedSigner(pending)===from&&pending.from===from&&
          JSON.stringify(pending.action)===JSON.stringify({...action,network}),'Stored intent changed');
        return pending;
      }
      check(s.nonce===nonce,'Pool nonce changed');
      if(!pay)check(s.epoch===r.epoch&&s.baseline===r.baseline&&s.canMine&&networkTarget(id)===s.networkBits&&r.solution!==null&&validProof(id,r.solution,s.networkBits),'Round expired or budget exhausted');
      const signed=sign(password,nonce,action);
      check(signed.id&&signed.signature&&signed.from===from,'Missing signed settlement');
      run(pay?"UPDATE rounds SET phase='paying',payment=? WHERE id=?":"UPDATE rounds SET phase='claiming',claim=? WHERE id=?",JSON.stringify(signed),id);
      return signed;
    });
    if(!tx)return report(id);
    check(tx.id&&tx.signature&&validAddress(tx.from),'Invalid settlement transaction');
    if(s.nonce===tx.nonce){
      if(!pay&&s.epoch>storedNumber(tx.action.epoch)){
        run("UPDATE rounds SET phase='expired' WHERE id=? AND phase='claiming'",id);
        throw Error('Unconfirmed proof expired');
      }
      await node.request('simulate',{txs:[tx]});
      session?.verify();
      await node.submit([tx as ApiTransaction]);
    }
    const receipt=await node.receipt(tx.id);
    check(receipt.verified===true&&receipt.votes>=3&&receipt.tx.id===tx.id&&receipt.tx.from===from&&
      authenticatedSigner(receipt.tx)===from,'Invalid receipt');
    const mined=await replaySettlement(node,network,from,tx,receipt);
    const after=await snapshot();
    transaction(()=>{
      matchHeight(after);
      const r=lookup(id);
      check(r,'Missing settlement round');
      if(r.phase!==phase)return;
      check(after.nonce===tx.nonce+1,'Unexpected account nonce');
      check(after.baseline===mined,'Reported and verified amounts differ');
      const reward=mined-r.baseline;
      check(counter(reward)&&reward>0&&reward<=MINING_REWARD,'Unexpected mined balance change');
      if(pay){
        check(r.amount===reward,'Payout mismatch');
        run("UPDATE rounds SET phase='paid' WHERE id=?",id);
      }else{
        run("UPDATE rounds SET phase='claimed',amount=? WHERE id=?",reward,id);
      }
    });
    return report(id);
  }
  // The operator reviews an immutable copy of the roster. No worker HTTP
  // handler holds a signing session. Revoked names retain their earned shares.
  function reviewAutomatic(){
    const roster=()=>all('SELECT name,payout,enabled FROM workers ORDER BY name');
    const workers=roster();
    check(workers.length&&workers.every(w=>workerName(w.name)&&validAddress(w.payout)&&
      w.payout!==from&&(w.enabled===0||w.enabled===1)),'Review the worker enrollments first');
    const pin=JSON.stringify(workers);
    const ready=()=>{
      const r=active();
      check(!r||['open','won'].includes(r.phase),'Unresolved settlement. Reconcile the original intent manually.');
      return r;
    };
    ready();
    const policy=Object.freeze({network,from,workers:Object.freeze(workers.map(w=>Object.freeze(w))),
      maximumPerRoundMicroOTH:MINING_REWARD});
    let started=false;
    async function run(password:Password,signal:AbortSignal,notify=console.log){
      check(!started&&signal instanceof AbortSignal,'Review and approve a new foreground session');
      started=true;
      const verify=()=>{
        signal.throwIfAborted();
        check(JSON.stringify(roster())===pin,'Worker roster changed. Review before restarting.');
      };
      const session={verify};
      while(!signal.aborted){
        verify();
        const r=ready();
        if(r?.phase==='won'){
          const claim=(await settleIntent(r.id,password,undefined,session)).latest;
          check(claim,'Missing claim record');
          if(claim.phase!=='won'){
            check(claim.phase==='claimed'&&ident(claim.approval),'Check the claim manually');
            notify(JSON.stringify(claim));
            if(signal.aborted)return;
            const paid=(await settleIntent(r.id,password,claim.approval,session)).latest;
            check(paid?.phase==='paid','Check the payout manually');
            notify(JSON.stringify(paid));
          }
        }
        if(!signal.aborted)await sleep(1000,undefined,{signal}).catch(error=>{
          if(!signal.aborted)throw error;
        });
      }
    }
    return {policy,run};
  }
  function status(token:string|undefined){
    const w=worker(token),r=readRound('SELECT * FROM rounds ORDER BY rowid DESC LIMIT 1');
    const totals=r?summary(r):null;
    return {...w,from,network,round:r?.id??null,phase:r?.phase??'idle',
      shares:r?get('SELECT count(*) AS n FROM shares WHERE round=? AND name=?',r.id,w.name)?.n:0,
      forAddress:totals?.payments?.find(row=>row.to===w.payout)?.amount??0,
      claimId:totals?.claimId??null,paymentId:totals?.paymentId??null};
  }
  function stats(token:string){
    const {name}=worker(token);
    const work=get(`SELECT count(*) AS shares,coalesce(sum(1 << (coalesce(t.bits,13)-13)),0) AS units
      FROM shares s LEFT JOIN work_log t ON t.round=s.round AND t.start=(s.candidate/65536)*65536
      WHERE s.name=?`,name);
    const jobs=get('SELECT count(*) AS assigned,count(result) AS returned FROM jobs WHERE name=?',name);
    check(work&&jobs,'Missing work totals');
    return {network,from,name,...target(name),shares:storedNumber(work.shares),units:storedNumber(work.units),
      assigned:storedNumber(jobs.assigned),returned:storedNumber(jobs.returned)};
  }
  function close(){if(db.isOpen)db.close()}
  return {enroll,enrollFile,revoke,identify:worker,status,job,submit,report,settle,reviewAutomatic,setTarget,stats,receipt,close};
}
