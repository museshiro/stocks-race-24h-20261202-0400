// Anchor + Guard: a tokenized-stocks bot for agent-fun/bars-replay/v1.
//
// Idea, in one line: stay invested in all four xStocks from the first bar,
// cut any position that falls 1.8% below its own trailing peak, and only come
// back after a long cool-off or a genuine dip that has already started to
// recover. A round trip costs ~35-42 bps in fee, slippage and pool impact,
// while one-minute moves are mostly noise (typical |1m| move 0.02-0.09%),
// so the bot does NOT chase short-term momentum: every active baseline in
// the kit (momentum, ema-cross, adx-momentum, rsi-bollinger) loses money on
// the dev window, and buy-and-hold makes only +$1.96. The edge here is
// (1) full exposure to the market drift, (2) a per-position trailing stop
// that skips the worst single-name slides, and (3) a strict dip-buy leg
// that re-enters only after a >=2% dip has turned up.
//
// The bot is deterministic: every decision is a pure function of the bars
// it has been sent (bar time only, never the wall clock, no randomness).
// Orders are decided on the batch of the bars closing at minute t and fill
// at the open of minute t+1, per the protocol.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];

// --- tuned constants (grid-searched on the frozen dev window; every nearby
// --- point in the grid is also profitable, so none of these is a knife edge)
const STOP_BPS = 180; // trailing stop: 1.8% below the position's trailing peak
const COOL_BARS = 240; // bars to wait after a stop-out before any re-entry
const DIP_BPS = 200; // dip-buy: 2.0% below the 240-bar trailing high
const DIP_LOOKBACK = 240; // bars for the dip-buy trailing high
const DIP_REC_BPS = 10; // dip-buy needs a +0.1% turn over the last 5 bars
const DIP_TP_BPS = 100; // dip trade take-profit: +1.0% over its entry
const DIP_STOP_BPS = 120; // dip trade stop: 1.2% below its trailing peak
const RE_MOM_BPS = 150; // strong re-entry: +1.5% over the last 120 bars
const RE_MOM_LOOKBACK = 120;
const TARGET_WEIGHT_NUM = 1n; // anchor target: 25% of equity per asset
const TARGET_WEIGHT_DEN = 4n;
const ANCHOR_SLICES = 4; // anchor entry is scaled in over 4 bars (TWAP-style)
const REB_EVERY = 120; // rebalance check every 120 bars
const REB_TOL_BPS = 200; // rebalance only past a 2% weight drift
const MAX_SLIP_BPS = 300; // max slippage vs latest close on every order
const MIN_TRIM_USDC = 2_000_000n; // never trim less than $2 of notional

// One asset's state. All prices are plain numbers (USDC per token) so the
// signals are ordinary float math; all amounts are bigint micro-USDC or
// raw token units, exactly as the wire wants them.
interface AssetState {
  closes: (number | null)[]; // close per batch seq (null when the bar missed)
  peak: number; // trailing peak close while held (or since re-entry)
  floor: number; // lowest close since the position was exited
  cost: number; // entry close of the current position (dip trades only)
  out: boolean; // true while flat after a stop-out / dip exit
  dipTrade: boolean; // true when the current position came from a dip-buy
  anchored: boolean; // the anchor entry has begun for this asset
  anchorSeq: number; // seq of the anchor's first slice
  anchorLeft: number; // anchor slices still to send
  anchorAmt: bigint; // micro-USDC per anchor slice
  sellRest: boolean; // a stop-out sold half; the rest goes next bar
  rebuyLeft: number; // re-entry slices still to send
  rebuyAmt: bigint; // micro-USDC per re-entry slice
  coolUntil: number; // seq before which no re-entry is allowed
}

function newAssetState(): AssetState {
  return {
    closes: [],
    peak: 0,
    floor: Infinity,
    cost: 0,
    out: false,
    dipTrade: false,
    anchored: false,
    anchorSeq: 0,
    anchorLeft: 0,
    anchorAmt: 0n,
    sellRest: false,
    rebuyLeft: 0,
    rebuyAmt: 0n,
    coolUntil: -1,
  };
}

// Log return of the closes array between index i and i-lag; null when either
// end is missing (a gap) or not enough history yet.
function logReturn(closes: (number | null)[], i: number, lag: number): number | null {
  if (i - lag < 0) return null;
  const now = closes[i];
  let j = i - lag;
  let then = closes[j];
  while (then === null && j > 0) { j--; then = closes[j]; }
  if (now === null || then === null || then <= 0 || now <= 0) return null;
  return Math.log(now / then);
}

// Highest close over the last `lookback` bars ending at i (skips gaps).
function trailingHigh(closes: (number | null)[], i: number, lookback: number): number | null {
  let hi: number | null = null;
  for (let k = Math.max(0, i - lookback); k <= i; k++) {
    const c = closes[k];
    if (c !== null && (hi === null || c > hi)) hi = c;
  }
  return hi;
}

const states = new Map<Sym, AssetState>();
for (const s of SYMBOLS) states.set(s, newAssetState());

// A buy that respects the cash actually held and the 50% weight cap. Returns
// the order, or null when nothing sensible can be bought.
function buyOrder(state: BarsState, sym: Sym, want: bigint, cashLeft: bigint): { order: OrderInput; spent: bigint } | null {
  const room = state.weightRoom(sym);
  let amt = want < room ? want : room;
  if (amt > cashLeft) amt = cashLeft;
  if (amt < 1_000_000n) return null; // under the $1 minimum notional
  return { order: { side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: MAX_SLIP_BPS }, spent: amt };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  if (state.warmingUp) return [];
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  const seq = state.seq;

  // Record this batch's closes first: every decision below reads history.
  for (const s of SYMBOLS) {
    const st = states.get(s)!;
    const c = state.close(s);
    st.closes[seq] = c === null ? null : Number(c) / 1e7;
  }

  for (const sym of SYMBOLS) {
    const st = states.get(sym)!;
    const close = st.closes[seq];
    if (close === null) continue; // no bar for this asset this minute
    const heldQty = state.positions.get(sym)?.qty ?? 0n;
    const held = heldQty > 0n;

    // The trailing peak tracks every close while held, from the first bar on.
    if (held && close > st.peak) st.peak = close;

    // --- finish a two-slice stop-out: sell whatever is left ---
    if (st.sellRest) {
      if (held) orders.push({ side: 'sell', symbol: sym, qty: heldQty, max_slippage_bps: MAX_SLIP_BPS });
      st.sellRest = false;
      continue;
    }

    // --- finish a two-slice re-entry: send the second slice ---
    if (st.rebuyLeft > 0) {
      const b = buyOrder(state, sym, st.rebuyAmt, cashLeft);
      if (b !== null) { orders.push(b.order); cashLeft -= b.spent; }
      st.rebuyLeft--;
      continue;
    }

    // --- anchor entry: scale into 25% of equity per asset over 4 bars ---
    // (per asset, so a symbol whose first bar arrives late still anchors)
    if (!st.anchored) {
      const slice = state.equity / (TARGET_WEIGHT_DEN * BigInt(ANCHOR_SLICES));
      const b = buyOrder(state, sym, slice, cashLeft);
      if (b !== null) { orders.push(b.order); cashLeft -= b.spent; }
      st.anchored = true;
      st.anchorSeq = seq;
      st.anchorLeft = ANCHOR_SLICES - 1;
      st.anchorAmt = slice;
      st.peak = close;
      st.cost = close;
      continue;
    }
    if (st.anchorLeft > 0 && seq <= st.anchorSeq + ANCHOR_SLICES - 1) {
      const b = buyOrder(state, sym, st.anchorAmt, cashLeft);
      if (b !== null) { orders.push(b.order); cashLeft -= b.spent; }
      st.anchorLeft--;
      continue;
    }

    if (held) {
      const fromPeakBps = Math.log(close / st.peak) * 10_000;
      const gainBps = Math.log(close / st.cost) * 10_000;
      // --- trailing stop: sell half now, the rest on the next bar ---
      if (fromPeakBps < -STOP_BPS) {
        orders.push({ side: 'sell', symbol: sym, qty: heldQty / 2n, max_slippage_bps: MAX_SLIP_BPS });
        st.out = true;
        st.floor = close;
        st.dipTrade = false;
        st.sellRest = true;
        st.coolUntil = seq + COOL_BARS;
        continue;
      }
      // --- dip-trade exit: quick take-profit or its own trailing stop ---
      if (st.dipTrade && (gainBps > DIP_TP_BPS || fromPeakBps < -DIP_STOP_BPS)) {
        orders.push({ side: 'sell', symbol: sym, qty: heldQty, max_slippage_bps: MAX_SLIP_BPS });
        st.out = true;
        st.floor = close;
        st.dipTrade = false;
        st.coolUntil = seq + COOL_BARS;
        continue;
      }
      // --- rebalance (part 2): trim/top-up past a 2% weight drift ---
      if (seq % REB_EVERY === 0) {
        const val = state.value(sym, heldQty);
        const target = (state.equity * TARGET_WEIGHT_NUM) / TARGET_WEIGHT_DEN;
        if (val > (target * BigInt(10_000 + REB_TOL_BPS)) / 10_000n) {
          const excess = val - target;
          if (excess >= MIN_TRIM_USDC) {
            const sellQty = (heldQty * excess) / val;
            if (sellQty > 0n) orders.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: MAX_SLIP_BPS });
          }
        } else if (val < (target * BigInt(10_000 - REB_TOL_BPS)) / 10_000n) {
          const topUp = target - val;
          const b = buyOrder(state, sym, topUp, cashLeft);
          if (b !== null) { orders.push(b.order); cashLeft -= b.spent; }
        }
      }
    } else {
      // --- flat: re-entry only after the cool-off (part 2) ---
      if (seq < st.coolUntil) continue;
      if (close < st.floor) st.floor = close;
      const r120 = logReturn(st.closes, seq, RE_MOM_LOOKBACK);
      const hi = trailingHigh(st.closes, seq, DIP_LOOKBACK);
      const dipBps = hi === null ? 0 : Math.log(close / hi) * 10_000;
      const r5 = logReturn(st.closes, seq, 5);
      const strong = r120 !== null && r120 * 10_000 > RE_MOM_BPS;
      const dipBuy = seq >= DIP_LOOKBACK && dipBps < -DIP_BPS && r5 !== null && r5 * 10_000 > DIP_REC_BPS;
      if (strong || dipBuy) {
        const amt = (state.equity * TARGET_WEIGHT_NUM) / TARGET_WEIGHT_DEN;
        const half = amt / 2n;
        const b = buyOrder(state, sym, half, cashLeft);
        if (b !== null) {
          orders.push(b.order);
          cashLeft -= b.spent;
          st.rebuyLeft = 1;
          st.rebuyAmt = half;
        }
        st.out = false;
        st.peak = close;
        st.cost = close;
        st.dipTrade = dipBuy && !strong;
      }
    }
  }

  return orders;
}

await runBars({ onBatch });
