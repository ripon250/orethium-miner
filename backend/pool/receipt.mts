import type { Transaction } from '../records.mjs';
export interface WorkRecord {start:number;bits:number;to:string;shares:number[]}
interface Statement {
  format:string;round:string;networkBits?:number;amount:number;records:WorkRecord[];
  claim:Transaction & {action:{network:string;epoch:number;solution:number}};
  payment:Transaction;
}
interface Expected {network:string;from:string;round:string}
interface SignedReceipt {body:Statement;signature:string}
// Offline paid-round verifier. Workers need only the receipt, original public
// enrollment values and the round ID. This verifier never opens the pool DB.
import {readFileSync,statSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {keyVersion,authenticatedSigner,validAddress} from '../ledger/signatures.mjs';
import {envelopeSigner,HybridVerifier,FAST} from '../ledger/envelope.mjs';
import {canonical,check} from '../network/protocol.mjs';
import {miningChallenge} from '../ledger/mining.mjs';
import {checkShares,weight} from './work10.mjs';
import {split} from './split.mjs';
import {certifiedBlock} from '../sdk/light10.mjs';

const maxBytes=8*1024*1024;
const message=(body:object)=>Buffer.from('ORETHIUM/POOL/PAID-ROUND/1\0'+canonical(body));
function validate(body:Statement,expected:{network:string,from:string,round:string}){
  check(body&&Object.keys(body).sort().join()===(Object.hasOwn(body,'networkBits')?'amount,claim,format,networkBits,payment,records,round':'amount,claim,format,payment,records,round')&&
    (!Object.hasOwn(body,'networkBits')||(Number.isInteger(body.networkBits)&&body.networkBits!>18&&body.networkBits!<=22))&&
    body.format==='OTH-SHARES-1','Invalid statement');
  const {claim,payment,amount,records,round}=body;
  const {network,from}=expected;
  check(round===expected.round&&validAddress(from),'Unexpected pool or round');
  for(const tx of [claim,payment]){
    check(tx?.from===from&&tx?.action?.network===network&&keyVersion(tx.publicKey)===FAST&&
      authenticatedSigner(tx)===from,'Invalid pool signer');
  }
  const {epoch,solution}=claim.action;
  check(claim.publicKey===payment.publicKey&&payment.nonce===claim.nonce+1&&
    isDeepStrictEqual(claim.action,{type:'mine',epoch,solution,network})&&
    round===miningChallenge(network,from,claim.nonce,epoch),'Wrong claim');
  check(Array.isArray(records)&&records.length>=1&&records.length<=65536,'Invalid work records');
  const byAddress=new Map<string,number>();
  let previous=-1,winner=null,units=0,shares=0;
  for(const r of records){
    check(r&&Object.keys(r).sort().join()==='bits,shares,start,to'&&r.start>previous&&validAddress(r.to)&&
      r.to!==from&&r.shares?.length,'Invalid assignment');
    const proof=checkShares(round,r.start,r.bits,r.shares,body.networkBits);
    if(proof!==null){
      check(winner===null,'Multiple winning tickets');
      winner=proof;
    }
    const credit=weight(r.bits)*r.shares.length;
    byAddress.set(r.to,(byAddress.get(r.to)??0)+credit);
    shares+=r.shares.length;
    units+=credit;
    previous=r.start;
  }
  check(winner!==null&&winner===solution,'Winning share mismatch');
  const payments=split(amount,Array.from(byAddress,([to,count])=>({to,count})));
  check(isDeepStrictEqual(payment.action,{type:'multiTransfer',payments,memo:'OTH pool '+round,network}),
    'Wrong payment plan');
  return {network,from,round,amount,shares,units,payments,claimId:claim.id,paymentId:payment.id};
}
export function signReceipt(body:Statement,wallet:{address:string;publicKey:string;privateKey:string}){
  const expected={network:body.claim.action.network,from:wallet.address,round:body.round};
  validate(body,expected);
  check(body.claim.publicKey===wallet.publicKey,'Different pool key');
  const signature=envelopeSigner(FAST,wallet.publicKey,wallet.privateKey).sign(message(body));
  const receipt={body,signature};
  check(Buffer.byteLength(JSON.stringify(receipt))<=maxBytes,'Statement too large');
  return receipt;
}

export function verifyReceipt(receipt:SignedReceipt,expected:Expected){
  check(receipt&&Object.keys(receipt).sort().join()==='body,signature'&&
    Buffer.byteLength(JSON.stringify(receipt))<=maxBytes,'Invalid receipt');
  const {body,signature}=receipt;
  const summary=validate(body,expected);
  check(typeof signature==='string'&&signature.length<=65536,'Invalid receipt signature');
  const bytes=Buffer.from(signature,'base64');
  const key=new HybridVerifier(Buffer.from(body.claim.publicKey,'base64'));
  check(bytes.toString('base64')===signature&&key.verify(message(body),bytes),'Invalid receipt signature');
  return {...summary,certifiedInclusion:false};
}
export async function confirmReceipt(receipt:SignedReceipt,expected:Expected,{pin,claimHeight,paymentHeight,origins}:{pin:string;claimHeight:number;paymentHeight:number;origins:string[]}){
  const summary=verifyReceipt(receipt,expected);
  check(claimHeight>0&&claimHeight<paymentHeight,'Invalid settlement heights');
  for(const [height,id] of [[claimHeight,summary.claimId],[paymentHeight,summary.paymentId]] as const){
    const {block,network}=await certifiedBlock({origins,pin,height});
    check(network===summary.network&&block.txs.some((tx:{id:string})=>tx.id===id),'Missing certified payment or claim');
  }
  return {...summary,certifiedInclusion:true};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{
    const [path,network,from,round,pin,a,b,...origins]=process.argv.slice(2);
    check(path&&network&&from&&round&&(!pin||a&&b&&origins.length),'Use <receipt> <network> <pool> <round> [<pin> <claim-height> <pay-height> <RPC-origin> ...]');
    check(statSync(path).size<=maxBytes,'Statement too large');
    const receipt=JSON.parse(readFileSync(path,'utf8')),expected={network,from,round};
    const result=pin?await confirmReceipt(receipt,expected,{pin,claimHeight:Number(a),paymentHeight:Number(b),origins}):
      verifyReceipt(receipt,expected);
    console.log(JSON.stringify(result,null,2));
  }catch(error){console.error(error instanceof Error?error.message:String(error));process.exitCode=1}
}
