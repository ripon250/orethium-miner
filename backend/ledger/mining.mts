// Opt-in work rewards on the local ledger. Validators check one submitted
// solution. The emission schedule determines the award after verification.
import {createHash} from 'node:crypto';
import {validAddress} from './signatures.mjs';

export const MINING_BITS = 18;
export {MINING_REWARD, MINING_CAP} from './emission.mjs';

const digest = (x:unknown) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);

export function miningChallenge(network:string, from:string, nonce:number, epoch:number) {
  if (!digest(network) || !validAddress(from) || !Number.isSafeInteger(nonce) || nonce < 1 ||
      !Number.isSafeInteger(epoch) || epoch < 0 || Object.is(epoch,-0)) {
    throw new Error('Invalid mining challenge fields');
  }
  const message = ['OTH/MINE/1',network,from,nonce,epoch].join('\n');
  return createHash('sha256').update(message, 'utf8').digest('hex');
}

export function validProof(challenge:string, solution:number, bits = MINING_BITS) {
  if (!Number.isInteger(bits) || bits < 18 || bits > 22) return false;
  if (!digest(challenge) || !Number.isInteger(solution) || solution < 0 ||
      solution > 0xffffffff || Object.is(solution,-0)) return false;
  const bytes = Buffer.alloc(36);
  bytes.write(challenge, 0, 32, 'hex');
  bytes.writeUInt32BE(solution, 32);
  const hash = createHash('sha256').update(bytes).digest();
  return (hash.readUInt32BE(0) >>> (32 - bits)) === 0;
}
