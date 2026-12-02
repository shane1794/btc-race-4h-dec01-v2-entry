// BTC scalp race 4h, v2: trend rider + burst/dip scalper.
// One position, two modes. The trend mode rides the big multi-hour move with a
// wide trailing stop; the scalp mode fires many small $100 trades on short
// momentum bursts and shallow dips, which is what gets the entry over the
// 20-trade bar on the 4-hour race window. All decisions are integer math on
// the closes the harness has sent; nothing reads the clock, the environment
// or Math.random, so two runs on the same bars give the same orders.
//
// Tuning (backtested on the frozen 1,440-bar dev window, then confirmed by
// grade-local): a $100 scalp keeps a round trip near 15 bps at this pool's
// depth, where a full-size trade pays ~40 bps and loses; a 12 bp scalp
// trail is the sweet spot (10 bp gives more trades but less PnL, 15 bp
// fewer trades). The trend entry is a close crossing above its 60-bar
// average, bought with all cash and held on a 75 bp trail.
import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** A scalp buy spends exactly this (100 USDC, the minimum notional): small
 *  size keeps the pool-impact cost of a round trip near 15 bps instead of
 *  the ~40 bps a full-size trade pays at this pool's depth. */
const SCALP_NOTIONAL = 100_000_000n;
const MIN_NOTIONAL = 100_000_000n;
const MAX_SLIPPAGE_BPS = 200;
/** Trend mode: exit when the close falls this far below the highest close
 *  since the position opened. Wide, so a real trend is ridden, not sold
 *  on the first pullback. */
const TREND_TRAIL_BPS = 75n;
/** Scalp mode: the same trailing exit, tight, so a scalp turns over fast. */
const SCALP_TRAIL_BPS = 12n;
/** Scalp mode: hard floor under the average cost, to cut a dip that keeps dipping. */
const SCALP_STOP_BPS = 50n;
/** Burst entry: the close must have risen this much over the last 3 bars. */
const BURST_BARS = 3;
const BURST_MIN_BPS = 8n;
/** Dip entry: the close must sit this far below its 10-bar average. */
const DIP_SMA_BARS = 10;
const DIP_BPS = 10n;
/** Trend entry: the close crosses from at or below its 60-bar average to above it. */
const TREND_SMA_BARS = 60;

const closes: bigint[] = [];
let mode: 'flat' | 'trend' | 'scalp' = 'flat';
/** Highest close since the current position opened (0 when flat). */
let peakClose = 0n;
let prevQty = 0n;

function sma(n: number): bigint | null {
  if (closes.length < n) return null;
  let s = 0n;
  for (let i = closes.length - n; i < closes.length; i++) s += closes[i];
  return s / BigInt(n);
}

/** Average cost price of the held position, in raw price units (0 when flat). */
function avgCostPrice(state: BarsState): bigint {
  const p = state.positions.get(SYMBOL);
  if (p === undefined || p.qty === 0n || p.cost === 0n) return 0n;
  return (p.cost * 10n ** 13n) / (p.qty * 10n ** 6n);
}

function trendEntry(): boolean {
  const s60 = sma(TREND_SMA_BARS);
  if (s60 === null || closes.length < 2) return false;
  const c = closes[closes.length - 1];
  const prev = closes[closes.length - 2];
  return prev <= s60 && c > s60;
}

function burstEntry(): boolean {
  if (closes.length < BURST_BARS + 1) return false;
  const c = closes[closes.length - 1];
  const past = closes[closes.length - 1 - BURST_BARS];
  return ((c - past) * 10000n) / past >= BURST_MIN_BPS;
}

function dipEntry(): boolean {
  const s10 = sma(DIP_SMA_BARS);
  if (s10 === null) return false;
  const c = closes[closes.length - 1];
  return c * 10000n <= s10 * (10000n - DIP_BPS);
}

/** Either scalp trigger: a short momentum burst, or a shallow dip under the
 *  10-bar average. One entry, one $100 buy, whichever fires first. */
function scalpEntry(): boolean {
  return burstEntry() || dipEntry();
}

function sellAll(state: BarsState): SellInput[] {
  const held = state.positions.get(SYMBOL);
  const qty = held?.qty ?? 0n;
  if (qty === 0n) return [];
  mode = 'flat';
  return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) closes.push(BigInt(bar.c));
    }
    if (state.warmingUp) return [];
    const held = state.positions.get(SYMBOL);
    const qty = held?.qty ?? 0n;
    const c = closes.length > 0 ? closes[closes.length - 1] : 0n;

    if (qty > 0n) {
      if (prevQty === 0n) peakClose = c;
      else if (c > peakClose) peakClose = c;
      prevQty = qty;
      if (mode === 'trend') {
        if (peakClose > 0n && c * 10000n <= peakClose * (10000n - TREND_TRAIL_BPS)) return sellAll(state);
        return [];
      }
      const acp = avgCostPrice(state);
      if (acp > 0n && c * 10000n <= acp * (10000n - SCALP_STOP_BPS)) return sellAll(state);
      if (peakClose > 0n && c * 10000n <= peakClose * (10000n - SCALP_TRAIL_BPS)) return sellAll(state);
      return [];
    }

    prevQty = 0n;
    peakClose = 0n;
    mode = 'flat';
    if (trendEntry()) {
      if (state.cash >= MIN_NOTIONAL) {
        mode = 'trend';
        const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [order];
      }
      return [];
    }
    if (scalpEntry()) {
      const amt = SCALP_NOTIONAL > state.cash ? state.cash : SCALP_NOTIONAL;
      if (amt >= MIN_NOTIONAL) {
        mode = 'scalp';
        const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [order];
      }
    }
    return [];
  },
});
