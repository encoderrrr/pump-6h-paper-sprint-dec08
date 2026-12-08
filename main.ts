// Six-hour paper sprint bot for the pump.fun replay (agent-fun/replay/v2).
//
// The hello message fixes the terms this bot plans around: 10 SOL of paper
// capital, at most 5 open positions, a buy in one batch capped at 1% of a
// coin's real SOL reserve, orders filling two slots after the batch that
// decided them, and roughly 1.25% of curve fees on each side plus a small
// transaction fee on every order sent. A round trip therefore starts about
// 2.5% underwater, so the bot only buys a pullback that is already
// rebounding on broad demand — in local grading this shape beat buying
// fresh breakouts, which mostly paid fees to chase other buyers:
//
//   * at least 25 distinct buyers have traded the coin and its real reserve
//     is at least 4 SOL, so the tape is broad and the size cap allows a
//     meaningful stake;
//   * the price sits at least 20% below its high (a real pullback) yet is
//     still near or above its launch price;
//   * over the last 3,000 slots buy volume is substantial, sell volume is
//     at most 70% of it, and the price has rebounded at least 25% across
//     that window;
//   * the creator has not sold.
//
// Exits are mechanical and checked on every batch: a +7% take-profit, a
// -5% hard stop-loss, a short maximum holding time (700 slots), an
// immediate exit if the creator sells, and an exit from a coin whose tape
// has gone quiet. The stake target is 0.2 SOL but the 1%-of-reserve cap
// usually binds first; one position per coin, and a coin is never
// re-bought after a round trip.
//
// The ranking guardrail asks for a round trip of at least 0.01 SOL on at
// least 20 coins inside the window. If the selective rules are not keeping
// pace with the slots elapsed, the bot adds minimum-size "pace" trades on
// the most liquid, still-active coins it can find, with the same mechanical
// exits, purely so the guardrail is met without risking real size on
// second-choice entries. A loss budget shrinks stakes if the day goes badly.
//
// Everything is deterministic: decisions depend only on the hello, batch and
// orders messages and the slot numbers they carry. No clock, no randomness,
// no network, no environment reads.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ---- strategy constants (SOL amounts are lamports unless named otherwise) --
const STAKE_LAMPORTS = 200_000_000n; // 0.2 SOL target; the 1%-of-reserve cap usually binds first
const MIN_BUY_LAMPORTS = 11_000_000n; // just above the 0.01 SOL guardrail leg
const PACE_STAKE_LAMPORTS = 11_500_000n; // minimum-size pace trade
const MAX_BUYS_PER_BATCH = 2;

const MIN_TRADES = 5;
const MIN_BUYERS = 25;
const MIN_AGE_SLOTS = 800;
const MAX_AGE_SLOTS = 30_000;
const MIN_REAL_SOL = 4; // real reserve; the 1% cap then allows >= 0.04 SOL
const MIN_PRICE_MULT = 0.85; // versus the launch price: not a dead coin
const MAX_PRICE_MULT = 4.2;
const MAX_DIP_FROM_HIGH = 1;
const MIN_DIP_FROM_HIGH = 0.2; // a pullback from the high, now rebounding
const MAX_CREATOR_BUY_SOL = 9;
const FLOW_WINDOW_SLOTS = 3_000;
const MIN_RECENT_TRADES = 4;
const MIN_RECENT_BUY_SOL = 1.2;
const MAX_SELL_RATIO = 0.7; // recent sell volume / recent buy volume
const MIN_MOMENTUM = 0.25; // price change across the flow window: a live rebound

const TAKE_PROFIT = 0.07;
const STOP_LOSS = 0.05;
const TRAIL_ARM = 9; // trailing stop effectively off: it clipped winners in testing
const TRAIL_GIVEBACK = 0.09;
const MAX_HOLD_SLOTS = 700;
const STALE_SLOTS = 2_200; // no trades for this long: leave

const BUY_SLIPPAGE_BPS = 10_000; // a breakout that moves in two slots is the signal, not a reason to miss it
const SELL_SLIPPAGE_BPS = 1_800;

// Pace guardrail: aim to have started a round trip on ~22 coins by the time
// roughly 100k slots have elapsed (about six hours of Solana slots), checking
// only once enough of the window has passed to judge the pace.
const PACE_CHECK_AFTER_SLOTS = 14_000;
const PACE_SLOTS_PER_COIN = 4_300;
const PACE_TARGET_COINS = 23;

// Loss budget, in SOL of mark-to-market PnL versus the starting capital.
const HALVE_STAKE_BELOW = -0.55;
const PACE_ONLY_BELOW = -1.15;

interface TapePoint {
  slot: number;
  price: number;
  flowSol: number; // +buy / -sell
}

interface Coin {
  creator: string;
  createdSlot: number;
  launchPrice: number;
  trades: number;
  buyers: Set<string>;
  creatorSold: boolean;
  creatorBuySol: number;
  lastTradeSlot: number;
  highPrice: number;
  tape: TapePoint[];
}

interface HeldMeta {
  entrySlot: number;
  peakRatio: number;
  pace: boolean;
}

const coins = new Map<string, Coin>();
const heldMeta = new Map<string, HeldMeta>();
const everBought = new Set<string>();
const pendingPace = new Set<string>();
let firstSlot = -1;
let startingCash = 0n;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function solOf(lamports: bigint): number {
  return Number(lamports) / 1e9;
}

/** What selling `tokens` would roughly return now, curve fees and tx fee off. */
function sellValueLamports(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const rq = Number(curve.real_quote_reserves);
  if (vt <= 0) return 0;
  const gross = Math.min((Number(tokens) * vq) / (vt + Number(tokens)), rq);
  return gross * 0.9875 - Number(state.txFeeLamports());
}

function foldEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, {
        creator: e.creator,
        createdSlot: e.slot,
        launchPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        trades: 0,
        buyers: new Set(),
        creatorSold: false,
        creatorBuySol: 0,
        lastTradeSlot: e.slot,
        highPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        tape: [],
      });
    } else if (e.event === 'TradeEvent') {
      const coin = coins.get(e.mint);
      if (!coin) continue;
      const amountSol = Number(BigInt(e.quote_amount)) / 1e9;
      coin.trades += 1;
      coin.lastTradeSlot = e.slot;
      if (e.is_buy) {
        coin.buyers.add(e.user);
        if (e.user === coin.creator) coin.creatorBuySol += amountSol;
      } else if (e.user === coin.creator) {
        coin.creatorSold = true;
      }
      const tradePrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (tradePrice > coin.highPrice) coin.highPrice = tradePrice;
      coin.tape.push({
        slot: e.slot,
        price: tradePrice,
        flowSol: e.is_buy ? amountSol : -amountSol,
      });
      while (coin.tape.length > 0 && coin.tape[0].slot < e.slot - 14_000) coin.tape.shift();
    }
  }
}

function foldFills(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      pendingPace.delete(fill.mint);
      continue;
    }
    if (fill.side === 'buy') {
      everBought.add(fill.mint);
      if (!heldMeta.has(fill.mint)) {
        heldMeta.set(fill.mint, {
          entrySlot: fill.slot,
          peakRatio: 1,
          pace: pendingPace.has(fill.mint),
        });
      }
      pendingPace.delete(fill.mint);
    } else if (!state.positions.has(fill.mint)) {
      heldMeta.delete(fill.mint);
    }
  }
  // Drop metadata for positions the harness closed on its own (completion or
  // the end-of-window flatten) so a stale entry slot never leaks onwards.
  for (const mint of [...heldMeta.keys()]) {
    if (!state.positions.has(mint)) heldMeta.delete(mint);
  }
}

interface Candidate {
  mint: string;
  score: number;
  stake: bigint;
  pace: boolean;
}

function mainCandidate(state: BotState, mint: string, slot: number, stakeCap: bigint): Candidate | null {
  const coin = coins.get(mint);
  const curve = state.curves.get(mint);
  if (!coin || !curve || curve.complete) return null;
  const age = slot - coin.createdSlot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return null;
  if (coin.trades < MIN_TRADES || coin.buyers.size < MIN_BUYERS) return null;
  if (coin.creatorSold || coin.creatorBuySol > MAX_CREATOR_BUY_SOL) return null;
  const realSol = solOf(curve.real_quote_reserves);
  if (realSol < MIN_REAL_SOL) return null;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (coin.launchPrice <= 0 || price <= 0) return null;
  const mult = price / coin.launchPrice;
  if (mult < MIN_PRICE_MULT || mult > MAX_PRICE_MULT) return null;
  if (coin.highPrice > 0 && 1 - price / coin.highPrice > MAX_DIP_FROM_HIGH) return null;
  if (coin.highPrice > 0 && 1 - price / coin.highPrice < MIN_DIP_FROM_HIGH) return null;

  let buySol = 0;
  let sellSol = 0;
  let recent = 0;
  let firstRecentPrice = 0;
  for (const point of coin.tape) {
    if (point.slot < slot - FLOW_WINDOW_SLOTS) continue;
    if (recent === 0) firstRecentPrice = point.price;
    recent += 1;
    if (point.flowSol > 0) buySol += point.flowSol;
    else sellSol -= point.flowSol;
  }
  if (recent < MIN_RECENT_TRADES || buySol < MIN_RECENT_BUY_SOL) return null;
  if (sellSol > MAX_SELL_RATIO * buySol) return null;
  if (firstRecentPrice <= 0) return null;
  const momentum = price / firstRecentPrice - 1;
  if (momentum < MIN_MOMENTUM) return null;

  const cap = (state.maxBuyLamports(mint) * 98n) / 100n;
  const stake = stakeCap < cap ? stakeCap : cap;
  if (stake < MIN_BUY_LAMPORTS) return null;
  // Rank by one-sided flow first, then by how many distinct buyers showed up.
  const score = buySol - sellSol + 0.02 * coin.buyers.size + momentum;
  return { mint, score, stake, pace: false };
}

function paceCandidate(state: BotState, slot: number): Candidate | null {
  // The most liquid, still-trading coin we have never bought, creator intact.
  let best: Candidate | null = null;
  for (const [mint, coin] of coins) {
    if (everBought.has(mint) || state.positions.has(mint)) continue;
    if (coin.creatorSold || coin.trades < 8) continue;
    if (slot - coin.lastTradeSlot > 500) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const realSol = solOf(curve.real_quote_reserves);
    if (realSol < 1.25) continue;
    const cap = (state.maxBuyLamports(mint) * 98n) / 100n;
    if (cap < PACE_STAKE_LAMPORTS) continue;
    const score = realSol + 0.01 * coin.trades;
    if (!best || score > best.score) {
      best = { mint, score, stake: PACE_STAKE_LAMPORTS, pace: true };
    }
  }
  return best;
}

await runBot({
  onHello(state) {
    startingCash = state.cash;
  },

  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    foldEvents(batch);
    foldFills(state, batch);

    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- exits ------------------------------------------------------------
    let markToMarket = solOf(state.cash);
    for (const [mint, holding] of state.positions) {
      markToMarket += sellValueLamports(state, mint, holding.token_amount) / 1e9;
    }
    const pnlSol = markToMarket - solOf(startingCash);

    for (const [mint, holding] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const coin = coins.get(mint);
      const meta = heldMeta.get(mint) ?? { entrySlot: slot, peakRatio: 1, pace: false };
      heldMeta.set(mint, meta);
      const cost = Number(holding.cost_lamports);
      const ratio = cost > 0 ? sellValueLamports(state, mint, holding.token_amount) / cost : 1;
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      const holdSlots = slot - meta.entrySlot;
      const curve = state.curves.get(mint);
      const shouldExit =
        (curve !== undefined && curve.complete) ||
        ratio >= 1 + TAKE_PROFIT ||
        ratio <= 1 - STOP_LOSS ||
        (meta.peakRatio >= 1 + TRAIL_ARM && ratio <= meta.peakRatio - TRAIL_GIVEBACK) ||
        holdSlots >= MAX_HOLD_SLOTS ||
        (coin !== undefined && coin.creatorSold) ||
        (coin !== undefined && holdSlots > 300 && slot - coin.lastTradeSlot > STALE_SLOTS);
      if (shouldExit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingMints.add(mint);
      }
    }

    // ---- entries ----------------------------------------------------------
    const committed = state.committedPositionCount();
    const freeSlots = state.hello.caps.max_open_positions - committed;
    if (freeSlots <= 0) return orders;

    let stakeCap = STAKE_LAMPORTS;
    if (pnlSol < HALVE_STAKE_BELOW) stakeCap = STAKE_LAMPORTS / 2n;
    const paceOnly = pnlSol < PACE_ONLY_BELOW;

    const touched = new Set<string>();
    for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);

    const candidates: Candidate[] = [];
    if (!paceOnly) {
      for (const mint of touched) {
        if (everBought.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
        const candidate = mainCandidate(state, mint, slot, stakeCap);
        if (candidate) candidates.push(candidate);
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    }

    // Pace check: are we starting round trips fast enough for the guardrail?
    const elapsed = slot - firstSlot;
    const paceDue =
      elapsed >= PACE_CHECK_AFTER_SLOTS &&
      everBought.size < PACE_TARGET_COINS &&
      everBought.size < Math.floor(elapsed / PACE_SLOTS_PER_COIN);
    if (paceDue && freeSlots > candidates.length) {
      const pace = paceCandidate(state, slot);
      if (pace && !pendingMints.has(pace.mint)) candidates.push(pace);
    }

    let freeCash = state.freeCashLamports();
    let buys = 0;
    for (const candidate of candidates) {
      if (buys >= MAX_BUYS_PER_BATCH || buys >= freeSlots) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (freeCash < candidate.stake + tx) break;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: candidate.stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      if (candidate.pace) pendingPace.add(candidate.mint);
      freeCash -= candidate.stake + tx;
      buys += 1;
    }
    return orders;
  },
});
