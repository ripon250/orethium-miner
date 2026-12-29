// Public projection of the local coordinator. No worker or signing APIs are loaded.
import {DatabaseSync} from 'node:sqlite';
import {createServer} from 'node:http';
import {readFileSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {once} from 'node:events';
import {MINING_CAP,MINING_REWARD} from '../ledger/emission.mjs';

const phases=['open','won','claiming','claimed','paying','paid','expired'];
const safe=(n:unknown):n is number=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=0;
const hash=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const tx=(s:unknown):s is string=>typeof s==='string'&&/^[A-F0-9]{64}$/.test(s);
const pageSize=8;
function check(ok:unknown):asserts ok{if(!ok)throw Error('Invalid pool record')}

function publicView(dir:string){
  const file=join(dir,'pool.sqlite');
  if(!lstatSync(file).isFile())throw Error('Require a regular pool database');
  const db=new DatabaseSync(file,{readOnly:true,timeout:350,allowExtension:false});
  try{
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;');
    const identity=db.prepare('SELECT network, height FROM identity');
    const totals=db.prepare(`SELECT
      (SELECT count(*) FROM workers WHERE enabled=1) AS enrolled,
      count(*) AS rounds, count(*) FILTER (WHERE phase='paid') AS paidRounds,
      coalesce(sum(amount) FILTER (WHERE phase='paid'),0) AS paid,
      coalesce(sum(amount) FILTER (WHERE phase IN ('claimed','paying')),0) AS pending
      FROM rounds`);
    // Intents are durable before submission. Export a receipt ID only after
    // the coordinator has checked finality and persisted the phase transition.
    const fields=`SELECT rowid AS number,id,epoch,phase,amount,
      CASE WHEN phase IN ('claimed','paying','paid') THEN json_extract(claim,'$.id') END AS claimId,
      CASE WHEN phase='paid' THEN json_extract(payment,'$.id') END AS paymentId
      FROM rounds`;
    const first=db.prepare(fields+' ORDER BY rowid DESC LIMIT ?');
    const earlier=db.prepare(fields+' WHERE rowid < ? ORDER BY rowid DESC LIMIT ?');
    const legacy=db.prepare('SELECT count(*) AS shares,count(*) AS units FROM shares WHERE round=?');
    const exists=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
    let weighted:import('node:sqlite').StatementSync|undefined,targets:import('node:sqlite').StatementSync|undefined;
    function networkTarget(id:string){
      if(!targets&&!exists.get('work_targets'))return 18;
      targets??=db.prepare('SELECT bits FROM work_targets WHERE round=?');
      const bits=targets.get(id)?.bits??18;
      check(safe(bits)&&bits>=18&&bits<=22);
      return bits;
    }
    function measures(id:string){
      // The operator can activate weighted targets while the viewer stays open.
      if(!weighted&&!exists.get('work_log'))return legacy.get(id);
      weighted??=db.prepare(`SELECT count(*) AS shares,coalesce(sum(1 << (coalesce(w.bits,13)-13)),0) AS units
        FROM shares s LEFT JOIN work_log w ON w.round=s.round AND w.start=(s.candidate/65536)*65536
        WHERE s.round=?`);
      return weighted.get(id);
    }
    const jobs=db.prepare('SELECT count(*) AS assigned,count(result) AS returned FROM jobs WHERE round=?');
    function project(row:Record<string,import('node:sqlite').SQLOutputValue>){
      const {id,epoch,phase,number,amount,claimId,paymentId}=row;
      check(typeof phase==="string");
      const confirmed=['claimed','paying','paid'].includes(phase);
      check(hash(id)&&phases.includes(phase)&&safe(epoch)&&safe(number)&&number>0);
      check(confirmed?safe(amount)&&amount>0&&amount<=MINING_REWARD&&tx(claimId):amount===null&&claimId===null);
      check(phase==='paid'?tx(paymentId)&&paymentId!==claimId:paymentId===null);
      const counts=jobs.get(id),work=measures(id);
      check(counts&&work&&safe(work.shares)&&typeof counts.assigned==='number'&&typeof counts.returned==='number'&&counts.assigned<=65536&&work.shares<=counts.returned*256&&safe(work.units)&&
        work.units>=work.shares&&work.units<=work.shares*8);
      return {...row,...work,...counts,number,networkBits:networkTarget(id)};
    }
    function snapshot(before?:number){
      db.exec('BEGIN');
      try{
        const stored=identity.get(),stats=totals.get();
        check(stored&&stats);
        const {network,height}=stored;
        check(hash(network)&&safe(height)&&Object.values(stats).every(safe)&&typeof stats.paid==='number'&&typeof stats.pending==='number'&&stats.paid+stats.pending<=MINING_CAP);
        const rows=before?earlier.all(before,pageSize+1):first.all(pageSize+1);
        const rounds=rows.slice(0,pageSize).map(project);
        const data={network,height,stats,rounds,next:rows.length>pageSize?rounds.at(-1)!.number:null};
        db.exec('COMMIT');
        return data;
      }catch(error){db.exec('ROLLBACK');throw error}
    }
    const pin=snapshot().network;
    return {snapshot,network:pin,close:()=>db.close()};
  }catch(error){db.close();throw error}
}

function assets(){
  return new Map([
    ['/', 'dashboard.html','text/html; charset=utf-8'],
    ['/dashboard.js','dashboard.js','text/javascript; charset=utf-8'],
    ['/dashboard.css','dashboard.css','text/css; charset=utf-8'],
    ['/icons.js','../web/icons.js','text/javascript; charset=utf-8'],
    ['/web/icons.js','../web/icons.js','text/javascript; charset=utf-8'],
    ['/oth.png','../wallets/extension/icons/128.png','image/png'],
    ['/regular.woff2','../web/fonts/plex-400.woff2','font/woff2'],
    ['/medium.woff2','../web/fonts/plex-500.woff2','font/woff2']
  ].map(([route,path,type])=>[route,{type,bytes:readFileSync(new URL(path,import.meta.url))}]));
}

// Metadata only. Prevent linking an operator to a receipt on another network.
async function checkExplorer(node:string,pin:string):Promise<number|null>{
  try{
    const response=await fetch(node+'/api/status',{signal:AbortSignal.timeout(1400),redirect:'error'});
    if(!response.body||!response.ok||!response.headers.get('content-type')?.startsWith('application/json')){
      await response.body?.cancel();
      return null;
    }
    const parts=[];
    let bytes=0;
    for await(const chunk of response.body){
      if((bytes+=chunk.length)>262144)return null;
      parts.push(chunk);
    }
    const status=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)));
    if(status.network!==pin||status.validatorSuite!==4||!safe(status.height)||status.connected===false)return null;
    return status.height;
  }catch{return null}
}

export async function startDashboard(dir:string,{port=19849,node='http://127.0.0.1:19748',expectedNetwork=undefined}:{port?:number;node?:string;expectedNetwork?:string}={}){
  if(!safe(port)||port>65535)throw Error('Invalid dashboard port');
  if(typeof node!=='string'||!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(node)||new URL(node).origin!==node||new URL(node).port==='0')
    throw Error('Use an IPv4 loopback node with an explicit port');
  const files=assets(),view=publicView(dir);
  if(expectedNetwork!==undefined&&view.network!==expectedNetwork){
    view.close();
    throw Error('Pool network mismatch');
  }
  let host:string,source:Promise<number|null>|undefined,observedHeight:number|undefined,expires=0,windowStart=0,count=0;
  const server=createServer({maxHeaderSize:4096,headersTimeout:5000,requestTimeout:9000},async(req,res)=>{
    const reply=(code:number,type:string,data:Buffer|string)=>{
      res.writeHead(code,{'Content-Type':type,'Cache-Control':'no-store','Referrer-Policy':'no-referrer',
        'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin','Cross-Origin-Opener-Policy':'same-origin'});
      res.end(data);
    };
    const json=(status:number,value:unknown)=>reply(status,'application/json',JSON.stringify(value));
    if(req.headers.host!==host||(req.headers.origin!==undefined&&req.headers.origin!=='http://'+host)||
      (req.headers['sec-fetch-site']==='cross-site'&&req.headers['sec-fetch-mode']!=='navigate'))
      return json(403,{error:'Use the local dashboard origin'});
    if(req.method!=='GET'||!req.url)return json(405,{error:'Read-only dashboard'});
    const asset=files.get(req.url);
    if(asset)return reply(200,asset.type,asset.bytes);
    const route=/^\/api\/rounds(?:\?before=([1-9]\d{0,15}))?$/.exec(req.url);
    if(!route)return json(404,{error:'Unknown dashboard resource'});
    const before=Number(route[1]??0);
    if(!safe(before))return json(400,{error:'Invalid round cursor'});
    const now=Date.now();
    if(now-windowStart>=1000){windowStart=now;count=0}
    if(++count>24)return json(429,{error:'Refresh later'});
    try{
      // Do not hold a database read transaction across any network operation.
      const result=view.snapshot(before);
      if(typeof view.network!=='string')throw Error('Invalid worker network');
      check(result.network===view.network);
      if(!source||now>=expires||observedHeight!==result.height){
        source=checkExplorer(node,view.network);
        observedHeight=result.height;
        expires=now+2000;
      }
      const height=await source;
      const explorer=height!==null&&height>=result.height?{origin:node,height}:null;
      return json(200,{...result,explorer});
    }catch{return json(503,{error:'Pool snapshot unavailable'})}
  });
  server.maxConnections=32;
  server.maxRequestsPerSocket=96;
  server.setTimeout(10000);
  try{
    server.listen(port,'127.0.0.1');
    await once(server,'listening');
    const bound=server.address();
    if(!bound || typeof bound==='string')throw Error('Expected loopback listener');
    host='127.0.0.1:'+bound.port;
  }catch(error){view.close();throw error}
  let closing;
  async function shutdown(){
    const closed=once(server,'close');
    server.close();
    server.closeIdleConnections();
    try{await closed}finally{view.close()}
  }
  return {url:'http://'+host,close:()=>{closing??=shutdown();return closing}};
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  if(process.argv.length!==3){
    console.error('Usage: node pool/dashboard.mjs <initialized-pool-directory>');
    process.exitCode=1;
  }else{
    try{
      const service=await startDashboard(process.argv[2],{node:process.env.OTH_POOL_NODE,
        port:Number(process.env.OTH_DASH_PORT||19849),expectedNetwork:process.env.OTH_POOL_NETWORK});
      console.log('Orethium read-only pool explorer at '+service.url+' · Ctrl+C to stop');
      await new Promise(resolve=>{process.once('SIGINT',resolve);process.once('SIGTERM',resolve)});
      await service.close();
    }catch{
      console.error('Cannot open the pool dashboard. Check the initialized pool directory, local origin and port.');
      process.exitCode=1;
    }
  }
}
