import {fixtureValue} from '../tools/fixture.mjs';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {chromium} from 'playwright-core';
import QRCode from 'qrcode';
import {miningChallenge,validProof} from '../ledger/mining.mjs';
import {ECONOMY_DOMAIN,HALVING_SLOTS,MINING_REWARD,emissionSchedule,slotBoundary} from '../ledger/emission.mjs';

const data = {format:'OTH-WORK-1',network:'1'.repeat(64),from:'OTHWwI4cOsWgJp7KsWr5PxUyIfYo4JyX64sUnYhFuErC7fKy7WuAuNqHsRbLg',epoch:0,nonce:1};
const request = JSON.stringify(data);
const url = new URL('phone.html',import.meta.url);
const eras=emissionSchedule(Date.UTC(2028,1,29));
assert.equal(ECONOMY_DOMAIN,'OTH/EMISSION/3');
assert.equal(eras.length,25);
assert.equal(HALVING_SLOTS,105192);
assert.equal(eras.at(-1).lastSlot,2629800);
assert.equal(eras[0].endsAt,Date.UTC(2030,1,28));
assert.equal(eras[1].endsAt,Date.UTC(2032,1,29));
assert.equal(eras.at(-1).endsAt,Date.UTC(2078,1,28));
assert.deepEqual([MINING_REWARD,eras[1].reward,eras[2].reward,eras.at(-1).reward],[3802570652,1901285326,950642663,227]);
const firstSlotMs=slotBoundary(eras[0],1)-eras[0].startsAt;
const browser = await chromium.launch({channel:'chrome',headless:true});
async function pairedRun() {
  const client=await browser.newPage({viewport:{width:360,height:740},isMobile:true,hasTouch:true});
  const token='b'.repeat(64),posts=[],errors=[];
  let claims=0,mode='waiting';
  const server=createServer(async(req,res)=>{
    res.setHeader('Access-Control-Allow-Origin','null');
    res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers','Content-Type');
    res.setHeader('Access-Control-Allow-Private-Network','true');
    res.setHeader('Content-Type','application/json');
    if(req.method==='OPTIONS') return res.writeHead(204).end();
    if(req.url!=='/api/mining/worker'||req.method!=='POST'||req.headers.cookie||req.headers.referer)
      errors.push('Incorrect relay transport');
    let raw='';
    for await (const chunk of req) raw+=chunk;
    const body=JSON.parse(raw);
    posts.push(body);
    if(body.token!==token) errors.push('Incorrect work token');
    if(mode==='expired') return res.writeHead(403).end(JSON.stringify({error:'Pair expired'}));
    if(mode==='hanging') return;
    if(body.solution!==undefined) {
      if(mode==='stale') {
        mode='refreshed';
        return res.writeHead(409).end(JSON.stringify({error:'New work available'}));
      }
      if(body.nonce!==claims+1||!validProof(miningChallenge(data.network,data.from,body.nonce,body.epoch),body.solution))
        errors.push('Invalid or duplicate proof');
      claims++;
      mode='pending';
    }
    const job=mode==='pending'? {...data,nonce:claims} : mode==='mismatch'? {...data,network:'a'.repeat(64)} :
      mode==='stale'?data:mode==='refreshed'?{...data,networkBits:22}:
      mode==='work'?{...data,nonce:claims+1}:null;
    res.end(JSON.stringify({job,claims,earned:claims*MINING_REWARD,nextUnlockAt:mode==='waiting'?Date.now()+firstSlotMs:null}));
  });
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',()=>{server.off('error',reject); resolve();});
  });
  try {
    const address=server.address();
    assert(address && typeof address==='object');
    const port=address.port,original=JSON.stringify({format:'OTH-PAIR-1',network:data.network,from:data.from,port,token});
    client.on('pageerror',e=>errors.push(e.message));
    client.on('request',r=>{if(/^https?:/.test(r.url())&&r.url()!=='http://127.0.0.1:'+port+'/api/mining/worker') errors.push('Unexpected URL');});
    await client.goto(url.href);
    await client.fill('#request',original);
    await client.click('#check');
    assert.equal(await client.inputValue('#request'),'');
    assert.equal(await client.textContent('#recipient'),data.from);
    assert.equal(await client.textContent('#endpoint'),'127.0.0.1:'+port);
    await client.evaluate(()=>document.getElementById('start').click());
    assert.equal(posts.length,0);
    await client.click('#start');
    await client.waitForFunction(()=>document.getElementById('state').textContent.includes('Next release'));
    mode='work';
    await client.waitForFunction(()=>document.getElementById('claims').textContent==='1');
    await client.waitForTimeout(1800);
    assert.equal(claims,1);
    mode='work';
    await client.waitForFunction(()=>document.getElementById('claims').textContent==='2',null,{timeout:45000});
    assert.equal(await client.textContent('#earned'),'7,605.141304 OTH');
    assert.equal(await client.textContent('#nonce'),'2');
    await client.click('#stop');
    const count=posts.length;
    await client.waitForTimeout(1750);
    assert.equal(posts.length,count);
    assert.equal(claims,2);
    mode='stale';
    await client.click('#start');
    await client.waitForFunction(()=>document.getElementById('bits').textContent==='22');
    assert.equal(mode,'refreshed');
    await client.click('#stop');
    mode='mismatch';
    await client.click('#start');
    await client.waitForSelector('#issue:visible');
    assert.match(fixtureValue(await client.textContent('#issue')),/does not match/);
    mode='expired';
    await client.click('#start');
    await client.waitForSelector('#issue:visible');
    assert.equal(await client.textContent('#issue'),'Pair expired');
    mode='hanging';
    await client.click('#start');
    await client.evaluate(()=>{if(!window.othThermal)throw Error('Missing thermal hook');window.othThermal('hot')});
    assert.equal(await client.textContent('#state'),'Thermal pause');
    await client.evaluate(()=>{if(!window.othThermal)throw Error('Missing thermal hook');window.othThermal('nominal')});
    assert(await client.isDisabled('#stop'));
    await client.click('#start');
    await client.evaluate(()=>{if(!window.stopOthWork)throw Error('Missing stop hook');window.stopOthWork()});
    assert.equal(await client.textContent('#state'),'Paused while hidden');
    assert(await client.isDisabled('#stop'));
    for(const width of [320,390,768,920,1440]) {
      await client.setViewportSize({width,height:850});
      assert(await client.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    }
    await client.click('#clear');
    assert(await client.isDisabled('#start'));
    assert.deepEqual(errors,[]);
    return {scope:'Synthetic loopback relay and disposable browser only',manualStart:true,manualStop:true,
      claims,proofs:posts.filter(p=>p.solution!==undefined).map(p=>p.solution),
      waiting:true,noDuplicate:true,staleTargetRefresh:true,thermalAndHideAbort:true,mismatchAndExpiryStop:true};
  } finally {
    server.closeAllConnections();
    server.close();
    await client.close();
  }
}
try {
  const page = await browser.newPage({viewport:{width:360,height:740},isMobile:true,hasTouch:true});
  const errors = [], requests = [];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('console',m=>{ if (m.type()==='error') errors.push(m.text()); });
  page.on('request',r=>{ if (/^https?:/.test(r.url())) requests.push(r.url()); });
  await page.context().setOffline(true);
  page.setDefaultTimeout(9000);
  await page.goto(url.href);
  // Compare the literal attribute. Chrome can serialize LF as %0A in img.src.
  // Reconstruct the only permitted separators from the reviewed PNG instead
  // of removing whitespace or URL escapes from arbitrary input.
  const badge = readFileSync(new URL('../web/assets/oth.png',import.meta.url));
  assert.equal(createHash('sha256').update(badge).digest('hex'),'18d5ca705e4f2d1ca0dbfedfe716139f786ffa3ddccebcb2b76c67aa6951cd2f');
  const prefix = 'data:image/png;base64,';
  const expectedLogo = prefix + fixtureValue(badge.toString('base64').match(/.{1,110}/g)).join('\n');
  const source = readFileSync(url,'utf8');
  const position = source.indexOf(prefix);
  assert(position>=0 && position===source.lastIndexOf(prefix) && source.startsWith('src="'+expectedLogo+'"',position-5),
    'Expected exactly one matching Orethium phone logo');
  const logo = await page.locator('header img').evaluate(async img => {
    if(!(img instanceof HTMLImageElement)) throw Error('Miner logo is missing');
    await img.decode();
    return img.getAttribute('src');
  });
  assert(logo===expectedLogo,'Unexpected miner logo or wrapping');
  assert.match(fixtureValue(await page.textContent('footer')), /50 years · 25 eras · 105,192 slots each/);
  assert.match(fixtureValue(await page.textContent('footer')), /3,802\.570652 OTH/);
  assert(await page.isDisabled('#start'));
  await page.fill('#request','{}');
  await page.click('#check');
  assert.match(fixtureValue(await page.textContent('#message')),/OTH-WORK-1/);
  await page.fill('#request',request);
  await page.click('#check');
  assert.equal(await page.textContent('#recipient'),data.from);
  assert.equal(await page.textContent('#attempts'),'0');
  assert(await page.isEnabled('#start'));
  // A native thermal update can arrive while an import is awaiting a slow
  // document provider. It must never allow the pending read to replace a
  // newer request or bring back a cleared job.
  await page.evaluate(()=>{
    const original=File.prototype.text;
    File.prototype.text=function(){
      File.prototype.text=original;
      return new Promise(resolve=>{Object.assign(window,{finishRead:()=>resolve(original.call(this))})});
    };
  });
  await page.setInputFiles('#file',{name:'slow.json',mimeType:'application/json',buffer:Buffer.from(request)});
  await page.waitForFunction(()=>'finishRead' in window && typeof window.finishRead==='function');
  await page.evaluate(()=>{if(!window.othThermal)throw Error('Missing thermal hook');window.othThermal('hot');window.othThermal('nominal')});
  for(const id of ['start','check','request','file','clear'])assert(await page.isDisabled('#'+id),'Disabled during import: '+id);
  await page.evaluate(()=>{
    if (!('finishRead' in window) || typeof window.finishRead!=='function') throw Error('File read did not start');
    window.finishRead();
  });
  await page.waitForSelector('#review:visible');
  assert.equal(await page.textContent('#recipient'),data.from);
  for(const id of ['start','check','request','file','clear'])assert(await page.isEnabled('#'+id));
  if(process.argv.includes('--imports-only')){
    await page.setInputFiles('#file',{name:'bad.json',mimeType:'application/json',buffer:Buffer.from('{}')});
    assert(await page.isDisabled('#start'));
    assert(await page.isHidden('#review'));
    assert(await page.isEnabled('#file'));
    const image=await QRCode.toBuffer(request,{width:640,margin:4});
    await page.setInputFiles('#file',{name:'qr.png',mimeType:'image/png',buffer:image});
    await page.waitForSelector('#review:visible');
    assert.equal(await page.textContent('#recipient'),data.from);
    assert.equal(await page.textContent('#attempts'),'0');
    assert.deepEqual(requests,[]);
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({importsOnly:true,starts:0,inputs:['paste','file','thermal change during read','invalid replacement','QR image'],
      outboundHttpRequests:0,sha256:createHash('sha256').update(readFileSync(url)).digest('hex')}));
  }else{
  await page.check('#gentle');
  await page.evaluate(()=>{if(!window.othThermal)throw Error('Missing thermal hook');window.othThermal('hot')});
  assert(await page.isDisabled('#start'));
  await page.evaluate(()=>{if(!window.othThermal)throw Error('Missing thermal hook');window.othThermal('nominal')});
  assert(await page.isDisabled('#stop'));
  await page.click('#start');
  await page.evaluate(()=>{if(!window.othThermal)throw Error('Missing thermal hook');window.othThermal('hot')});
  assert.equal(await page.textContent('#state'),'Thermal pause');
  await page.evaluate(()=>{if(!window.othThermal)throw Error('Missing thermal hook');window.othThermal('nominal')});
  assert(await page.isDisabled('#stop'));
  await page.uncheck('#gentle');
  await page.click('#start');
  await page.click('#stop');
  assert.equal(await page.textContent('#state'),'Stopped');
  await page.click('#start');
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide')));
  assert.equal(await page.textContent('#state'),'Paused while hidden');
  assert(await page.isDisabled('#stop'));
  await page.click('#clear');
  await page.setInputFiles('#file',{name:'work.json',mimeType:'application/json',buffer:Buffer.from(request)});
  await page.waitForSelector('#review:visible');
  assert.equal(await page.textContent('#network'),data.network);
  await page.click('#clear');
  const image = await QRCode.toBuffer(request,{width:640,margin:4});
  await page.setInputFiles('#file',{name:'qr.png',mimeType:'image/png',buffer:image});
  await page.waitForSelector('#review:visible');
  assert.equal(await page.textContent('#attempts'),'0');
  assert.equal(await page.textContent('#recipient'),data.from);
  await page.click('#start');
  await page.waitForSelector('#result:visible');
  const solution = Number(await page.textContent('#proof'));
  assert.equal(solution,173415);
  assert(validProof(miningChallenge(data.network,data.from,data.nonce,data.epoch),solution));
  assert(await page.isDisabled('#start'));
  assert(await page.isDisabled('#stop'));
  assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
  const pooled={...data,format:'OTH-POOL-1',round:miningChallenge(data.network,data.from,data.nonce,data.epoch),
    payout:'OTHYg4Mq2PsXpT36oUyFkO2qQ6tMa4U7hLyNzYqQcDgYxQpHkZkYvAqC6aCr7',worker:'handset',start:131072,count:65536};
  await page.fill('#request',JSON.stringify(pooled));
  await page.click('#check');
  assert.equal(await page.textContent('#payout'),pooled.payout);
  assert.equal(await page.textContent('#attempts'),'0');
  await page.click('#start');
  await page.waitForSelector('#result:visible');
  const result=JSON.parse(fixtureValue(await page.textContent('#proof')));
  assert.equal(result.round,pooled.round);
  assert.equal(result.start,pooled.start);
  assert.equal(result.shares.at(-1),solution);
  const variable={...pooled,format:'OTH-POOL-2',shareBits:16,networkBits:22};
  await page.fill('#request',JSON.stringify(variable));
  await page.click('#check');
  assert.equal(await page.textContent('#bits'),'22');
  assert.match(fixtureValue(await page.textContent('#worker')),/16-bit shares · 8× weight/);
  await page.click('#start');
  await page.waitForSelector('#result:visible');
  const variableResult=JSON.parse(fixtureValue(await page.textContent('#proof')));
  assert(variableResult.shares.includes(solution));
  assert.match(fixtureValue(await page.textContent('#state')),/Range done/);
  for(const width of [320,390,768,920,1440]){
    await page.setViewportSize({width,height:850});
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
  await page.fill('#request','{}');
  assert(await page.isHidden('#result'));
  assert(await page.isDisabled('#start'));
  assert.deepEqual(errors,[]);
  assert.deepEqual(requests,[]);
  const report = {
    capturedAt:new Date().toISOString(),
    scope:'Offline headless Chrome, 360 x 740 browser viewport, generated test request and QR image',
    format:data.format, sha256:createHash('sha256').update(readFileSync(url)).digest('hex'),
    imports:{text:true,jsonFile:true,qrImage:true,invalidRejected:true}, embeddedLogoChecked:true,
    requiresStart:true,manualStop:true,pageHideStop:true,resetInvalidatesProof:true,
    outboundHttpRequests:requests.length, targetBits:18, fixtureSolution:solution, ledgerVerifier:true,
    android:'No Android execution in this test. Browser checks cannot verify Android lifecycle or file selection.',
    pool:{worker:pooled.worker,start:pooled.start,shares:result.shares,solution,variable:variableResult.shares},
    simulatedThermalPause:true,thermalRecoveryRequiresStart:true,widths:[320,390,768,920,1440],
    physicalDeviceTested:false, fundsSubmitted:false,
    schedule:{domain:ECONOMY_DOMAIN,years:50,eras:eras.length,firstReward:MINING_REWARD,lastReward:eras.at(-1).reward},
    paired:await pairedRun()
  };
  const json = JSON.stringify(report,null,2)+'\n';
  if (process.argv.includes('--save')) writeFileSync(new URL('../evidence/phone.json',import.meta.url),json);
  process.stdout.write(json);
  }
} finally {
  await browser.close();
}
