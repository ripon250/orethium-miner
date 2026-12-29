// Pool contribution targets only. The ledger target is fixed within an epoch.
import {createHash} from 'node:crypto';
import {validProof} from '../ledger/mining.mjs';
import {HALVING_SLOTS} from '../ledger/emission.mjs';
export const RANGE=65536,SHARE_BITS=13;
// A two-year UTC era can include a leap day. HTTP Retry-After uses whole seconds.
export const MAX_WAIT_SECONDS=Math.ceil(731*86400/HALVING_SLOTS);
export const isTarget=(n:number)=>Number.isInteger(n)&&n>=13&&n<=16;
export function weight(bits:number){
  if(!isTarget(bits))throw Error('Invalid pool target');
  return 2**(bits-SHARE_BITS);
}

// Use a median to limit a single slow response. Only already completed
// assignments are sampled. Network and offline delays can affect the result.
export function adaptiveTarget(durations:number[]){
  if(durations.length!==5||!durations.every(t=>Number.isSafeInteger(t)&&t>=0))return SHARE_BITS;
  const median=durations.slice().sort((a,b)=>a-b)[2];
  return median<125?16:median<250?15:median<500?14:13;
}
export function shareChecker(round:string,bits:number){
  weight(bits);
  if(typeof round!=='string'||!/^[a-f0-9]{64}$/.test(round))throw Error('Invalid round');
  const input=Buffer.alloc(36);
  input.write(round,0,32,'hex');
  return (n:number)=>{
    input.writeUInt32BE(n,32);
    const prefix=createHash('sha256').update(input).digest().readUInt16BE(0);
    return (prefix>>>(16-bits))===0;
  };
}
export function checkShares(round:string,start:number,bits:number,shares:number[],networkBits=18){
  if(!Number.isInteger(networkBits)||networkBits<18||networkBits>22)throw Error("Invalid network target");
  if(!Number.isInteger(start)||start<0||Object.is(start,-0)||start%RANGE||start>2**32-RANGE||
     !Array.isArray(shares)||shares.length>256)throw Error('Invalid response');
  const qualifies=shareChecker(round,bits);
  let last=-1,solution=null;
  for(const n of shares){
    if(solution!==null||!Number.isInteger(n)||Object.is(n,-0)||n<start||n>=start+RANGE||n<=last)
      throw Error('Invalid order, range or duplicate');
    if(!qualifies(n))throw Error('Invalid share');
    if(validProof(round,n,networkBits))solution=n;
    last=n;
  }
  return solution;
}
