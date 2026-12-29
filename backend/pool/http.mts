// No wallet API or privileged RPC forwarding. Plain HTTP is loopback only.
import {createServer} from 'node:http';
import {once} from 'node:events';
import {authenticatedServer} from './tls.mjs';
import {MAX_WAIT_SECONDS} from './work10.mjs';
export async function serve(pool:ReturnType<typeof import("./coordinator.mjs").coordinator>,port=19848,tlsDirectory?:string){
  if(!Number.isInteger(port)||port<0||port>65535)throw Error('Invalid port');
  const tls=tlsDirectory!==undefined;
  let origin:string,active=0,profile:ReturnType<typeof authenticatedServer>|undefined;
  const rates=new Map<string,{start:number;count:number}>();
  const limits={maxHeaderSize:4096,headersTimeout:4500,requestTimeout:7000};
  const handler:import("node:http").RequestListener=async(req,res)=>{
    const reply=(code:number,data:unknown)=>{
      res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store',
        'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'",
        'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin'});
      res.end(JSON.stringify(data));
    };
    if(req.headers.host!==origin||req.headers.origin!==undefined||req.headers['sec-fetch-site']!==undefined)
      return reply(403,{error:'Invalid worker origin'});
    if(!req.url||req.method!=='POST'||!['/v1/job','/v1/share','/v1/status','/v1/stats'].includes(req.url))
      return reply(404,{error:'Unknown worker request'});
    if(req.headers['content-type']!=='application/json'||!/^\d+$/.test(req.headers['content-length']??'')||
      Number(req.headers['content-length'])>4096)return reply(400,{error:'Send up to 4096 JSON bytes'});
    const token=/^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization??'')?.[1];
    if(!token)return reply(401,{error:'Worker authentication failed'});
    let status;
    try{
      status=pool.identify?pool.identify(token):pool.status(token);
      if(tls&&!profile?.authorize(req.socket,status.name))throw Error('Worker mismatch');
    }catch{return reply(401,{error:'Worker authentication failed'})}
    const now=Date.now(), previous=rates.get(status.name);
    const bucket=previous&&now-previous.start<1000?previous:{start:now,count:0};
    rates.set(status.name,bucket);
    if(++bucket.count>32||active>=32)return reply(429,{error:'Worker request limit reached'});
    active++;
    try{
      const parts=[];
      for await(const part of req)parts.push(part);
      const body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)));
      if(!body||Object.getPrototypeOf(body)!==Object.prototype||
         (req.url!=='/v1/share'&&Object.keys(body).length))return reply(400,{error:'Invalid worker packet'});
      // Revocation or re-enrollment can occur while the request body arrives.
      // Each handler checks the current credential again before returning data.
      const data=req.url==='/v1/job'?await pool.job(token):req.url==='/v1/share'?await pool.submit(token,body):
        req.url==='/v1/stats'?pool.stats(token):pool.status(token);
      reply(200,data);
    }catch(e){
      if(!(e instanceof Error))return reply(409,{error:"Work unavailable. Check the operator console."});
      // Never echo arbitrary local-node failures, paths or untrusted request text.
      if(e.message==='Worker authentication failed')return reply(401,{error:e.message});
      // These are definite refusals before commit. A worker can ask for a
      // fresh assignment later. Never retry an ambiguous submission.
      const wait=['Stale round','Solution found, awaiting settlement',
        'Wait for settlement before fetching another job','No mining budget available',
        'Worker range limit reached','Round exhausted. Wait for a new epoch.',
        'State moved back, retry'].includes(e.message);
      const safe=['Invalid response fields','Invalid order, range or duplicate','Invalid response',
        'Invalid share','Unknown worker assignment','Conflicting response','Mining has ended'];
      if(wait)res.setHeader('Retry-After',String("retryAfter" in e&&typeof e.retryAfter==="number"&&Number.isInteger(e.retryAfter)&&e.retryAfter>=1&&e.retryAfter<=MAX_WAIT_SECONDS?e.retryAfter:2));
      reply(409,{error:wait||safe.includes(e.message)?e.message:'Work unavailable. Check the operator console.'});
    }finally{active--}
  };
  if(tls)profile=authenticatedServer(tlsDirectory,limits,handler);
  const server=profile?profile.server:createServer(limits,handler);
  server.maxConnections=64;
  server.maxRequestsPerSocket=100;
  server.setTimeout(11000);
  server.listen(port,profile?profile.bind:'127.0.0.1');
  await once(server,'listening');
  const bound=server.address();
  if(!bound||typeof bound==='string')throw Error('Expected a TCP listener');
  const effectivePort=bound.port;
  origin=profile?profile.identity+(effectivePort===443?'':':'+effectivePort):'127.0.0.1:'+effectivePort;
  let closing:Promise<void>|undefined;
  async function shutdown(){
    const done=once(server,'close');
    server.close();
    server.closeIdleConnections();
    await done;
  }
  return {url:(tls?'https://':'http://')+origin,close:()=>{closing??=shutdown();return closing}};
}
