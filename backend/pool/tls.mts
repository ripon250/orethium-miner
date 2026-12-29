// Optional worker transport, separate from node RPC and signing services.
// Each role has one local key and leaf, a dedicated CA and out-of-band pins.
import {createServer,request} from 'node:https';
import {TLSSocket,checkServerIdentity,createSecureContext} from 'node:tls';
import {createHash,createPrivateKey,X509Certificate} from 'node:crypto';
import {isIPv4} from 'node:net';
import {lstatSync,openSync,closeSync,fstatSync,readSync} from 'node:fs';
import {join} from 'node:path';
import {CIPHER,GROUP} from '../transport/session.mjs';
import {MAX_WAIT_SECONDS} from './work10.mjs';

const policy={
  minVersion:/** @type {const} */ ('TLSv1.3') as const,maxVersion:/** @type {const} */ ('TLSv1.3') as const,ecdhCurve:GROUP,ciphers:CIPHER,
  rejectUnauthorized:true,ALPNProtocols:['http/1.1']
};
const pin=(der:Uint8Array)=>createHash('sha256').update(der).digest('hex');
const validPin= (value:unknown)=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const workerName= (value:unknown)=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,32}$/.test(value);
const check= (value:unknown)=>{if(!value)throw Error('Invalid worker TLS configuration')};
const unicast= (value:unknown)=>typeof value==='string'&&isIPv4(value)&&
  Number(value.split('.')[0])>0&&Number(value.split('.')[0])<224;
function validHost(value:string){
  if(typeof value!=='string'||!value||value.length>253)return false;
  if(isIPv4(value))return unicast(value);
  return value.split('.').every(s=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))&&
    new URL('https://'+value).hostname===value;
}
function validFor(cert:X509Certificate,host:string){
  return !!(isIPv4(host)?cert.checkIP(host):cert.checkHost(host,{subject:'never',wildcards:false}));
}
function read(dir:string,name:string,limit:number){
  const path=join(dir,name);
  check(lstatSync(path).isFile());
  const fd=openSync(path,'r');
  try{
    const {size}=fstatSync(fd);
    check(size>0&&size<=limit);
    const bytes=Buffer.alloc(size);
    check(readSync(fd,bytes,0,size,0)===size&&fstatSync(fd).size===size);
    return bytes;
  }finally{closeSync(fd)}
}
function certificate(bytes:Buffer){
  const x=new X509Certificate(bytes);
  // Exactly one certificate per file. Appending another trust anchor fails.
  check(x.toString().replaceAll(/\s/g,'')===bytes.toString('utf8').replaceAll(/\s/g,''));
  check(x.validFromDate<=new Date()&&x.validToDate>new Date());
  return x;
}
interface ServerProfile {bind:string;identity:string;workers:Array<[string,string]>}
interface WorkerProfile {serverSHA256:string;worker:string}
function withProfile<Server extends boolean,T>(dir:string,isServer:Server,fn:(profile:Server extends true?ServerProfile:WorkerProfile,leaf:X509Certificate,security:typeof policy & {ca:Buffer;key:Buffer;cert:Buffer})=>T){
  try{
    check(typeof dir==='string'&&dir.length>0&&dir.length<4096&&lstatSync(dir).isDirectory());
    const text=new TextDecoder('utf-8',{fatal:true}).decode(read(dir,'transport.json',131072));
    const data=JSON.parse(text);
    check(data&&Object.getPrototypeOf(data)===Object.prototype);
    check(Object.keys(data).sort().join()===(isServer?'bind,identity,workers':'serverSHA256,worker'));
    const ca=read(dir,'ca.pem',16384), cert=read(dir,'cert.pem',16384);
    const root=certificate(ca), leaf=certificate(cert);
    check(root.ca&&root.verify(root.publicKey)&&!leaf.ca&&leaf.checkIssued(root)&&leaf.verify(root.publicKey));
    const purpose='1.3.6.1.5.5.7.3.'+(isServer?'1':'2');
    check(leaf.keyUsage?.length===1&&leaf.keyUsage[0]===purpose);
    const key=read(dir,'key.pem',32768);
    try{
      check(leaf.checkPrivateKey(createPrivateKey(key)));
      return fn(data,leaf,{...policy,ca,cert,key});
    }finally{key.fill(0)}
  }catch{throw Error('Invalid pool TLS profile, certificate, key, CA or identity')}
}

export function authenticatedServer(dir:string,limits:import('node:https').ServerOptions,handler:import('node:http').RequestListener){
  return withProfile(dir,true,({bind,identity,workers},leaf,security)=>{
    check(unicast(bind)&&validHost(identity)&&validFor(leaf,identity));
    check(Array.isArray(workers)&&workers.length>0&&workers.length<=1024);
    const peers=new Map<string,string>(),pins=new Set<string>();
    for(const pair of workers){
      check(Array.isArray(pair)&&pair.length===2);
      const [name,digest]=pair;
      check(workerName(name)&&validPin(digest)&&!peers.has(name)&&!pins.has(digest));
      peers.set(name,digest);pins.add(digest);
    }
    const server=createServer({...limits,...security,requestCert:true,handshakeTimeout:5000},handler);
    const authorize=(socket:import('node:net').Socket,worker:string)=>{
      if(!(socket instanceof TLSSocket))return false;
      if(!socket.authorized||socket.getProtocol()!=='TLSv1.3'||socket.alpnProtocol!=='http/1.1'||
         socket.getCipher()?.standardName!==CIPHER||!peers.has(worker))return false;
      const client=socket.getPeerX509Certificate();
      return !!client&&client.validToDate>new Date()&&pin(client.raw)===peers.get(worker);
    };
    return {server,bind,identity,authorize};
  });
}

// No redirects, retries, ambient roots or environment proxy. Never place the
// bearer token on the socket before the authenticated handshake has completed.
export function authenticatedClient(dir:string,origin:string,worker:string){
  return withProfile(dir,false,(data,leaf,security)=>{
    const url=new URL(origin);
    check(typeof origin==='string'&&origin===url.origin&&url.protocol==='https:'&&validHost(url.hostname)&&url.port!=='0');
    check(workerName(worker)&&worker===data.worker&&validPin(data.serverSHA256));
    const context=createSecureContext(security);
    const checkPeer=(host:string,peer:import('node:tls').PeerCertificate)=>{
      const err=checkServerIdentity(host,peer);
      if(err)return err;
      if(!validFor(new X509Certificate(peer.raw),url.hostname)||pin(peer.raw)!==data.serverSHA256)
        return Error('Untrusted pool identity');
    };
    return (method:string,body:object,token:string)=>new Promise<unknown>((resolve,reject)=>{
      const payload=Buffer.from(JSON.stringify(body));
      if(payload.length>4096||!['job','share','status','stats'].includes(method))throw Error('Invalid worker request');
      const unavailable=()=>reject(Error('Authenticated worker transport unavailable'));
      const options={...policy,secureContext:context,checkServerIdentity:checkPeer};
      const req=request(origin+'/v1/'+method,{
        ...options,agent:false,
        method:'POST',maxHeaderSize:4096,signal:AbortSignal.timeout(10000),
        headers:{authorization:'Bearer '+token,'content-type':'application/json','content-length':payload.length}
      },res=>{
        res.on('error',unavailable);
        if(res.statusCode!==200||res.headers['content-type']!=='application/json'){
          const error=Error('Pool worker request rejected ('+res.statusCode+')');
          const wait=Number(res.headers['retry-after']);
          if(res.statusCode===409&&Number.isInteger(wait)&&wait>=1&&wait<=MAX_WAIT_SECONDS)
            Object.assign(error,{code:'OTH_POOL_WAIT',retryAfter:wait});
          reject(error);
          res.destroy();return;
        }
        let size=0;
        const chunks:Buffer[]=[];
        res.on('data',chunk=>{
          size+=chunk.length;
          if(size>4096){unavailable();res.destroy();return}
          chunks.push(chunk);
        });
        res.on('end',()=>{
          try{
            const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
            check(data&&Object.getPrototypeOf(data)===Object.prototype);
            resolve(data);
          }catch{unavailable()}
        });
      });
      req.on('error',unavailable);
      req.once('socket',socket=>socket.once('secureConnect',()=>{
        const keyInfo=socket instanceof TLSSocket ? socket.getEphemeralKeyInfo() : null;
        if(!(socket instanceof TLSSocket)||!socket.authorized||socket.getProtocol()!=='TLSv1.3'||socket.alpnProtocol!=='http/1.1'||
          socket.getCipher()?.standardName!==CIPHER||!keyInfo||!('name' in keyInfo)||keyInfo.name!==GROUP){
          unavailable();req.destroy();return;
        }
        req.end(payload);
      }));
    });
  });
}
