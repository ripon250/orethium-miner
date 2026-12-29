import {fixtureValue} from '../tools/fixture.mjs';
// Explicit developer exercise. A fresh disposable node, pool and Chrome profile.
// No existing ledger, worker credential, browser profile or network endpoint is used.
import {chromium} from 'playwright-core';
import {randomBytes} from 'node:crypto';
import {mkdtempDisposableSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {start} from '../server.mjs';
import {generateFastWallet,Orethium} from '../sdk/index.mjs';
import {initialize,coordinator} from './coordinator.mjs';
import {solve} from './worker.mjs';
import {startDashboard} from './dashboard.mjs';

if(process.argv[2]!=='--fixture')throw Error('Use --fixture to run a disposable, bounded work and payment test');
const tmp=mkdtempDisposableSync(join(tmpdir(),'oth-board-ui-')),dir=join(tmp.path,'pool');
const password=()=>randomBytes(32).toString('hex'),secret=password();
let server,pool,board,browser;
const result={scope:'Disposable four-validator devnet, read-only Chrome dashboard and transaction receipts',renders:0,widths:[1440,1024,768,390,320],errors:[]};
try{
  server=await start({dir:join(tmp.path,'node'),password:password(),port:0,hybridValidators:4});
  const node=new Orethium(server.url);
  const {network}=await initialize(dir,node,secret);
  pool=coordinator(dir,node);
  board=await startDashboard(dir,{port:0,node:server.url,expectedNetwork:network});
  browser=await chromium.launch({channel:'chrome',headless:true});
  const page=await browser.newPage();
  page.on('pageerror',e=>result.errors.push(e.message));
  page.on('request',r=>{if(!r.url().startsWith(fixtureValue(board).url+'/')||r.method()!=='GET')result.errors.push('Unexpected browser request')});
  const output=process.env.OTH_POOL_SHOTS;
  if(output)mkdirSync(output,{recursive:true});
  async function check(state){
    for(const width of result.widths){
      await page.setViewportSize({width,height:860});
      await page.evaluate(()=>document.fonts.ready);
      const issues=await page.evaluate(()=>{
        const out=[];
        if(document.documentElement.scrollWidth>innerWidth+1)out.push('Page overflow');
        for(const item of document.querySelectorAll('article,section,button,a,summary,strong')){
          if(!item.clientWidth)continue;
          const r=item.getBoundingClientRect();
          if(r.left< -1||r.right>innerWidth+1||item.scrollWidth>item.clientWidth+1)out.push('Bounds '+item.tagName);
          if(item.matches('button,a,summary')&&(r.width<28||r.height<28))out.push('Touch size '+item.tagName);
        }
        return out;
      });
      result.errors.push(...issues.map(issue=>state+' '+width+' '+issue));
      if(output&&[1440,390,320].includes(width))await page.screenshot({path:join(output,state+'-'+width+'.png'),fullPage:true});
      result.renders++;
    }
  }
  await page.goto(board.url);
  await page.getByText('Waiting for work').waitFor();
  await check('empty');
  const worker=pool.enroll('disposable',generateFastWallet().address);
  pool.setTarget(worker.worker,14);
  let job=await pool.job(worker.token);
  await page.locator('#refresh').click();
  await page.locator('#phase.open').waitFor();
  await check('open');
  for(let i=0;i<128;i++){
    if(i)job=await pool.job(worker.token);
    const ack=await pool.submit(worker.token,await solve(job));
    if(ack.solution!==null)break;
  }
  assert.equal(fixtureValue(pool.report().latest).phase,'won');
  await page.locator('#phase.won').waitFor({timeout:15000});
  const claim=(await pool.settle(job.round,secret)).latest;
  await page.locator('#refresh').click();
  await page.locator('#phase.claimed').waitFor();
  assert.equal(await page.locator('.receipt a').count(),1);
  await check('claimed');
  const paid=(await pool.settle(job.round,secret,fixtureValue(claim).approval)).latest;
  await page.locator('#refresh').click();
  await page.locator('#phase.paid').waitFor();
  assert.equal(await page.locator('#shares').innerText(),String(fixtureValue(paid).counts[0].count/2));
  assert.equal(await page.locator('#units').innerText(),String(fixtureValue(paid).counts[0].count));
  assert.deepEqual(await page.locator('.receipt a').evaluateAll(rows=>rows.map(a=>{if(!(a instanceof HTMLAnchorElement))throw Error('Invalid receipt link');return a.href;})),
    [fixtureValue(paid).claimId,fixtureValue(paid).paymentId].map(id=>fixtureValue(server).url+'/explorer/tx/'+id));
  await check('paid');
  result.shares=fixtureValue(paid).counts[0].count/2;
  result.units=fixtureValue(paid).counts[0].count;
  result.bits=14;
  result.settlement=fixtureValue(paid).phase;
  result.confirmedLinks=2;
  result.polling=true;
  assert.deepEqual(result.errors,[]);
  console.log(JSON.stringify(result,null,2));
}finally{
  await browser?.close();
  await board?.close();
  pool?.close();
  await server?.close();
  tmp.remove();
}
