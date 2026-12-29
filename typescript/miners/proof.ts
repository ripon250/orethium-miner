export type Pair = {format:'OTH-PAIR-1';token:string;port:number;network:string;from:string};
export type Work = {network:string;from:string;nonce:number;epoch:number;networkBits?:number;shareBits?:number} &
  ({format:'OTH-WORK-1';start?:never}|{format:'OTH-POOL-1'|'OTH-POOL-2';payout:string;worker:string;round:string;start:number;count:number});
import {sha256} from '@noble/hashes/sha2.js';
import {validAddress} from '../client/browser.js';

export const RANGE = 65536;
export const SHARE_BITS = 13;

// Pairing codes authorize only a loopback proof relay. Never accept these
// envelopes as offline work, or take a URL or recipient from a returned job.
export function parsePair(text:string):Pair {
  if(typeof text!=='string'||text.length>2048) throw Error('Invalid pairing code.');
  let pair;
  try { pair=JSON.parse(text); } catch { throw Error('Invalid pairing code.'); }
  if(pair?.format!=='OTH-PAIR-1'||Object.keys(pair).length!==5||
     !Number.isInteger(pair.port)||pair.port<1024||pair.port>65535||
     !validAddress(pair.from)||typeof pair.token!=='string'||!/^[a-f0-9]{64}$/.test(pair.token)||
     typeof pair.network!=='string'||!/^[a-f0-9]{64}$/.test(pair.network))
    throw Error('Invalid pairing code. Export a new one from your wallet.');
  return pair;
}

export function parseRelay(text:string,pair:Pair) {
  if(typeof text!=='string'||text.length>4096) throw Error('Unexpected relay response.');
  let reply;
  try { reply=JSON.parse(text); } catch { throw Error('Invalid relay reply. Check your local connection.'); }
  if(typeof reply?.error==='string')
    throw Error(reply.error.replaceAll(pair.token,'[private]').slice(0,160)||'Relay declined request.');
  const units:(n:number)=>boolean=value=>Number.isSafeInteger(value)&&value>=0&&!Object.is(value,-0);
  if(!units(reply?.claims)||!units(reply.earned)||reply.earned>800_000_000_000_000||
     reply.claims>reply.earned||(reply.claims===0&&reply.earned!==0))
    throw Error('Invalid relay totals.');
  if(!Object.hasOwn(reply,'job')||Object.keys(reply).some(key=>!['job','claims','earned','nextUnlockAt'].includes(key))||
     (reply.nextUnlockAt!=null&&(!units(reply.nextUnlockAt)||reply.nextUnlockAt>8.64e15)))
    throw Error('Unexpected relay response.');
  if(reply.job!==null) {
    // JSON.stringify would silently normalize a negative zero epoch.
    if(!units(reply.job.epoch))throw Error('Invalid relay epoch.');
    const job=parseRequest(JSON.stringify(reply.job));
    if(job.format!=='OTH-WORK-1'||job.from!==pair.from||job.network!==pair.network)
      throw Error('Job does not match this wallet and network.');
  }
  return reply;
}

function validateTargets(item:Work) {
  if (item?.networkBits !== undefined &&
      (!Number.isInteger(item.networkBits) || item.networkBits < 19 || item.networkBits > 22))
    throw Error('The optional network target must be between 19 and 22 bits.');
  if (item?.format==='OTH-POOL-2') {
    if (!Number.isInteger(item.shareBits) || item.shareBits! < 14 || item.shareBits! > 16)
      throw Error('Invalid variable pool target.');
  } else if (item?.shareBits!==undefined) throw Error('Unexpected pool target.');
}

export function parseRequest(text:string):Work {
  const invalid = () => { throw Error('Use OTH-WORK-1, OTH-POOL-1 or OTH-POOL-2.'); };
  if (typeof text !== 'string' || text.length > 2048) invalid();
  let item;
  try { item = JSON.parse(text); } catch { invalid(); }
  validateTargets(item);
  const pooled=item?.format==='OTH-POOL-1'||item?.format==='OTH-POOL-2';
  const fields=['epoch','format','from','network','nonce'];
  if(pooled)fields.push('count','payout','round','start','worker');
  if(item?.format==='OTH-POOL-2')fields.push('shareBits');
  if(item?.networkBits!==undefined)fields.push('networkBits');
  if (!item || Object.keys(item).length!==fields.length || fields.some(name=>!Object.hasOwn(item,name)) ||
      (!pooled && item.format !== 'OTH-WORK-1') || typeof item.network !== 'string' || !/^[a-f0-9]{64}$/.test(item.network) ||
      !Number.isSafeInteger(item.nonce) || item.nonce < 1 ||
      !Number.isSafeInteger(item.epoch) || item.epoch < 0 || Object.is(item.epoch,-0)) invalid();
  if (!validAddress(item.from)) throw Error('The recipient address or checksum is invalid. Preserve letter case.');
  if (pooled && (!validAddress(item.payout) || item.payout===item.from || typeof item.worker!=='string' ||
      !/^[A-Za-z0-9_-]{1,32}$/.test(item.worker) || item.count!==RANGE ||
      !Number.isInteger(item.start) || item.start<0 || Object.is(item.start,-0) || item.start%RANGE ||
      item.start>2**32-RANGE || item.round!==Array.from(challenge(item),x=>x.toString(16).padStart(2,'0')).join(''))) invalid();
  return item;
}

export function challenge(item:Work) {
  const message = ['OTH/MINE/1',item.network,item.from,item.nonce,item.epoch].join('\n');
  return sha256(new TextEncoder().encode(message));
}

export function classify(item:Work):(nonce:number)=>number {
  validateTargets(item);
  const target=item.networkBits??18, share=item.shareBits??SHARE_BITS;
  const input = new Uint8Array(36);
  input.set(challenge(item));
  const suffix = new DataView(input.buffer);
  return n => {
    if (!Number.isInteger(n) || n < 0 || n > 0xffffffff || Object.is(n,-0)) return 0;
    suffix.setUint32(32,n,false);
    const hash = sha256(input);
    if (hash[0] || hash[1] >= 2**(16-share)) return 0;
    return !hash[1] && hash[2] < 2**(24-target) ? target : share;
  };
}
export function checker(item:Work):(nonce:number)=>boolean {
  const level=classify(item);
  const target=item.networkBits??18;
  return n=>level(n)===target;
}
