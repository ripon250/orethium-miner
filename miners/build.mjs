import { qrBundle } from '../tools/qr-bundle.mjs'
import {build} from 'esbuild';
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const file = (path) => new URL(path,import.meta.url);
const text = (path) => readFileSync(file(path),'utf8').replaceAll('\r\n','\n').trim();
const pin = (x) => createHash('sha256').update(x).digest('base64');
const binary = (path) => readFileSync(file(path)).toString('base64');
const {outputFiles} = await build({plugins:[qrBundle],entryPoints:[fileURLToPath(file('phone.js'))],bundle:true,
  platform:'browser',format:'iife',target:'es2020',minify:true,write:false,legalComments:'inline'});
const js = outputFiles[0].text.trim().replace(/<\/script/gi,'<\\/script');
const css = text('phone.css').replace('@REGULAR@',binary('../web/fonts/plex-400.woff2'))
  .replace('@BOLD@',binary('../web/fonts/plex-700.woff2'));
const licenses = [
  ['IBM Plex Mono','../web/fonts/OFL.txt'],
  ['@noble/hashes','../node_modules/@noble/hashes/LICENSE'],
  ['jsQR · Cosmo Wolfe and contributors','../node_modules/jsqr/LICENSE'],
  ['qrcode','../node_modules/qrcode/license'],
  ['dijkstrajs','../node_modules/dijkstrajs/LICENSE.md'],
].map(([name,path])=>name+'\n'+text(path)).join('\n\n').replaceAll('&','&amp;').replaceAll('<','&lt;');
const html = text('template.html').replace('@CSS_HASH@',pin(css)).replace('@JS_HASH@',pin(js))
  .replace('@STYLE@',()=>css)
  // Wrap the embedded badge for line-oriented source viewers. URL parsing
  // removes line feeds before decoding the original, unmodified PNG bytes.
  .replace('@MARK@',()=>`<img alt="" width="36" height="36" src="data:image/png;base64,${binary('../web/assets/oth.png').match(/.{1,110}/g).join('\n')}">`)
  .replace('@NOTICES@',()=>licenses).replace('@SCRIPT@',()=>js)+'\n';
// The standalone node authenticates its own bundled fallback even without
// the adjacent signed artifact catalog. Keep the fallback pin in sync.
const registry = file('../services/downloads.mjs');
const editable = file('../backend/services/downloads.mts');
const source = readFileSync(registry,'utf8');
const field = /^export const MINER_SHA256='[a-f0-9]{64}';$/gm;
if (source.match(field)?.length !== 1) throw Error('Expected a single offline miner digest in services/downloads.mjs');
const digest = createHash('sha256').update(html).digest('hex');
const next = source.replace(field, `export const MINER_SHA256='${digest}';`);
const original = readFileSync(editable,'utf8');
if(original.match(field)?.length!==1) throw Error('Invalid miner pin in backend');
const updated=original.replace(field, `export const MINER_SHA256='${digest}';`);
writeFileSync(file('phone.html'),html);
if(updated!==original)writeFileSync(editable,updated);
if (next !== source) writeFileSync(registry,next);
console.log('Wrote miners/phone.html',Buffer.byteLength(html),'bytes');
