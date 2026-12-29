// Consensus arithmetic in micro-OTH. Dates are UTC milliseconds from the
// block header. This module has no clock, file system or network access.
export const UNIT = 1_000_000;
export const SUPPLY = 1_000_000_000 * UNIT;
export const PREMINE = 200_000_000 * UNIT;
export const MINING_CAP = SUPPLY - PREMINE;
// The issuance clock is independent of the number of payment blocks.
// Two UTC calendar years per era. Equal slot counts keep the subsidy
// independent of leap days. A slot averages roughly ten minutes.
export const ERA_COUNT = 25;
export const HALVING_SLOTS = 105_192;
export const ERA_YEARS = 2;
export const ECONOMY_DOMAIN = 'OTH/EMISSION/3';
const slots = BigInt(HALVING_SLOTS);
interface Era {era:number; startsAt:number; endsAt:number; reward:number; budget:number;
  cumulative:number; firstSlot:number; lastSlot:number}
interface Issuance {timestamp:number; height:number; issued:number; supply:number;
  economy:{startedAt:number|null, mined:number}}
const ceilSlots = (units:bigint) => Number((units + slots - 1n) / slots);

// Aggregate the geometric series before rounding, so all atomic units
// are accounted for once and the last period reaches the cap exactly.
const denominator = (1n << BigInt(ERA_COUNT)) - 1n;
export const MINING_REWARD = ceilSlots(BigInt(MINING_CAP) * (1n << BigInt(ERA_COUNT-1)) / denominator);
// Always calculate from the original day, including after a non-leap century.
function anniversary(start:number, years:number) {
  const date = new Date(start);
  const month = date.getUTCMonth();
  date.setUTCFullYear(date.getUTCFullYear() + years);
  if (date.getUTCMonth() !== month) date.setUTCDate(0);
  const result = date.getTime();
  if (!Number.isSafeInteger(result)) throw new Error('Invalid emission calendar');
  return result;
}
export function slotBoundary(era:Pick<Era,"startsAt"|"endsAt">, index:number) {
  if(!Number.isSafeInteger(index) || index<0 || index>HALVING_SLOTS) throw Error('Invalid reward slot');
  return era.startsAt + ceilSlots(BigInt(index) * BigInt(era.endsAt-era.startsAt));
}
let previous: readonly Era[]|undefined;
export function emissionSchedule(startedAt:number) {
  if (!Number.isSafeInteger(startedAt) || startedAt < 0) throw new Error('Invalid emission start');
  if (previous?.[0].startsAt === startedAt) return previous;
  let startsAt = startedAt, prior = 0;
  const eras = [];
  for (let era = 1; era <= ERA_COUNT; era++) {
    const endsAt = anniversary(startedAt, era * ERA_YEARS);
    const weights = denominator - ((1n << BigInt(ERA_COUNT - era)) - 1n);
    const cumulative = Number(BigInt(MINING_CAP) * weights / denominator);
    const budget = cumulative-prior;
    const reward = ceilSlots(BigInt(budget));
    eras.push(Object.freeze({era, startsAt, endsAt, reward, budget, cumulative,
      firstSlot:(era-1)*HALVING_SLOTS+1, lastSlot:era*HALVING_SLOTS}));
    startsAt = endsAt;
    prior = cumulative;
  }
  previous = Object.freeze(eras);
  return previous;
}

// The header of the first finalized block anchors all reward slots.
// A pre-genesis UI estimate may supply an explicit clock. Ledger execution
// always uses the candidate timestamp and never stores a changing projection.
export function emissionStatus(state:Pick<Issuance,'timestamp'|'economy'|'issued'>, asOf = state.timestamp) {
  const {startedAt:anchor, mined} = state.economy;
  const startedAt = anchor ?? asOf;
  if (!Number.isSafeInteger(asOf) || asOf < startedAt) throw new Error('Invalid emission timestamp');
  const eras = emissionSchedule(startedAt);
  const last=eras.at(-1);
  if (!last) throw new Error('Missing issuance calendar');
  const endsAt = last.endsAt;
  const closed = asOf >= endsAt;
  const active = closed ? last : eras.find(row => asOf < row.endsAt);
  if (!active) throw new Error('No matching issuance period');
  const {era, budget, cumulative, startsAt} = active;
  // Round a cumulative fraction up once, never each individual release.
  const open = closed ? HALVING_SLOTS :
    1 + Number(BigInt(asOf-startsAt) * slots / BigInt(active.endsAt-startsAt));
  const slotEnd = slotBoundary(active,open);
  const slotMs = slotEnd - slotBoundary(active,open-1);
  const unlocked = cumulative - budget + ceilSlots(BigInt(budget) * BigInt(open));
  const available = closed ? 0 : unlocked - mined;
  const nominalReward = closed ? 0 : active.reward;
  const reward = Math.min(nominalReward, available);
  const nextUnlockAt = closed || unlocked === MINING_CAP ? null : slotEnd;
  const nextHalvingAt = era < ERA_COUNT ? active.endsAt : null;
  return {
    cap:SUPPLY, premine:PREMINE, mineable:MINING_CAP, issued:state.issued, mined,
    remaining:MINING_CAP-mined, unlocked, available, startedAt, endsAt, asOf, era,
    slot:(era-1)*HALVING_SLOTS+open, slotMs, eraYears:ERA_YEARS, halvingSlots:HALVING_SLOTS, nextHalvingAt, nextUnlockAt, reward, nominalReward, canMine:reward > 0,
    closed, eras,
  };
}

export function checkIssuance(state:Issuance|(Omit<Issuance,'economy'>&{economy?:never})) {
  const e = state.economy;
  const mined = e ? e.mined : 0;
  if (!Number.isSafeInteger(mined) || mined < 0 || mined > MINING_CAP ||
      state.issued !== PREMINE + mined || state.supply !== SUPPLY) {
    throw new Error('Mining cap or issued supply invariant failed');
  }
  if (!e) return;
  if (state.height === 0 ? e.startedAt !== null || mined !== 0 :
      !Number.isSafeInteger(e.startedAt) || e.startedAt === null || e.startedAt < 0 || e.startedAt > state.timestamp ||
      (state.height === 1 && e.startedAt !== state.timestamp) ||
      mined > emissionStatus(state).unlocked) {
    throw new Error('Mining schedule invariant failed');
  }
}

export function issueMiningReward(state:Issuance, account:{mined?:number,balance:number}) {
  const {reward, closed, remaining} = emissionStatus(state);
  if (closed) throw new Error('The 50-year mining period has ended');
  if (!remaining) throw new Error('Mining reward cap reached');
  if (reward <= 0) throw new Error('Mining budget exhausted for this reward slot');
  state.issued += reward;
  state.economy.mined += reward;
  account.mined = (account.mined ?? 0) + reward;
  account.balance += reward;
}
