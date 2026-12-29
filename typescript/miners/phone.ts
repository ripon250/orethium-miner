/// <reference path="../wallets/platform.d.ts" />
import type { Pair, Work } from './proof.js';
type Session = {sending?:boolean;cancel?:()=>void;refresh?:number};
import qrModule from 'jsqr';
import {classify, parseRequest, parsePair, parseRelay} from './proof.js';

const get = (id: string) => document.getElementById(id)!;
// jsqr exports the function directly in CommonJS and as a default in ESM.
const jsQR = typeof qrModule === 'function' ? qrModule : qrModule.default;
function miningControls() {
  const request = get('request'), file = get('file'), budget = get('budget');
  const startButton = get('start'), stopButton = get('stop'), clearButton = get('clear');
  const checkButton = get('check'), gentleOption = get('gentle');
  if (!(request instanceof HTMLTextAreaElement) || !(file instanceof HTMLInputElement) ||
      !(budget instanceof HTMLProgressElement) || !(gentleOption instanceof HTMLInputElement) ||
      !(startButton instanceof HTMLButtonElement) || !(stopButton instanceof HTMLButtonElement) ||
      !(checkButton instanceof HTMLButtonElement) || !(clearButton instanceof HTMLButtonElement)) {
    throw Error('Incomplete mining controls.');
  }
  return {request, file, budget, startButton, stopButton, checkButton, clearButton, gentleOption};
}
const {request, file, budget, startButton, stopButton, checkButton, clearButton, gentleOption} = miningControls();
const limit = 55_000, cap = 2_097_152;
let item: Work|undefined, test: ReturnType<typeof classify>|undefined, timer: ReturnType<typeof setTimeout>, running = false, next = 0, attempts = 0, started = 0, workKey = '';
let shares: number[] = [], pooled = false, thermal = '', gentle = false, importing = false;
let pair: Pair|undefined, session: Session|undefined, submitted = '', requestId = 0;
const status = (text: string) => { get('state').textContent = text; };
const message = (text: string) => { get('message').textContent = text; };
const elapsed = () => Math.max(0,performance.now()-started);
function update() {
  const ms = pair ? elapsed() : Math.min(limit,elapsed());
  get('attempts').textContent = attempts.toLocaleString('en-US');
  get('time').textContent = (ms/1000).toFixed(1) + (pair?' s':' / 55 s');
  get('rate').textContent = ms ? (attempts/ms).toFixed(2) : '0.00';
  get('shares').textContent = pooled ? String(shares.length) : '—';
  if(pair && running) budget.removeAttribute('value');
  else budget.value = pair ? 0 : Math.max(ms/limit,item && item.format!=='OTH-WORK-1' ? (next-item.start)/item.count : attempts/cap);
}
function controls() {
  get('work-step').textContent=item||pair?'03':'02';
  for (const id of ['pair','continuous','totals']) get(id).hidden=!pair;
  get('offline-note').hidden=get('bounded').hidden=!!pair;
  get('mode').textContent=pair?(running?'Paired run':'Pair loaded'):'Offline';
  budget.setAttribute('aria-label',pair?'Continuous mining':'Session budget used');
  const done = !!get('proof').textContent;
  startButton.disabled = running || importing || (!item && !pair) || done || !!thermal;
  gentleOption.disabled = running;
  stopButton.disabled = !running;
  startButton.textContent = running ? 'Working…' : pair ? 'Start continuous mining' : done ? 'Complete' : next>(item?.start||0) ? 'Resume on this device' : 'Start on this device';
  checkButton.disabled = request.disabled = file.disabled = running || importing;
  clearButton.disabled = running || importing;
  document.body.classList.toggle('active',running);
}
function stop(reason = 'Stopped') {
  if (!running) return;
  running = false;
  const previous=session;
  session=undefined;
  if(previous?.sending) submitted='';
  window.othRelayResult=undefined;
  previous?.cancel?.();
  clearTimeout(timer);
  update();
  status(reason);
  controls();
}
function invalidate() {
  stop();
  if(pair) { workKey=''; next=0; }
  submitted='';
  pair=undefined;
  get('issue').hidden=true;
  get('claims').textContent='0';
  get('earned').textContent='0 OTH';
  item = test = undefined;
  get('review').hidden = get('result').hidden = true;
  get('proof').textContent = '';
  get('recipient').textContent = get('network').textContent = '';
  budget.value = 0;
  get('attempts').textContent = '0';
  get('rate').textContent = '0.00';
  get('shares').textContent = '—';
  get('time').textContent = '0 / 55 s';
  status('Awaiting request');
  message('');
  controls();
}
function review(text:string) {
  invalidate();
  try {
    let format;
    if(typeof text==='string' && text.length<=2048) {
      try { format=JSON.parse(text)?.format; } catch { /* Normal import reports malformed input. */ }
    }
    if(format==='OTH-PAIR-1') {
      request.value='';
      pair=parsePair(text);
      pooled=false;
      next=0;
      workKey='';
      get('pool').hidden=true;
      get('target').textContent='Wallet receiving all rewards';
      get('recipient').textContent=pair.from;
      get('network').textContent=pair.network;
      get('endpoint').textContent='127.0.0.1:'+pair!.port;
      get('epoch').textContent=get('nonce').textContent=get('bits').textContent='—';
      get('time').textContent='0 s';
      get('review').hidden=false;
      status('Check pairing');
      controls();
      return;
    }
    const data = parseRequest(text);
    const key = JSON.stringify(data);
    pooled=data.format!=='OTH-WORK-1';
    if (key !== workKey || pooled) {next=data.start||0;shares=[];}
    workKey = key;
    item = data;
    test = classify(item);
    get('pool').hidden=!pooled;
    get('target').textContent=pooled?'Pool claim wallet':'Recipient';
    get('payout').textContent=item.format==='OTH-WORK-1'?'':item.payout;
    const bits=item.shareBits??13;
    get('bits').textContent=String(item.networkBits??18);
    get('shares').textContent=pooled?'0':'—';
    get('worker').textContent=item.format!=='OTH-WORK-1'?item.worker+' · '+item.count.toLocaleString('en-US')+' attempts · '+bits+'-bit shares · '+2**(bits-13)+'× weight':'';
    get('proof').classList.toggle('packet',pooled);
    get('return').textContent=pooled?'Return this complete JSON to the desktop worker. Only the pool operator can claim the reward and approve payments.':'Enter these digits on the desktop. Check the current payout before signing. A new nonce or epoch needs a new job.';
    get('output-title').textContent=pooled?'Worker response':'Decimal proof';
    request.value = JSON.stringify(item);
    get('recipient').textContent = item.from;
    get('network').textContent = item.network;
    get('epoch').textContent = String(item.epoch);
    get('nonce').textContent = String(item.nonce);
    get('review').hidden = false;
    status('Ready for review');
    controls();
  } catch (e) { message((e instanceof Error ? e.message : String(e))); }
}

const relayFailure='Local relay unavailable. Check the pairing, wallet and loopback connection.';
const jobKey=(job: Work)=>[job.nonce,job.epoch,job.networkBits??18].join('/');
function nativeCall(run: Session,body:string) {
  // The native bridges accept only proof requests at one literal loopback path.
  const id=++requestId;
  const ios=window.webkit?.messageHandlers?.proofRelay;
  if(ios) {
    run.cancel=()=>{void ios.postMessage({cancel:id}).catch(()=>{});};
    return ios.postMessage({id,port:pair!.port,body});
  }
  return new Promise<{code:number;text:string}>((resolve,reject)=>{
    window.othRelayResult=(key,code,text)=>{
      if(key===id) resolve({code,text});
    };
    run.cancel=()=>{
      window.OthRelay!.cancel(id);
      reject(Error(relayFailure));
    };
    window.OthRelay!.post(id,pair!.port,body);
  });
}
async function browserCall(run: Session,body:string) {
  const abort=new AbortController();
  run.cancel=()=>abort.abort();
  const response=await fetch('http://127.0.0.1:'+pair!.port+'/api/mining/worker',{
    method:'POST',headers:{'Content-Type':'application/json'},body,credentials:'omit',
    cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',signal:abort.signal
  });
  const reader=response.body?.getReader();
  if(!reader) throw Error(relayFailure);
  const data=new Uint8Array(4096);
  let size=0;
  while(true) {
    const {value,done}=await reader.read();
    if(done) break;
    if(value.byteLength>data.length-size) { abort.abort(); throw Error(relayFailure); }
    data.set(value,size);
    size+=value.byteLength;
  }
  return {code:response.status,text:new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(0,size))};
}
async function poll(run:Session,proof?:object) {
  if(run!==session) return;
  if(document.hidden) return stop('Paused while hidden');
  const body=JSON.stringify({token:pair!.token,...proof});
  run.sending=!!proof;
  const timeout=setTimeout(()=>run.cancel?.(),9000);
  try {
    let result;
    try {
      result=await (window.OthRelay||window.webkit?.messageHandlers?.proofRelay ? nativeCall(run,body) : browserCall(run,body));
    } catch { throw Error(relayFailure); }
    if(run!==session) return;
    if(document.hidden) return stop('Paused while hidden');
    if(proof && result.code===409) {
      status('Refreshing stale job');
      submitted='';
      item=test=undefined;
      timer=setTimeout(()=>poll(run),1200);
      return;
    }
    if(!result.code) throw Error(relayFailure);
    const {job,claims,earned,nextUnlockAt}=parseRelay(result.text,pair!);
    if(result.code!==200) throw Error('Local relay declined the request ('+result.code+').');
    get('claims').textContent=claims.toLocaleString('en-US');
    get('earned').textContent=(earned/1e6).toLocaleString('en-US',{maximumFractionDigits:6})+' OTH';
    update();
    const key=job && jobKey(job);
    if(!job || key===submitted) {
      const release=Number.isSafeInteger(nextUnlockAt)&&nextUnlockAt>0&&nextUnlockAt<8.64e15 ?
        'Next release · '+new Date(nextUnlockAt).toLocaleTimeString() : 'Waiting for next release or claim';
      status(proof || key===submitted ? 'Waiting for wallet' : release);
      timer=setTimeout(()=>poll(run),1500);
      return;
    }
    if(!item || item.nonce!==job.nonce || item.epoch!==job.epoch || item.networkBits!==job.networkBits) {
      item=job;
      test=classify(job);
      next=0;
      get('epoch').textContent=job.epoch;
      get('nonce').textContent=job.nonce;
      get('bits').textContent=job.networkBits??18;
    }
    status('Mining continuously');
    run.refresh=performance.now()+1500;
    timer=setTimeout(search,0);
  } catch(error) {
    if(run!==session) return;
    get('issue').textContent=(error instanceof Error ? error.message : String(error));
    get('issue').hidden=false;
    stop('Relay stopped');
  } finally {
    clearTimeout(timeout);
    if(run===session) {
      run.cancel=undefined;
      run.sending=false;
      window.othRelayResult=undefined;
    }
  }
}
function search() {
  if (!running) return;
  if (document.hidden) return stop('Paused while hidden');
  if (pair && session && performance.now()>=(session.refresh??0)) return void poll(session);
  if (!pair && (elapsed() >= limit || attempts >= cap)) return stop('Limit reached');
  if(!test || !item || (pair && !session))return stop('Work unavailable');
  // One short foreground burst followed by a longer idle interval.
  const end = Math.min(pair ? Infinity : started + limit,performance.now()+(gentle?3:6));
  const burstLimit = pair ? Infinity : cap;
  while (attempts < burstLimit && performance.now() < end) {
    const candidate = next;
    next = pooled ? next+1 : (next+1) >>> 0;
    attempts++;
    const level=test(candidate);
    if(pooled && level) shares.push(candidate);
    const solved=level===(item.networkBits??18);
    if(pair && solved) {
      submitted=jobKey(item);
      status('Returning proof');
      update();
      return void poll(session!,{nonce:item.nonce,epoch:item.epoch,solution:candidate});
    }
    if (solved || (item.format!=='OTH-WORK-1' && next===item.start+item.count)) {
      get('proof').textContent = item.format!=='OTH-WORK-1' ? JSON.stringify({round:item.round,start:item.start,shares}) : String(candidate);
      get('result').hidden = false;
      stop(pooled?shares.length+' shares · '+(solved?'Solution':'Range done'):'Proof ready');
      get('proof').focus({preventScroll:true});
      get('result').scrollIntoView({block:'nearest'});
      return;
    }
  }
  update();
  timer = setTimeout(search,gentle?42:20);
}
startButton.addEventListener('click',event => {
  if (!event.isTrusted || (!item && !pair) || thermal || running || importing || document.hidden || get('proof').textContent) return;
  gentle=gentleOption.checked;
  started = performance.now();
  attempts = 0;
  running = true;
  status('Mining locally');
  controls();
  update();
  if(pair) {
    get('issue').hidden=true;
    status('Connecting to wallet');
    session={sending:false};
    return void poll(session);
  }
  timer = setTimeout(search,30);
});
stopButton.addEventListener('click',() => stop());
clearButton.addEventListener('click',() => {
  request.value = workKey = '';
  next = 0;
  invalidate();
  request.focus();
});
checkButton.addEventListener('click',() => review(request.value));
request.addEventListener('input',invalidate);
document.addEventListener('visibilitychange',() => { if (document.hidden) stop('Paused while hidden'); });
window.addEventListener('pagehide',() => stop('Paused while hidden'));
window.stopOthWork = () => stop('Paused while hidden');
// The native shell reports coarse thermal state only. Never auto-restart.
window.othThermal = state => {
  if (!['nominal','warm','hot'].includes(state)) return;
  thermal=state==='hot'?'Device too warm':'';
  if(thermal) stop('Thermal pause');
  get('thermal').textContent=state==='hot'?'Cooling':state==='warm'?'Warm':'Normal';
  get('thermal-note').hidden=!thermal;
  controls();
};

async function readImage(blob:Blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    if (!img.naturalWidth || !img.naturalHeight || img.naturalWidth * img.naturalHeight > 24_000_000)
      throw Error('Crop the image around the work QR code.');
    const scale = Math.min(1, 1800 / Math.max(img.naturalWidth,img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth*scale);
    canvas.height = Math.round(img.naturalHeight*scale);
    const ctx = canvas.getContext('2d',{willReadFrequently:true});
    if(!ctx)throw Error('Image reader unavailable.');
    ctx.drawImage(img,0,0,canvas.width,canvas.height);
    const frame = ctx.getImageData(0,0,canvas.width,canvas.height);
    const decoded = jsQR(frame.data,canvas.width,canvas.height);
    if (!decoded) throw Error('No QR found. Crop around the code or paste the work JSON.');
    return decoded.data;
  } finally { URL.revokeObjectURL(url); }
}
file.addEventListener('change',async () => {
  const input = file.files![0];
  if (!input || running || importing) return;
  importing = true;
  invalidate();
  request.value = '';
  status('Reading file');
  try {
    const image = /^(image\/(png|jpeg|webp))$/.test(input.type) || /\.(png|jpe?g|webp)$/i.test(input.name);
    if (input.size > (image ? 8*1024*1024 : 4096)) throw Error('Use a QR image under 8 MB or a small work JSON file.');
    const text = image ? await readImage(input) : await input.text();
    review(text);
  } catch (e) {
    status('Awaiting request');
    message((e instanceof Error ? e.message : String(e)));
  } finally {
    file.value = '';
    importing = false;
    controls();
  }
});
invalidate();
