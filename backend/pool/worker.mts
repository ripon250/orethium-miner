import type { SharePacket } from './coordinator.mjs';
interface Credential {token:string;worker:string;network:string;from:string;payout:string}
// Wire projections only. Each operation checks its reply against the local enrollment.
interface Replies {
  status:{name:string;payout:string;from:string;network:string;round:string|null;phase:string;shares:number;forAddress:number;claimId:string|null;paymentId:string|null};
  stats:{name:string;from:string;network:string;mode:string|number;bits:number;shares:number;units:number;assigned:number;returned:number};
  job:unknown;
  share:{round:string;start:number;accepted:number;shareBits?:number;units?:number;networkBits?:number;replayed:boolean;solution:number|null};
}
import {parseRequest,classify} from '../miners/proof.js';
import {setTimeout as sleep} from 'node:timers/promises';
import {readFileSync,statSync,writeFileSync} from 'node:fs';
import {createInterface} from 'node:readline/promises';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {authenticatedClient} from './tls.mjs';
import {SHARE_BITS,MAX_WAIT_SECONDS,isTarget,weight,checkShares} from './work10.mjs';

function parsePoolTicket(data:unknown){
  const ticket=parseRequest(JSON.stringify(data));
  if(!['OTH-POOL-1','OTH-POOL-2'].includes(ticket.format))throw Error('Expected a pool ticket');
  return ticket;
}

function read(path:string){
  if(!path||statSync(path).size>4096)throw Error('Expected a small worker JSON file');
  try{return JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''))}
  catch{throw Error('Invalid worker JSON file')}
}
export function workerClient(credential:Credential,url='http://127.0.0.1:19848',tlsDirectory?:string){
  const tls=tlsDirectory!==undefined;
  if(!tls&&(!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(url)||new URL(url).origin!==url||new URL(url).port==='0'))
    throw Error('Use a loopback worker endpoint or supply an HTTPS origin and mutual TLS profile');
  const {token,worker,network,from,payout}=credential;
  const digest=(x:unknown)=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
  // Ledger transaction IDs use uppercase hex. Round and enrollment hashes use lowercase.
  const transactionId=(x:unknown)=>typeof x==='string'&&/^[A-F0-9]{64}$/.test(x);
  const count=(x:unknown)=>typeof x==="number"&&Number.isSafeInteger(x)&&x>=0;
  if(!digest(token))throw Error('Invalid worker credential');
  const secure=tls?authenticatedClient(tlsDirectory,url,worker):null;
  async function request<M extends keyof Replies>(method:M,data={}):Promise<Replies[M]>{
    if(secure)return secure(method,data,token) as Promise<Replies[M]>;
    const response=await fetch(url+'/v1/'+method,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(data)});
    const value=await response.json();
    if(!response.ok){
      const error=Error(value.error||'Worker service unavailable');
      const wait=Number(response.headers.get('retry-after'));
      if(response.status===409&&Number.isInteger(wait)&&wait>=1&&wait<=MAX_WAIT_SECONDS)
        Object.assign(error,{code:'OTH_POOL_WAIT',retryAfter:wait});
      throw error;
    }
    return value;
  }
  return {
    status:async()=>{
      const {name,payout:address,from:pool,network:net,round,phase,shares,forAddress,claimId,paymentId}=await request('status');
      if(name!==worker||address!==payout||pool!==from||net!==network||
         (round!==null&&!digest(round))||![claimId,paymentId].every(x=>x===null||transactionId(x))||
         !count(shares)||!count(forAddress)||
         !['idle','open','expired','won','claiming','claimed','paying','paid'].includes(phase))
        throw Error('Unexpected pool status or enrollment mismatch');
      return {name,payout,from,network,round,phase,shares,forAddress,claimId,paymentId};
    },
    stats:async()=>{
      const {name,from:pool,network:net,mode,bits,shares,units,assigned,returned}=await request('stats');
      if(name!==worker||pool!==from||net!==network||!isTarget(bits)||(mode!=='auto'&&mode!==bits)||
         ![shares,units,assigned,returned].every(count)||returned>assigned||shares>returned*256||
         units<shares||units>shares*8)throw Error('Unexpected pool statistics');
      return {name,network,from,mode,bits,shares,units,assigned,returned};
    },
    job:async()=>{
      const ticket=parsePoolTicket(await request('job'));
      if(ticket.worker!==worker||ticket.network!==network||
        ticket.from!==from||ticket.payout!==payout)throw Error('Pool ticket does not match local enrollment');
      return ticket;
    },
    submit:async (packet:SharePacket)=>{
      // Reject a misselected credential or backup file before any network I/O.
      const {round,start,shares}=packet??{};
      if(!digest(round)||round===token||Object.keys(packet).sort().join()!=='round,shares,start'||
         !count(start)||start%65536!==0||start>=2**32||
         !Array.isArray(shares)||shares.length>256||
         !shares.every((n,i)=>count(n)&&n>=start&&n<start+65536&&(!i||n>shares[i-1])))
        throw Error('Expected a pool share result');
      const checked=[...shares];
      const ack=await request('share',{round,start,shares:checked});
      const shareBits=ack.shareBits??SHARE_BITS,units=ack.units??checked.length;
      const target=ack.networkBits===undefined?18:ack.networkBits;
      if(!Number.isInteger(target)||target<18||target>22||ack.round!==round||ack.start!==start||ack.accepted!==checked.length||
         typeof ack.replayed!=='boolean'||!isTarget(shareBits)||units!==checked.length*weight(shareBits)||
         ack.solution!==checkShares(round,start,shareBits,checked,target))
        throw Error('Unexpected pool acknowledgment');
      return {round,start,accepted:ack.accepted,solution:ack.solution,replayed:ack.replayed,shareBits,units,
        ...(target===18?{}:{networkBits:target})};
    },
  };
}

// Search one bounded ticket. Imports, status queries and exports do no mining.
export async function solve(ticket:ReturnType<typeof parsePoolTicket>,{signal=undefined,deadline=performance.now()+55000}:{signal?:AbortSignal;deadline?:number}={}){
  ticket=parsePoolTicket(ticket);
  const test=classify(ticket),{round,start,count}=ticket,shares=[];
  const target=ticket.networkBits??18;
  let rest=performance.now()+7;
  for(let n=start;n<start+count;n++){
    if(performance.now()>=rest){
      await sleep(11,undefined,{signal});
      rest=performance.now()+7;
    }
    if(performance.now()>=deadline)throw Error('Session ended. Request the same range again.');
    signal?.throwIfAborted();
    const bits=test(n);
    if(bits)shares.push(n);
    if(bits===target)break;
  }
  return {round,start,shares};
}
// Only an explicit, revocable session may cross range and round boundaries.
// The client validates the enrollment and both targets for every assignment.
export async function runWorker(client:ReturnType<typeof workerClient>,signal:AbortSignal,notify=console.log){
  if(!(signal instanceof AbortSignal))throw Error('A stop signal is required');
  let wait=0;
  while(!signal.aborted){
    try{
      const ticket=await client.job();
      signal.throwIfAborted();
      const data=await solve(ticket,{signal,deadline:Infinity});
      signal.throwIfAborted();
      const report=await client.submit(data);
      if(report.shareBits!==(ticket.shareBits??SHARE_BITS)||(report.networkBits??18)!==(ticket.networkBits??18))
        throw Error('Incorrect credited pool difficulty');
      notify(JSON.stringify(report));
      wait=report.solution!==null?2:0;
      if(wait)notify('Solution accepted. Waiting for the operator to settle this round. Ctrl+C stops.');
    }catch(error){
      if(!(error instanceof Error))throw error;
      if(error.name==='AbortError'&&signal.aborted)return;
      if(!('code' in error)||error.code!=='OTH_POOL_WAIT'||!('retryAfter' in error)||typeof error.retryAfter!=='number')throw error;
      if(wait!==error.retryAfter)notify('Waiting for an eligible range or settlement. Checking again in '+error.retryAfter+' seconds. Ctrl+C stops.');
      wait=error.retryAfter;
    }
    // Even a very fast host stays below the coordinator request limit.
    try{await sleep(wait?wait*1000:100,undefined,{signal})}
    catch(error){if(signal.aborted)return;throw error}
  }
}
/** @param {string[]} argv */
async function main(argv:string[]) {
  const [mode,file,path,...extra]=argv;
  if(extra.length||!['status','stats','export','submit','run'].includes(mode)||!file||
    (['export','submit'].includes(mode)!==!!path))
    throw Error('Usage: node pool/worker.mjs status|stats|run <credential.json> OR export|submit <credential.json> <file.json>');
  const client=workerClient(read(file),process.env.OTH_WORK_URL,process.env.OTH_WORK_TLS);
  if(mode==='status')return console.log(JSON.stringify(await client.status(),null,2));
  if(mode==='stats')return console.log(JSON.stringify(await client.stats(),null,2));
  if(mode==='submit')return console.log(JSON.stringify(await client.submit(read(path)),null,2));
  if(mode==='export'){
    const ticket=await client.job();
    writeFileSync(path,JSON.stringify(ticket)+'\n',{flag:'wx',mode:0o600});
    console.log('Public job saved. Open it in the offline miner. Keep the credential private.');
    return;
  }
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('A foreground interactive terminal is required');
  const rl=createInterface({input:process.stdin,output:process.stdout});
  const controller=new AbortController();
  const interrupt=()=>controller.abort();
  rl.on('SIGINT',interrupt);
  rl.on('close',interrupt);
  process.once('SIGINT',interrupt);
  process.once('SIGTERM',interrupt);
  try{
    const {name,payout,from,network}=await client.status();
    controller.signal.throwIfAborted();
    console.log(JSON.stringify({worker:name,payoutWallet:payout,pool:from,network},null,2));
    console.log('Continuous mining across rounds on one CPU thread uses power and may heat your device.');
    console.log('Local test OTH only. The operator settles rewards. Keep this terminal attended. Ctrl+C stops.');
    const confirm=await rl.question('Type MINE to start and send shares, or press Enter to cancel. ',{signal:controller.signal});
    if(confirm!=='MINE')return console.log('Canceled');
    await runWorker(client,controller.signal);
    console.log('Stopped. Check worker status for settlement.');
  }catch(error){
    if(!controller.signal.aborted||!(error instanceof Error)||error.name!=='AbortError')throw error;
    console.log('Stopped.');
  }finally{process.off('SIGINT',interrupt);process.off('SIGTERM',interrupt);rl.close()}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)
  main(process.argv.slice(2)).catch(e=>{console.error(e.message);process.exitCode=1});
