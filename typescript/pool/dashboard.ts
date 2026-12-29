type Round = {id:string;number:number;epoch:number;phase:keyof typeof info;shares:number;units:number;
  networkBits:number;amount:number|null;assigned:number;returned:number;claimId:string|null;paymentId:string|null};
type Dashboard = {network:string;rounds:Round[];next:number|null;explorer:{height:number;origin:string}|null;
  stats:{enrolled:number;rounds:number;paidRounds:number;pending:number;paid:number}};
import {icon} from '../web/icons.js';

const el=(id: string)=>document.getElementById(id)!;
const button=(id: string)=>{
  const node=el(id);
  if(!(node instanceof HTMLButtonElement))throw Error('Missing dashboard button');
  return node;
};
const set=(id:string,text:string)=>{el(id).textContent=text};
const fmt=(n: number)=>n.toLocaleString('en-US');
const money=(n: number)=>fmt(Math.floor(n/1e6))+'.'+String(n%1e6).padStart(6,'0');
const mark=(node:Element,glyph:string)=>node.insertAdjacentHTML('beforeend',icon(glyph,16));
for(const i of document.querySelectorAll('[data-icon]'))mark(i,i.getAttribute('data-icon')!);
const info={
  open:'Accepting work. The coordinator counts checked shares, including shares from a solution ticket.',
  won:'A solution has closed this round. A pool operator must still submit the claim while the work is eligible.',
  claiming:'The claim was prepared. The operator must reconcile it with the ledger before a reward appears here.',
  claimed:'The reward reached the pool. The operator must review and approve the proportional payments.',
  paying:'The batch has been prepared. Its final receipt is pending confirmation by the coordinator.',
  paid:'The operator recorded both transactions. Check the claim and the amount delivered to your address in Explorer.',
  expired:'The work expired before a successful claim. This round earns no reward.'
};
const pageStack=[0];
let data: Dashboard,selected: string|null|undefined,loading=false,previous='',timer: ReturnType<typeof setTimeout>;
const create=<K extends keyof HTMLElementTagNameMap>(tag:K,cls?:string|null,text?:string)=>{
  const node=document.createElement(tag);
  if(cls)node.className=cls;
  if(text!==undefined)node.textContent=text;
  return node;
};
function empty(id:string,title:string,text:string,glyph:string){
  const box=create('div','space');
  box.insertAdjacentHTML('beforeend',icon(glyph,28));
  box.append(create('b',null,title),create('p',null,text));
  el(id).replaceChildren(box);
}
function receipt(label:string,id:string|null){
  const item=create('div','receipt');
  item.append(create('span',null,label));
  if(!id){item.append(create('small',null,'No final receipt'));return item}
  const link=create(data.explorer?'a':'span','receiptId',id.slice(0,8)+'…'+id.slice(-6)) as HTMLAnchorElement;
  link.title=id;
  if(data.explorer){
    link.href=data.explorer.origin+'/explorer/tx/'+id;
    link.target='_blank';
    link.rel='noreferrer noopener';
    link.setAttribute('aria-label','Open '+label+' receipt in Explorer');
    mark(link,'arrow-up-right');
  }
  const button=create('button','copy');
  mark(button,'copy');
  button.setAttribute('aria-label','Copy '+label+' ID');
  button.title='Copy transaction ID';
  button.onclick=async()=>{
    try{
      await navigator.clipboard.writeText(id);
      button.replaceChildren();
      mark(button,'check');
      setTimeout(()=>{button.replaceChildren();mark(button,'copy')},1600);
    }catch{
      item.replaceChildren(create('span',null,label),create('code',null,id));
    }
  };
  item.append(link,button);
  return item;
}
function showRecord(row?: Round){
  selected=row?.id;
  el('waiting').hidden=!!row;
  el('phase').hidden=el('record').hidden=!row;
  if(!row)return empty('waiting','How rewards arrive','After a winning proof, the operator claims OTH and approves a separate payment batch. Both receipt IDs will appear here.','shield-check');
  for(const button of el('rounds').children)button.setAttribute('aria-pressed',String(button.getAttribute('data-id')===row.id));
  set('phase',row.phase);
  el('phase').className='phase '+row.phase;
  el('selection').replaceChildren(create('b',null,'Round #'+fmt(row.number)),create('span',null,'Epoch '+fmt(row.epoch)));
  set('explain',info[row.phase]);
  set('networkBits',row.networkBits+' bits');
  set('shares',fmt(row.shares));
  set('units',fmt(row.units));
  set('tickets',fmt(row.returned)+' / '+fmt(row.assigned));
  set('amount',row.amount===null?'—':money(row.amount)+' OTH');
  set('roundId',row.id);
  el('receipts').replaceChildren(receipt('Claim',row.claimId),receipt('Payout',row.paymentId));
}
function list(){
  const rows=data.rounds;
  if(!rows.length){
    empty('rounds','Waiting for work','The first ticket issued to an enrolled worker opens a round. Select a round here to inspect its verified shares and settlement.','layers-3');
  }else{
    const focus=document.activeElement?.getAttribute('data-id');
    const max=Math.max(...rows.map(r=>r.shares),1);
    el('rounds').replaceChildren(...rows.map(r=>{
      const b=create('button','round');
      b.dataset.id=r.id;
      const summary=create('span','summary');
      summary.append(create('b',null,'#'+fmt(r.number)),create('span',null,'Epoch '+fmt(r.epoch)),create('span','phase '+r.phase,r.phase));
      const bar=create('progress');
      bar.max=max;
      bar.value=r.shares;
      bar.setAttribute('aria-label','Shares relative to the busiest round on this page');
      const stats=create('span','volume');
      stats.append(bar,create('small',null,fmt(r.shares)+' '+(r.shares===1?'share':'shares')));
      b.append(summary,stats);
      b.onclick=()=>showRecord(r);
      return b;
    }));
    if(focus)Array.from(el('rounds').querySelectorAll('button')).find(b=>b.dataset.id===focus)?.focus({preventScroll:true});
  }
  set('page',rows.length?'Page '+fmt(pageStack.length):'');
  showRecord(rows.find(row=>row.id===selected)??rows[0]);
}
function render(){
  const {stats,network,explorer}=data;
  set('workers',fmt(stats.enrolled));
  set('total',fmt(stats.rounds));
  set('roundsPaid',fmt(stats.paidRounds)+' paid');
  set('pending',money(stats.pending));
  set('paid',money(stats.paid));
  set('network',network);
  set('source',explorer?'Explorer · Block #'+fmt(explorer.height):'Explorer unavailable · Check the network and node');
  set('sync','Updated '+new Date().toLocaleTimeString('en-GB')+' · Every 5 sec');
  const fingerprint=JSON.stringify([data.rounds,explorer?.origin]);
  if(fingerprint!==previous)list();
  previous=fingerprint;
}
async function refresh(direction=0){
  if(loading)return;
  clearTimeout(timer);
  loading=true;
  for(const id of ['refresh','older','newer'])button(id).disabled=true;
  const cursor=direction<0?pageStack.at(-2):direction>0?data.next:pageStack.at(-1);
  try{
    const response=await fetch('/api/rounds'+(cursor?'?before='+cursor:''),{
      signal:AbortSignal.timeout(4500),cache:'no-store',redirect:'error',credentials:'omit'
    });
    if(!response.ok)throw Error();
    const next=await response.json();
    if(data&&next.network!==data.network)throw Error();
    data=next;
    if(direction>0)pageStack.push(cursor!);
    if(direction<0)pageStack.pop();
    if(direction)selected=null;
    render();
    set('status','Feed live');
    el('status').className='online';
    el('warning').hidden=true;
  }catch{
    set('status','Offline');
    el('status').className='';
    set('warning',data?'Last saved view. Pool updates are paused. Check the dashboard service.':'Pool snapshot unavailable. Check the dashboard service.');
    el('warning').hidden=false;
    if(data){data.explorer=null;previous='';set('source','Explorer links paused');list()}
  }finally{
    loading=false;
    button('refresh').disabled=false;
    button('newer').disabled=pageStack.length===1;
    button('older').disabled=!data?.next;
    if(!document.hidden)timer=setTimeout(()=>refresh(),5000);
  }
}
el('newer').onclick=()=>refresh(-1);
el('older').onclick=()=>refresh(1);
el('refresh').onclick=()=>refresh();
document.addEventListener('visibilitychange',()=>{
  clearTimeout(timer);
  if(!document.hidden)refresh();
});
refresh();
