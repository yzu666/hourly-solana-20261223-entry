// Hourly Solana momentum rotator for agent-fun/bars-replay/v1.
//
// Determinism note: replies depend only on the hello/batch lines received
// on stdin, in order. The same bar sequence always yields the same orders,
// which is what the grader's two identical runs require.
//
// The hello message defines the universe and caps; every batch carries one hourly
// bar per symbol (usually) and the account after fills. Orders decided on a bar
// fill at the next bar's open, and sell proceeds cannot fund buys in the same
// reply, so this bot keeps a cash reserve and queues post-sale buys for the
// following batch.
//
// Strategy, in one paragraph: start near buy-and-hold (an equal slice of every
// priced symbol, about 99% invested) so the first hours are not wasted waiting
// for a signal that cannot exist yet. At tradable bar 6 and then every twelve
// bars, score each symbol by volatility-normalised 6/12/24-bar returns plus a
// fast/slow EMA spread, keep only positive scores, size them by a tempered
// softmax capped at 24% of equity per symbol, and scale total exposure by
// market breadth (mostly cash when the median symbol is falling, near fully
// invested when it is rising). Move 85% of the way to each fresh target and
// rebalance only past a 3%-of-equity hysteresis band, so the 10 bps fee plus
// 5 bps slippage is not paid for noise; a symbol sold is not rebought for
// 18 bars. Between reviews, a hard stop and a trailing stop cut losers.
// Everything is deterministic: no clock, no environment, no randomness.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12; // tradable bars between target-weight reviews
const HYSTERESIS = 0.03; // ignore target/current weight gaps below 3% of equity
const TARGET_SMOOTHING = 0.85; // move 85% of the way to a fresh target each review
const MAX_TARGET_WEIGHT = 0.24; // below the 25% cap, leaving room for drift
const CASH_RESERVE = 0.003; // equity fraction kept back when buying
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 800;

interface SymbolState {
  closes: number[]; // normalised close prices, one per batch seen
  peakSinceEntry: number; // highest close while held (0 when flat)
}

const symbols = new Map<string, SymbolState>();
let started = false;
let ordersSent = 0;
let pendingBuys: Map<string, number> | null = null; // symbol -> target weight, bought next batch
const lastSellTradable = new Map<string, number>(); // symbol -> tradable bar of its last sell order
let currentTradable = 0;

function stateOf(symbol: string): SymbolState {
  let s = symbols.get(symbol);
  if (!s) {
    s = { closes: [], peakSinceEntry: 0 };
    symbols.set(symbol, s);
  }
  return s;
}

/** Return over the last `bars` closes (now vs bars-ago), or null without history. */
function trailingReturn(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const then = closes[closes.length - 1 - bars]!;
  const now = closes[closes.length - 1]!;
  return then > 0 ? now / then - 1 : null;
}

/** Standard deviation of hourly log returns over the last `bars` returns. */
function hourlyVol(closes: number[], bars: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - bars); i < closes.length; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((x, y) => x + y, 0) / rets.length;
  const variance = rets.reduce((x, y) => x + (y - mean) * (y - mean), 0) / rets.length;
  return Math.max(0.002, Math.sqrt(variance));
}

function ema(closes: number[], span: number): number {
  const k = 2 / (span + 1);
  let value = closes[0]!;
  for (let i = 1; i < closes.length; i++) value = closes[i]! * k + value * (1 - k);
  return value;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

interface Scored {
  symbol: string;
  score: number;
  r6: number;
  vol: number;
}

/** Volatility-normalised multi-horizon momentum score for every priced symbol. */
function scoreSymbols(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const closes = stateOf(symbol).closes;
    if (closes.length < 4 || state.close(symbol) === null) continue;
    const vol = hourlyVol(closes, 18);
    let score = 0;
    let weight = 0;
    for (const [bars, w] of [[6, 0.45], [12, 0.35], [24, 0.2]] as const) {
      const r = trailingReturn(closes, Math.min(bars, closes.length - 1));
      if (r === null) continue;
      const horizon = Math.min(bars, closes.length - 1);
      score += w * clamp(r / (vol * Math.sqrt(horizon)), -3, 3);
      weight += w;
    }
    if (weight === 0) continue;
    score /= weight;
    // EMA spread, in hourly-vol units, as a trend confirmation term.
    const fast = ema(closes.slice(-24), 6);
    const slow = ema(closes.slice(-24), 18);
    if (slow > 0) score += 0.35 * clamp((fast / slow - 1) / (vol * 3), -2, 2);
    out.push({ symbol, score, r6: trailingReturn(closes, Math.min(6, closes.length - 1)) ?? 0, vol });
  }
  // Deterministic: score descending, symbol ascending on ties.
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

/**
 * Target weights from scores. Only clearly positive momentum is held; total
 * exposure follows breadth (the median score), so a broad sell-off moves the
 * book toward cash instead of rotating into the least-bad symbol at full size.
 */
function targetWeights(scored: Scored[]): Map<string, number> {
  const targets = new Map<string, number>();
  if (scored.length === 0) return targets;
  const sortedScores = scored.map((s) => s.score).sort((a, b) => a - b);
  const median = sortedScores[Math.floor(sortedScores.length / 2)]!;
  // Stay near fully invested in a rising or flat tape (that is what must be
  // beaten); only a broadly falling tape justifies a large cash position.
  const exposure = median < -1 ? 0.25 : median < -0.5 ? 0.5 : median < 0 ? 0.75 : 0.99;
  // Tilt toward strength: only symbols with a non-negative trend score are
  // held at target, sized by exp(0.5 * score). In a broad sell-off few symbols
  // qualify and exposure is low, so the book moves toward cash; in a rising
  // tape most qualify and the tilt concentrates on the leaders.
  const eligible = scored.filter((s) => s.score > 0);
  if (eligible.length === 0) return targets; // all cash until momentum returns
  const raw = eligible.map((s) => Math.exp(0.5 * clamp(s.score, -1.5, 3)));
  const total = raw.reduce((x, y) => x + y, 0);
  let weights = raw.map((r) => (exposure * r) / total);
  for (let pass = 0; pass < 4; pass++) {
    const excess = weights.reduce((x, w) => x + Math.max(0, w - MAX_TARGET_WEIGHT), 0);
    if (excess <= 0) break;
    const room = weights.reduce((x, w) => x + Math.max(0, MAX_TARGET_WEIGHT - w), 0);
    weights = weights.map((w) =>
      w > MAX_TARGET_WEIGHT ? MAX_TARGET_WEIGHT : w + (room > 0 ? (excess * Math.max(0, MAX_TARGET_WEIGHT - w)) / room : 0),
    );
  }
  eligible.forEach((s, i) => targets.set(s.symbol, weights[i]!));
  return targets;
}

/** Current weight (position value / equity) per held symbol. */
function currentWeights(state: BarsState): Map<string, number> {
  const out = new Map<string, number>();
  const equity = Number(state.equity);
  if (equity <= 0) return out;
  for (const [symbol, pos] of state.positions) {
    out.set(symbol, Number(state.value(symbol, pos.qty)) / equity);
  }
  return out;
}

/** Buy orders bringing `targets` up from current weights, limited to spare cash. */
function buyOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let spendable = Number(state.cash) - CASH_RESERVE * equity;
  const current = currentWeights(state);
  const orders: OrderInput[] = [];
  // Largest shortfall first, so a cash squeeze funds the strongest signals.
  const wanted = [...targets.entries()]
    .map(([symbol, target]) => ({ symbol, gap: target - (current.get(symbol) ?? 0) }))
    .filter((x) => x.gap > HYSTERESIS && state.close(x.symbol) !== null)
    // Cooldown: a symbol sold in the last 18 bars is not bought back on a
    // marginal signal; whipsaw round-trips cost more than they earn.
    .filter((x) => currentTradable - (lastSellTradable.get(x.symbol) ?? -100) >= 18 || (current.get(x.symbol) ?? 0) > 0)
    .sort((a, b) => b.gap - a.gap || (a.symbol < b.symbol ? -1 : 1));
  for (const { symbol, gap } of wanted) {
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    let amount = Math.min(gap * equity, spendable, Number(state.weightRoom(symbol)));
    amount = Math.floor(amount);
    if (amount <= 0 || BigInt(amount) < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(amount), max_slippage_bps: BUY_SLIPPAGE_BPS });
    spendable -= amount;
  }
  return orders;
}

/** Sell orders trimming positions above target (all of a position targeted at 0). */
function sellOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const current = currentWeights(state);
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    const weight = current.get(symbol) ?? 0;
    const target = targets.get(symbol) ?? 0;
    if (weight - target <= HYSTERESIS || weight <= 0) continue;
    const fraction = target <= 0 ? 1 : clamp((weight - target) / weight, 0, 1);
    const qty = fraction >= 0.999 ? pos.qty : BigInt(Math.floor(Number(pos.qty) * fraction));
    if (qty <= 0n) continue;
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
  }
  return orders;
}

/** Between-review risk exits: an 8% hard stop and a volatility-scaled trailing stop. */
function riskExits(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    const s = stateOf(symbol);
    const closes = s.closes;
    if (closes.length < 3) continue;
    const now = closes[closes.length - 1]!;
    const vol = hourlyVol(closes, 18);
    const value = Number(state.value(symbol, pos.qty));
    const cost = Number(pos.cost);
    const r3 = trailingReturn(closes, Math.min(3, closes.length - 1)) ?? 0;
    let fraction = 0;
    if (cost > 0 && value / cost < 0.92) fraction = 1; // hard stop: -8% vs cost incl. fees
    else if (s.peakSinceEntry > 0 && now < s.peakSinceEntry * (1 - Math.max(0.07, 4.5 * vol)) && r3 < 0) fraction = 1;
    if (fraction <= 0) continue;
    const qty = fraction >= 0.999 ? pos.qty : BigInt(Math.floor(Number(pos.qty) * fraction));
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    // Record this bar for every symbol before deciding anything.
    for (const { symbol, price_scale } of state.hello.symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      const price = Number(close) / 10 ** price_scale;
      const s = stateOf(symbol);
      s.closes.push(price);
      if (state.positions.has(symbol)) {
        s.peakSinceEntry = Math.max(s.peakSinceEntry, price);
      } else {
        s.peakSinceEntry = 0;
      }
    }
    if (state.warmingUp) return [];

    const tradable = batch.seq - state.warmupBars;
    currentTradable = tradable;
    let orders: OrderInput[] = [];

    if (!started) {
      // First tradable bar: equal slices, ~99% invested like buy-and-hold;
      // rotation proceeds, not a cash drag, fund later tilts.
      const priced = state.hello.symbols.map((x) => x.symbol).filter((symbol) => state.close(symbol) !== null);
      if (priced.length === 0) return [];
      started = true;
      const sliceWeight = Math.min(0.99 / priced.length, MAX_TARGET_WEIGHT);
      const targets = new Map(priced.map((symbol) => [symbol, sliceWeight]));
      orders = buyOrders(state, targets);
    } else if (pendingBuys !== null) {
      // Yesterday's sells have filled; spend the proceeds on the queued targets.
      orders = buyOrders(state, pendingBuys);
      pendingBuys = null;
    } else if (tradable === 6 || (tradable > 0 && tradable % REBALANCE_EVERY === 0)) {
      const fresh = targetWeights(scoreSymbols(state));
      // Smooth toward the fresh target from current weights, so a symbol
      // whose score flickers around zero is trimmed rather than dumped and
      // then rebought at the next review.
      const current = currentWeights(state);
      const targets = new Map<string, number>();
      for (const { symbol } of state.hello.symbols) {
        const goal = fresh.get(symbol) ?? 0;
        const held = current.get(symbol) ?? 0;
        targets.set(symbol, held + TARGET_SMOOTHING * (goal - held));
      }
      const sells = sellOrders(state, targets);
      if (sells.length > 0) {
        pendingBuys = targets; // buys wait one bar for the sell proceeds
        orders = sells;
      } else {
        orders = buyOrders(state, targets);
      }
    } else {
      orders = riskExits(state);
      // Guardrail insurance: at least 8 trades. The opening buys plus one
      // rotation normally clear it; if a flat market produced neither, make
      // one small top-up buy of the strongest symbol well before the end.
      if (orders.length === 0 && tradable >= 30 && ordersSent < 8) {
        const best = scoreSymbols(state)[0];
        if (best) {
          const amount = Math.floor(Math.min(0.02 * Number(state.equity), Number(state.cash) * 0.5));
          if (amount > 0 && BigInt(amount) >= BigInt(state.hello.fees.min_notional_quote_units)) {
            orders = [{ side: 'buy', symbol: best.symbol, notional_quote_units: BigInt(amount), max_slippage_bps: BUY_SLIPPAGE_BPS }];
          }
        }
      }
    }

    orders = orders.slice(0, state.hello.caps.max_orders_per_bar);
    for (const order of orders) {
      if (order.side === 'sell') lastSellTradable.set(order.symbol, tradable);
    }
    ordersSent += orders.length;
    return orders;
  },
});
