import {MINING_REWARD} from '../ledger/emission.mjs';
import {validAddress} from '../ledger/signatures.mjs';
const check=(ok:unknown,message:string)=>{if(!ok)throw Error(message)};
const counter=(n:number)=>Number.isSafeInteger(n)&&n>=0&&!Object.is(n,-0);
// Proportional, zero fee. BigInt prevents losing a micro-unit in large products.
// Largest remainders first, then stable ASCII order for equal residuals.
export function split(amount:number,counts:ReadonlyArray<{to:string,count:number}>){
  check(counter(amount)&&amount>0&&amount<=MINING_REWARD,'Invalid actual reward');
  const seen=new Set();
  let total=0n;
  for(const {to,count} of counts){
    check(validAddress(to)&&!seen.has(to)&&counter(count)&&count>0,'Invalid share totals');
    seen.add(to);
    total+=BigInt(count);
  }
  check(total>0n&&seen.size<=1024,'Invalid worker count');
  const rows=counts.map(({to,count})=>{
    const weighted=BigInt(count)*BigInt(amount);
    return {to,amount:Number(weighted/total),fraction:weighted%total};
  });
  rows.sort((a,b)=>a.fraction===b.fraction?(a.to<b.to?-1:1):a.fraction>b.fraction?-1:1);
  const rest=amount-rows.reduce((n,row)=>n+row.amount,0);
  for(let i=0;i<rest;i++)rows[i].amount++;
  return rows.filter(r=>r.amount).map(({to,amount})=>({to,amount}));
}
