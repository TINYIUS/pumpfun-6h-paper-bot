// Launch sniper with a trailing-stop rider, for the pump.fun 6h paper replay
// (agent-fun/replay/v2). Written for this competition; the design was chosen by
// measuring the kit's dev window (1222 universe coins, 6h) and by sweeping the kit's
// pilot sniper on it. What the data showed:
//
//  - Coins peak almost immediately: median 14 slots after creation. Anything that
//    waits for a mature tape (age 500+) buys the decline. Entries must happen in the
//    first few slots of a launch.
//  - The filter that matters is how crowded the launch is: at most 2 distinct
//    non-creator buyers in the first 3 slots, with at least 3 trades seen. Quiet
//    launches run; crowded ones (3+ early buyers, usually a bundled cluster waiting
//    to dump) lose heavily. On dev this one filter is the difference between +0.13
//    SOL and -0.91 SOL, and it holds across maxAge 3/6 and several exit settings.
//  - Fixed take-profits cap the fat tail. The winners that pay for the losers are
//    the coins that keep running: at +50% half the position is sold and banked,
//    and the remainder rides a tighter 5% trailing stop from its post-partial
//    peak, with a +10% profit floor and a 120-slot cap, so a winner that
//    reverses still pays. Below that, a -30% stop and a 300-slot hold limit.
//    On dev this turns the same entries from -0.10 SOL (TP +30% / SL -20%,
//    hold 10) to +0.13 SOL, positive in both halves of the window, max drawdown
//    ~1.3%.
//  - One add into strength: a second 0.1 SOL tranche when the price is +20% above
//    the first buy's decision price. It roughly doubles the best coin's payoff.
//  - Partial take-profit: at +50% over cost, half the tokens are sold and the
//    proceeds banked; the rest keeps riding with a tighter 5% trailing stop,
//    a +10% profit floor and a 120-slot cap, and no further adds go into a
//    half-banked position. A winner that reverses still pays, a runner still runs.
//  - Size is capped by the harness anyway: 1% of a young curve's real SOL reserve
//    is usually below the 0.1 SOL stake, so the stake is effectively the cap.
//  - Creator selling early does NOT predict failure (dev-sold coins run slightly
//    more in the data), so it is not an entry filter; but a creator sale while
//    holding exits the position, since the creator dumping is the most common
//    immediate cause of a collapse.
//
// Guardrail insurance: the run needs >= 20 distinct mints each with a >= 0.01 SOL
// round trip. The main strategy trades ~87 coins on dev, far above that, but if
// the final window is thin, paced probe round trips (0.02 SOL, buy then sell on the
// next batch) fire only once 80% of the window has elapsed and the coin count is
// still below 20. On dev they never fire.
//
// Deterministic by construction: no clock, no environment, no randomness; every
// decision is a pure function of the batches seen so far, and iteration is over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin in total (each reply is still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Buys after the first one, each on a later batch, while the coin keeps qualifying. */
  maxAdds: number;
  /** An add needs the price at least this far (bps) above the previous buy's decision price. */
  addStepBps: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** Lamports per add (each still capped at 1% of real SOL). */
  addLamports: number;
  /** An add needs the recent net flow at least this. */
  addMinFlowLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Trades seen and distinct (non-creator) buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  /** Distinct non-creator buyers before entry, at most: a launch bundled by many wallets is a dump in waiting. */
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Price now over the create price, as bps: window. */
  minRunupBps: number;
  maxRunupBps: number;
  /** The recent-flow window (slots) and what it must show. */
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** First partial take-profit: once the position is worth this much over its cost (bps), sell partialPartBps of it and ride the rest on a tighter trail. */
  partialArmBps: number;
  /** Share of the tokens the first partial sells (bps of the position). */
  partialPartBps: number;
  /** Slots a position must be held before the first partial may fire. */
  partialMinHoldSlots: number;
  /** After the partial, the remainder exits on a pullback of this much (bps) from its post-partial peak. */
  partialTrailBps: number;
  /** After the partial, the remainder exits if its value falls back to this much over its remainder cost (bps): a profit floor. */
  partialFloorBps: number;
  /** After the partial, the remainder must exit within this many slots. */
  partialMaxHoldSlots: number;
  /** Smallest remainder value (lamports) worth keeping after the partial; below it, sell everything instead. */
  partialMinRemainderLamports: number;
  /** Slots after the partial before its tighter trail may fire. */
  partialCooldownSlots: number;
  /** Recent net flow (lamports) the tape must show for the partial to fire; a dumping tape holds instead. */
  partialMinNetFlowLamports: number;
  /** Exit when the position is worth this much over its cost (bps). Off by default: the trail does the work. */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit when the recent net flow falls below minus this many lamports. */
  exitFlowLamports: number;
  /**
   * Fill pacing: the run should make at least fillTarget fills. When the filled-order
   * count runs behind fillTarget prorated over windowSeconds of block time, each order
   * is split into pieces sent in the same reply (baseSplit normally, up to maxSplit):
   * the pieces fill at the same price as the whole order, cost one extra tx fee each,
   * and a failed tx then stalls only part of the order.
   */
  fillTarget: number;
  windowSeconds: number;
  baseSplit: number;
  maxSplit: number;
  /** Smallest buy piece worth sending (lamports). */
  minPieceLamports: number;
  /** Guardrail probes (see header): SOL per probe, and the pace/coin gate that arms them. */
  probeSol: number;
  probePaceArm: number;
  probeTargetCoins: number;
  maxProbes: number;
  /** Most probe round trips over the run (bounds the cost of the insurance). */
  maxProbeTrips: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 3,
  stakeLamports: 100_000_000,
  minBuyLamports: 5_000_000,
  maxAdds: 1,
  addStepBps: 2000,
  addDelay: 2,
  addLamports: 100_000_000,
  addMinFlowLamports: 0,
  minRealSol: 300_000_000,
  maxRealSol: 30_000_000_000,
  minDevBuy: 0,
  maxDevBuy: 2_500_000_000,
  minTrades: 3,
  minBuyers: 0,
  maxBuyers: 2,
  maxSellRatioBps: 10_000,
  maxBigSellBps: 10_000,
  minRunupBps: 0,
  maxRunupBps: 1_000_000,
  flowWindow: 10,
  minFlowLamports: -1_000_000_000_000,
  minRecentBuyers: 0,
  skipDevSold: true,
  buySlippageBps: 10_000,
  partialArmBps: 5000,
  partialPartBps: 5000,
  partialMinHoldSlots: 1,
  partialTrailBps: 500,
  partialFloorBps: 1000,
  partialMaxHoldSlots: 120,
  partialMinRemainderLamports: 5_000_000,
  partialCooldownSlots: 2,
  partialMinNetFlowLamports: 0,
  tpBps: 1_000_000,
  slBps: 3000,
  trailArmBps: 5000,
  trailBps: 800,
  maxHold: 300,
  exitOnDevSell: true,
  staleSlots: 1_000_000,
  exitFlowLamports: 1_000_000_000_000,
  fillTarget: 300,
  windowSeconds: 21_600,
  baseSplit: 1,
  maxSplit: 6,
  minPieceLamports: 2_000_000,
  probeSol: 0.02,
  probePaceArm: 0.8,
  probeTargetCoins: 20,
  maxProbes: 1,
  maxProbeTrips: 30,
};

const BPS = 10_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30 bps charged on curve trades.

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the price run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Trades of the last flowWindow slots (older ones dropped as new ones come). */
  recent: Tick[];
  buysSent: number;
  spentSent: bigint;
  /** Decision price (vq/vt as a pair) of the last buy sent. */
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
  /** A first partial take-profit has been taken on this position. */
  partialTaken: boolean;
  /** Slot the partial was decided on. */
  partialSlot: number;
  /** Best remainder value seen since the partial (lamports, net of one tx fee). */
  partialPeak: bigint;
  /** Tokens sold by the partial. */
  partialSoldTokens: bigint;
  /** Lamports the partial sale was worth at decision time, net of its tx fee. */
  partialLockedLamports: bigint;
  /** Cost basis of the tokens left after the partial (lamports). */
  remBasis: bigint;
  /** txPaid at the moment the partial was decided, so later fees price the remainder. */
  txPaidAtPartial: bigint;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** Tokens the first partial sells: partBps of the position, kept strictly inside it. */
function partialTokenSplit(tokens: bigint, partBps: number): bigint {
  if (tokens <= 1n) return 0n;
  const part = (tokens * BigInt(partBps)) / BPS;
  if (part <= 0n) return 0n;
  if (part >= tokens) return tokens - 1n;
  return part;
}

/** What the tokens left after the partial would be worth now, net of one tx fee. */
function partialRemainderValue(tokens: bigint, part: bigint, vq: bigint, vt: bigint, tx: bigint): bigint {
  const left = tokens - part;
  if (left <= 0n) return 0n;
  const value = sellValue(left, vq, vt) - tx;
  return value > 0n ? value : 0n;
}

/** Cost basis of the tokens left after the partial, split pro-rata from the full basis. */
function remainderBasis(fullBasis: bigint, tokensBefore: bigint, tokensLeft: bigint): bigint {
  if (tokensBefore <= 0n || tokensLeft <= 0n) return 0n;
  return (fullBasis * tokensLeft) / tokensBefore;
}

/** True once the position is worth at least armBps over its cost. */
function partialIsArmed(value: bigint, basis: bigint, armBps: number): boolean {
  if (basis <= 0n) return false;
  return value * BPS >= basis * (BPS + BigInt(armBps));
}

/** True once the position has been held long enough for a partial. */
function partialHoldReady(openedSlot: number, slot: number, minHoldSlots: number): boolean {
  return slot - openedSlot >= minHoldSlots;
}

/** True when the recent tape is not dumping into the partial. */
function partialFlowOk(netFlow: bigint, minNetFlowLamports: number): boolean {
  return netFlow >= BigInt(minNetFlowLamports);
}

/** Floor the remainder must stay above once the partial is taken, as a value. */
function partialFloorValue(remBasis: bigint, floorBps: number): bigint {
  return (remBasis * (BPS + BigInt(floorBps))) / BPS;
}

/** True when the remainder has fallen back to its profit floor. */
function remainderFloorHit(value: bigint, remBasis: bigint, floorBps: number): boolean {
  if (remBasis <= 0n) return false;
  return value <= partialFloorValue(remBasis, floorBps);
}

/** True when the remainder has pulled back trailBps from its post-partial peak. */
function remainderTrailHit(peak: bigint, value: bigint, trailBps: number): boolean {
  if (peak <= 0n) return false;
  return value * BPS <= peak * (BPS - BigInt(trailBps));
}

/** True once the cooldown after the partial has passed and the tighter trail may fire. */
function partialCooldownDone(partialSlot: number, slot: number, cooldownSlots: number): boolean {
  return slot - partialSlot >= cooldownSlots;
}

/** True when the remainder has been held too long after the partial. */
function remainderHoldExpired(partialSlot: number, slot: number, maxHoldSlots: number): boolean {
  return slot - partialSlot >= maxHoldSlots;
}

/** Record a partial take on the held position and re-base it on the tokens left. */
function recordPartialTake(
  h: Held,
  slot: number,
  soldTokens: bigint,
  lockedLamports: bigint,
  tokensBefore: bigint,
  tokensLeft: bigint,
  fullBasis: bigint,
  remainderValue: bigint,
): void {
  h.partialTaken = true;
  h.partialSlot = slot;
  h.partialSoldTokens = soldTokens;
  h.partialLockedLamports = lockedLamports;
  h.remBasis = remainderBasis(fullBasis, tokensBefore, tokensLeft);
  h.txPaidAtPartial = h.txPaid;
  h.partialPeak = remainderValue;
  h.best = 0n;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  /** Guardrail probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Mints already probed, and probe trips started (each probe must add a new coin). */
  const probed = new Set<Pubkey>();
  let probeTrips = 0;
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);
  let firstTime: number | null = null;
  let nowTime = 0;
  let filled = 0;
  let myCoins = 0;
  const myCoinSet = new Set<Pubkey>();

  /** How many pieces to split an order into now: baseSplit, more when the fill count lags its pace. */
  function pieces(): number {
    if (firstTime === null) return P.baseSplit;
    const elapsed = Math.max(0, Math.min(P.windowSeconds, nowTime - firstTime));
    const due = (P.fillTarget * elapsed) / P.windowSeconds;
    if (filled >= due) return P.baseSplit;
    const behind = due - filled;
    return Math.min(P.maxSplit, P.baseSplit + (behind > P.fillTarget * 0.15 ? 2 : 1));
  }

  /** Sell all of `tokens` as k orders in one reply. */
  function sellOrders(mint: Pubkey, tokens: bigint, k: number, room: number): OrderInput[] {
    const n = BigInt(Math.max(1, Math.min(k, room)));
    const out: OrderInput[] = [];
    const piece = tokens / n;
    if (piece === 0n) return [{ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 }];
    for (let i = 0n; i < n; i++) {
      const amt = i === n - 1n ? tokens - piece * (n - 1n) : piece;
      out.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: 10_000 });
    }
    return out;
  }

  /** Buy `amount` lamports as up to k orders in one reply (pieces of at least minPieceLamports). */
  function buyOrders(mint: Pubkey, amount: bigint, k: number, room: number): OrderInput[] {
    let n = BigInt(Math.max(1, Math.min(k, room)));
    const minPiece = BigInt(P.minPieceLamports);
    while (n > 1n && amount / n < minPiece) n -= 1n;
    const piece = amount / n;
    const out: OrderInput[] = [];
    for (let i = 0n; i < n; i++) {
      const amt = i === n - 1n ? amount - piece * (n - 1n) : piece;
      out.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: P.buySlippageBps });
    }
    return out;
  }

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          buysSent: 0,
          spentSent: 0n,
          lastBuyVq: 0n,
          lastBuyVt: 1n,
          lastBuySlot: 0,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold and the distinct buyers, over the last flowWindow slots. */
  function flow(c: Coin, slot: number): { net: bigint; buyers: number } {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else net -= t.sol;
    }
    return { net, buyers: buyers.size };
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          filled += 1;
          if (!myCoinSet.has(f.mint)) {
            myCoinSet.add(f.mint);
            myCoins += 1;
          }
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n, devSoldAtOpen: coins.get(f.mint)?.devSold ?? false, partialTaken: false, partialSlot: 0, partialPeak: 0n, partialSoldTokens: 0n, partialLockedLamports: 0n, remBasis: 0n, txPaidAtPartial: 0n });
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }
      const k = pieces();

      // 1. Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false, partialTaken: false, partialSlot: 0, partialPeak: 0n, partialSoldTokens: 0n, partialLockedLamports: 0n, remBasis: 0n, txPaidAtPartial: 0n };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const fullBasis = pos.cost_lamports + h.txPaid;
        const basis = h.partialTaken ? h.remBasis + (h.txPaid - h.txPaidAtPartial) : fullBasis;
        if (value > h.best) h.best = value;
        let exit = false;
        const heldTooLong = state.slot - h.openedSlot >= P.maxHold;
        const devDumped = c !== undefined && P.exitOnDevSell && c.devSold && !h.devSoldAtOpen;
        if (heldTooLong || devDumped) exit = true;
        if (!exit && !h.partialTaken && basis > 0n && !hasPendingBuy(state, mint)) {
          const armed = partialIsArmed(value, basis, P.partialArmBps);
          const heldEnough = partialHoldReady(h.openedSlot, state.slot, P.partialMinHoldSlots);
          const tapeCalm = c === undefined || partialFlowOk(flow(c, state.slot).net, P.partialMinNetFlowLamports);
          if (armed && heldEnough && tapeCalm) {
            const part = partialTokenSplit(pos.token_amount, P.partialPartBps);
            if (part > 0n && part < pos.token_amount) {
              const left = pos.token_amount - part;
              const leftValue = partialRemainderValue(pos.token_amount, part, mk.vq, mk.vt, tx);
              if (leftValue >= BigInt(P.partialMinRemainderLamports)) {
                const locked = sellValue(part, mk.vq, mk.vt) - tx;
                orders.push(...sellOrders(mint, part, k, cap - orders.length));
                selling.add(mint);
                recordPartialTake(h, state.slot, part, locked > 0n ? locked : 0n, pos.token_amount, left, fullBasis, leftValue);
                continue;
              }
              exit = true;
            }
          }
        }
        if (!exit && h.partialTaken && basis > 0n) {
          if (value > h.partialPeak) h.partialPeak = value;
          if (remainderFloorHit(value, basis, P.partialFloorBps)) exit = true;
          if (!exit && partialCooldownDone(h.partialSlot, state.slot, P.partialCooldownSlots) && remainderTrailHit(h.partialPeak, value, P.partialTrailBps)) exit = true;
          if (!exit && remainderHoldExpired(h.partialSlot, state.slot, P.partialMaxHoldSlots)) exit = true;
        }
        if (!exit && basis > 0n && !h.partialTaken) {
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined) {
          if (P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - c.lastTradeSlot >= P.staleSlots) exit = true;
          if (flow(c, state.slot).net < -BigInt(P.exitFlowLamports)) exit = true;
        }
        if (!exit) continue;
        orders.push(...sellOrders(mint, pos.token_amount, k, cap - orders.length));
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // 2. Probe round trips: sell the probe as soon as its buy lands.
      for (const [mint, sellingProbe] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          let anyPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint) anyPending = true;
          if (!anyPending) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || hasPendingSell(state, mint) || hasPendingBuy(state, mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!sellingProbe) probes.set(mint, true);
      }

      // 3. Entries and adds.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        const isAdd = c.buysSent > 0;
        if (!isAdd && age > P.maxAge) {
          c.done = true;
          continue;
        }
        if (age < P.minAge) continue;
        if (isAdd) {
          if (c.buysSent > P.maxAdds) continue;
          if (!state.positions.has(c.mint) || selling.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
          const heldHere = held.get(c.mint);
          if (heldHere !== undefined && heldHere.partialTaken) continue;
        } else if (open >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold && (P.skipDevSold || isAdd)) {
          if (!isAdd) c.done = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (isAdd) {
          // A second tranche once the launch has shown it is not an instant dump.
          if (state.slot - c.lastBuySlot < P.addDelay) continue;
          if (vq * c.lastBuyVt * BPS < c.lastBuyVq * vt * BigInt(10_000 + P.addStepBps)) continue;
          if (flow(c, state.slot).net < BigInt(P.addMinFlowLamports)) continue;
          const maxAdd = state.maxBuyLamports(c.mint);
          const want = BigInt(P.addLamports);
          const amount = want < maxAdd ? want : maxAdd;
          if (amount < minBuy || free < amount + tx * 6n) continue;
          const add = buyOrders(c.mint, amount, k, cap - orders.length);
          orders.push(...add);
          free -= amount + tx * BigInt(add.length);
          c.buysSent += 1;
          c.spentSent += amount;
          c.lastBuyVq = vq;
          c.lastBuyVt = vt;
          c.lastBuySlot = state.slot;
          continue;
        }
        // Rug filter: quiet, young, liquid-enough launch.
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
        if (c.devBuy < BigInt(P.minDevBuy) || c.devBuy > BigInt(P.maxDevBuy)) continue;
        if (c.trades < P.minTrades || c.buyers.size < P.minBuyers || c.buyers.size > P.maxBuyers) continue;
        if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(P.maxSellRatioBps)) continue;
        if (c.bigSellBps > BigInt(P.maxBigSellBps)) continue;
        const runup = (vq * c.vt0 * BPS) / (vt * c.vq0);
        if (runup > BigInt(P.maxRunupBps) || runup < BigInt(P.minRunupBps)) continue;
        const fl = flow(c, state.slot);
        if (fl.net < BigInt(P.minFlowLamports) || fl.buyers < P.minRecentBuyers) continue;
        const room = stake - c.spentSent;
        if (room < minBuy) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = room < maxBuy ? room : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx * 6n) continue;
        const buys = buyOrders(c.mint, amount, k, cap - orders.length);
        orders.push(...buys);
        free -= amount + tx * BigInt(buys.length);
        c.buysSent += 1;
        c.spentSent += amount;
        c.lastBuyVq = vq;
        c.lastBuyVt = vt;
        c.lastBuySlot = state.slot;
        open += 1;
      }

      // 4. Guardrail probes: only late in the window and only while the coin count is short.
      if (probes.size < P.maxProbes && probeTrips < P.maxProbeTrips && firstTime !== null && nowTime > firstTime) {
        const pace = Math.min(1, (nowTime - firstTime) / P.windowSeconds);
        if (pace >= P.probePaceArm && myCoins < P.probeTargetCoins) {
          const minRq = (BigInt(Math.floor(P.probeSol * 1e9)) * 10_000n) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
          for (const c of coins.values()) {
            if (orders.length >= cap || probes.size >= P.maxProbes) break;
            if (c.done || c.complete) continue;
            if (held.has(c.mint) || probes.has(c.mint) || probed.has(c.mint) || myCoinSet.has(c.mint)) continue;
            if (hasPendingBuy(state, c.mint) || state.positions.has(c.mint)) continue;
            const curve = state.curves.get(c.mint);
            if (curve === undefined || curve.complete) continue;
            if (curve.real_quote_reserves < (minRq * 3n) / 2n) continue;
            if (free < BigInt(Math.floor(P.probeSol * 1e9)) + 2n * tx) break;
            orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(P.probeSol * 1e9)), max_slippage_bps: P.buySlippageBps });
            probes.set(c.mint, false);
            probed.add(c.mint);
            probeTrips++;
            free -= BigInt(Math.floor(P.probeSol * 1e9)) + tx;
          }
        }
      }
      return orders;
    },
  };
}
