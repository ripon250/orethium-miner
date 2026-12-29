import {resolve} from 'node:path';
import {writeFileSync} from 'node:fs';
import {createInterface} from 'node:readline/promises';
import {Orethium} from '../sdk/index.mjs';
import {coordinator,initialize} from './coordinator.mjs';
import {serve} from './http.mjs';

async function automatic(pool:ReturnType<typeof coordinator>,password:string|undefined){
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('A foreground interactive terminal is required');
  const {policy,run}=pool.reviewAutomatic();
  console.log(JSON.stringify(policy,null,2));
  console.log('Check the network, pool and every payout wallet. Disabled workers retain earned shares.');
  console.log('Authorize hybrid claims and distribution of each verified reward by weighted work, zero operator fee.');
  console.log('Includes a pending winning solution and future rounds. Local test OTH only. Keep this terminal attended.');
  console.log('Ctrl+C stops new signing. Submitted writes can still finalize. Check report after stopping.');
  const controller=new AbortController(),interrupt=()=>controller.abort();
  const rl=createInterface({input:process.stdin,output:process.stdout});
  rl.on('SIGINT',interrupt);
  rl.on('close',interrupt);
  process.once('SIGINT',interrupt);
  process.once('SIGTERM',interrupt);
  try{
    const answer=await rl.question('Type AUTO PAY to authorize this session, or press Enter to cancel. ',{signal:controller.signal});
    if(answer!=='AUTO PAY')return {canceled:true};
    await run(password,controller.signal);
  }catch(error){
    if(!controller.signal.aborted||!(error instanceof Error)||error.name!=='AbortError'){
      console.error('Automatic settlement stopped. Check report and reconcile any outstanding IDs manually.');
      throw error;
    }
  }finally{
    process.off('SIGINT',interrupt);
    process.off('SIGTERM',interrupt);
    rl.close();
  }
  return {stopped:true,note:'Check report. Finish any pending settlement manually.'};
}

/** @param {string[]} argv */
async function main(argv:string[]) {
  const [action,folder,...args]=argv;
  const count:Record<string,number[]>={init:[0],serve:[0],'serve-tls':[1],report:[0,1],enroll:[3],target:[2],receipt:[2],revoke:[1],claim:[1],pay:[2],auto:[0]};
  if(!folder||!Object.hasOwn(count,action)||!count[action].includes(args.length))
    throw Error('Usage: node pool/operator.mjs init|serve|serve-tls|report|enroll|target|revoke|claim|pay|auto|receipt <dedicated-directory> [arguments]. See pool/README.md.');
  const dir=resolve(folder),node=new Orethium(process.env.OTH_POOL_NODE);
  const password=process.env.OTH_POOL_PASSWORD;
  if(action==='init')return initialize(dir,node,password);
  const pool=coordinator(dir,node);
  try{
    switch(action){
      case 'enroll':{
        const [name,payout,path]=args;
        pool.enrollFile(name,payout,path);
        return {worker:name,payout,note:'Keep the worker credential private. Existing credentials for this worker are revoked.'};
      }
      case 'target':{
        if(!/^(auto|1[3-6])$/.test(args[1]))throw Error('Use target <folder> <worker> auto|13|14|15|16');
        return pool.setTarget(args[0],args[1]==='auto'?'auto':Number(args[1]));
      }
      case 'receipt':{
        const receipt=pool.receipt(args[0],password);
        writeFileSync(args[1],JSON.stringify(receipt),{flag:'wx',mode:0o600});
        return {round:args[0],note:'Paid-round receipt saved. Contains public addresses, work proofs and signed transactions.'};
      }
      case 'revoke':return pool.revoke(args[0]);
      case 'report':return pool.report(args[0]);
      case 'claim':return await pool.settle(args[0],password);
      case 'pay':return await pool.settle(args[0],password,args[1]);
      case 'auto':return await automatic(pool,password);
      case 'serve':
      case 'serve-tls':{
        const service=await serve(pool,Number(process.env.OTH_WORK_PORT||19848),args[0]);
        console.log('Worker service at '+service.url+(action==='serve-tls'?' · Mutual TLS':' · Loopback only')+' · Ctrl+C to stop');
        await new Promise(resolve=>{
          process.once('SIGINT',resolve);
          process.once('SIGTERM',resolve);
        });
        await service.close();
        return {stopped:true};
      }
    }
  }finally{pool.close()}
}
try{console.log(JSON.stringify(await main(process.argv.slice(2)),null,2))}
catch(e){console.error(e instanceof Error?e.message:String(e));process.exitCode=1}
