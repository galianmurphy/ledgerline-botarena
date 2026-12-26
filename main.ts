// Ledgerline — a deterministic bidding strategy for the BotArena
// sealed-bid delivery duel.
//
// Duel recap: 30 orders, each needs 1-5 capacity units and has a
// price ceiling of 8-28 points. Each bot starts with 24 capacity.
// A valid bid is an integer above cost (3 points per unit), not
// above the ceiling, and only with enough capacity left. Lowest
// valid bid wins the order and earns bid minus cost; seats swap
// and the same orders are played again.
//
// How Ledgerline chooses a bid, in one paragraph: it prices
// capacity, not orders. Early capacity is scarce (24 units for
// roughly 90 units of demand), so it only spends units where the
// margin per unit beats what those units are expected to earn
// later, and it bids a share of the available spread rather than
// the floor, so wins still pay. As orders run out, unsold capacity
// becomes worthless, so the reserve price per unit falls toward
// zero and the bid share drops toward cost-plus-one: late orders
// are taken cheap rather than left. Fat ceilings (big spread per
// unit) get a higher share because rivals bid them down hardest;
// thin ceilings are taken near the floor or passed while capacity
// is still precious. Every input is visible state, there is no
// randomness and no clock, so the same state always bids the same.
//
// Interface: bid(state) returns an integer bid, or null to pass.
// Run directly (`node main.ts`) it plays a deterministic self-check
// duel against three reference styles and prints the result; the
// entry itself is the exported bid function. No network, no files.

export interface VisibleState {
  /** 0-based index of this order within the leg (0..29). */
  orderIndex: number;
  /** Orders still to come after this one in this leg. */
  ordersLeft: number;
  /** Capacity units this order needs (1..5). */
  size: number;
  /** Price ceiling for this order (8..28). */
  ceiling: number;
  /** Own remaining capacity units. */
  capacity: number;
  /** Opponent remaining capacity units, if known. */
  opponentCapacity?: number;
  /** Own score minus opponent score so far, if known. */
  scoreDiff?: number;
}

export const STRATEGY_NAME = 'Ledgerline';

const COST_PER_UNIT = 3;
const START_CAPACITY = 24;
const ORDERS_PER_LEG = 30;

/**
 * Reserve margin per capacity unit: what a unit kept for later
 * orders is expected to earn. High while capacity is scarce
 * relative to remaining demand, falling to near zero when there
 * are more units than the remaining orders could ever use.
 */
function reservePerUnit(state: VisibleState): number {
  const demandLeft = (state.ordersLeft + 1) * 3; // mean size is 3
  const scarcity = demandLeft / Math.max(1, state.capacity);
  // scarcity ~3.75 at the start, below 1 only near the very end
  // with capacity to spare. Map it onto a reserve margin.
  if (scarcity >= 3) return 1.55;
  if (scarcity >= 2) return 1.15;
  if (scarcity >= 1.2) return 0.7;
  if (scarcity >= 0.7) return 0.3;
  return 0.05;
}

export function bid(state: VisibleState): number | null {
  const { size, ceiling, capacity } = state;
  const cost = COST_PER_UNIT * size;
  if (size < 1 || capacity < size) return null;
  if (ceiling <= cost) return null; // no profitable valid bid exists

  const spread = ceiling - cost; // total margin on the table
  const spreadPerUnit = spread / size;
  const reserve = reservePerUnit(state);

  // Pass thin orders while capacity is precious: winning them
  // spends units that later, fatter orders would pay more for.
  // Late in the leg the reserve collapses and this stops biting.
  const lateLeg = state.ordersLeft <= 4;
  if (!lateLeg && spreadPerUnit < reserve) return null;

  // Share of the spread we ask for. Fatter spreads attract lower
  // rival bids, so ask a bigger share of a small spread and a
  // smaller share of a huge one; ask less when behind on score
  // (wins matter more than margin) and less late (capacity left
  // over at the end earns nothing).
  let share = spreadPerUnit >= 3 ? 0.34 : spreadPerUnit >= 1.8 ? 0.42 : 0.5;
  if ((state.scoreDiff ?? 0) < -12) share -= 0.08;
  if ((state.scoreDiff ?? 0) > 12) share += 0.05;
  if (state.ordersLeft <= 8) share -= 0.07;
  if (lateLeg) share -= 0.1;
  // An opponent nearly out of capacity cannot contest much; do
  // not give margin away against a bot that must mostly pass.
  if ((state.opponentCapacity ?? START_CAPACITY) < size) share += 0.25;
  share = Math.min(0.85, Math.max(0.08, share));

  let offer = cost + Math.max(1, Math.round(spread * share));
  // Never bid below the reserve value of the capacity spent,
  // unless the leg is nearly over and the units would expire.
  if (!lateLeg) {
    offer = Math.max(offer, cost + Math.ceil(reserve * size));
  }
  offer = Math.min(offer, ceiling);
  if (offer <= cost) return null;
  return offer;
}

// --- deterministic self-check (only when run directly) -----------

type Bot = (s: VisibleState) => number | null;

const sprint: Bot = (s) =>
  s.capacity >= s.size && s.ceiling > 3 * s.size ? 3 * s.size + 1 : null;
const marge: Bot = (s) => {
  const cost = 3 * s.size;
  if (s.capacity < s.size || s.ceiling <= cost) return null;
  return Math.min(s.ceiling, cost + Math.ceil((s.ceiling - cost) * 0.62));
};
const taktik: Bot = (s) => {
  const cost = 3 * s.size;
  if (s.capacity < s.size || s.ceiling <= cost) return null;
  const share = s.ordersLeft > 15 ? 0.5 : s.ordersLeft > 6 ? 0.38 : 0.22;
  return Math.min(s.ceiling, cost + Math.max(1, Math.round((s.ceiling - cost) * share)));
};

function seededOrders(seed: number): { size: number; ceiling: number }[] {
  let x = seed >>> 0;
  const next = () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 4294967296;
  };
  return Array.from({ length: ORDERS_PER_LEG }, () => ({
    size: 1 + Math.floor(next() * 5),
    ceiling: 8 + Math.floor(next() * 21),
  }));
}

function playLeg(
  orders: { size: number; ceiling: number }[],
  a: Bot,
  b: Bot,
  aFirst: boolean,
): [number, number] {
  let capA = START_CAPACITY;
  let capB = START_CAPACITY;
  let scoreA = 0;
  let scoreB = 0;
  orders.forEach((order, i) => {
    const base = {
      orderIndex: i,
      ordersLeft: ORDERS_PER_LEG - 1 - i,
      size: order.size,
      ceiling: order.ceiling,
    };
    const bidA = a({ ...base, capacity: capA, opponentCapacity: capB, scoreDiff: scoreA - scoreB });
    const bidB = b({ ...base, capacity: capB, opponentCapacity: capA, scoreDiff: scoreB - scoreA });
    const valid = (v: number | null, cap: number) =>
      v !== null && Number.isInteger(v) && v > 3 * order.size && v <= order.ceiling && cap >= order.size;
    const va = valid(bidA, capA) ? (bidA as number) : null;
    const vb = valid(bidB, capB) ? (bidB as number) : null;
    let winner: 'a' | 'b' | null = null;
    if (va !== null && vb !== null) winner = va < vb ? 'a' : vb < va ? 'b' : aFirst ? 'a' : 'b';
    else if (va !== null) winner = 'a';
    else if (vb !== null) winner = 'b';
    if (winner === 'a') {
      capA -= order.size;
      scoreA += (va as number) - 3 * order.size;
    } else if (winner === 'b') {
      capB -= order.size;
      scoreB += (vb as number) - 3 * order.size;
    }
  });
  return [scoreA, scoreB];
}

function duel(a: Bot, b: Bot, seed: number): [number, number] {
  const orders = seededOrders(seed);
  const [a1, b1] = playLeg(orders, a, b, true);
  const [b2, a2] = playLeg(orders, b, a, true);
  return [a1 + a2, b1 + b2];
}

const isMain =
  typeof process !== 'undefined' &&
  process.argv[1] !== undefined &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  for (const [name, rival] of [['Sprint', sprint], ['Marge', marge], ['Taktik', taktik]] as const) {
    let wins = 0;
    let draws = 0;
    let mine = 0;
    let theirs = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const [a, b] = duel(bid, rival, seed * 7919);
      mine += a;
      theirs += b;
      if (a > b) wins++;
      else if (a === b) draws++;
    }
    console.log(
      `Ledgerline vs ${name}: ${wins}W ${draws}D ${40 - wins - draws}L, ` +
        `points ${mine}-${theirs} over 40 seeded duels`,
    );
  }
  // Determinism spot-check: same state, same bid, every time.
  const probe: VisibleState = {
    orderIndex: 7, ordersLeft: 22, size: 3, ceiling: 21,
    capacity: 18, opponentCapacity: 15, scoreDiff: -4,
  };
  const first = bid(probe);
  for (let i = 0; i < 100; i++) {
    if (bid(probe) !== first) throw new Error('bid is not deterministic');
  }
  console.log(`determinism check passed (probe bid ${first})`);
}
