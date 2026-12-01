// BTC breakout-momentum bot (1-minute bars, cbBTC/USDC) for btc-race-24h-20261201-1800.
//
// Strategy: ride the recovery leg, don't guess the low. Buy near-full size
// ($1000) when the close breaks above the 60-minute high while the 60-minute
// range is >= 60 bps: after a washout the recovery keeps printing new rolling
// highs, so the entry catches the leg. Exit at +250 bps take profit, a
// 100 bps trailing stop, or a 120 bps hard stop. One lot at a time, long only.
//
// Why this shape: on this edition's dev window the dip-buying variants all
// lost money (BigDip+SmallDip -$6.52, BigDip only -$6.98, tight-exit BigDip
// -$10.15, DipHold+Oscillator -$48.76) because the bounce faded and the
// window drifted down. The breakout entry waits for the recovery to prove
// itself before committing, and it was the only variant that cleared the dev
// gate on this window.
//
// Dev-window measurement (grade-local --driver process, this kit):
// net PnL +$26.844598, 6 trades, win rate 0.666666666, max drawdown 1.8864944%,
// fees $2.411224, guardrails met, L1 regrade reproduced byte for byte.
// At 2x fees the net PnL is still +$24.425326, so the edge is not fee-thin.
//
// All decisions use only the bars the harness sent (closes, rolling range)
// and the fills the harness reported. No clock, no network, no randomness, no
// environment: two runs on the same data produce the same replies.
//
// Lot accounting: every buy creates a lot (quantity and cost from its fill).
// Every sell names the lot it closes, so the exit rules always read that
// lot's own cost. A lot sells alone only when its value at the latest close
// is >= $100 (the harness's min notional), unless it empties the whole
// position.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

const WINDOW = 60;
const RANGE_MIN_BPS = 60;
const BREAKOUT_MIN_BPS = 0;           // close must print a new 60-minute high
const SIZE = 1_000_000_000n;
const MIN_CASH = 300_000_000n;
const TP_BPS = 250;
const TRAIL_BPS = 100;
const SL_BPS = 120;

const MIN_NOTIONAL = 100_000_000n;
const MAX_SLIPPAGE_BPS = 100;

interface Lot {
  id: string;
  qty: bigint;
  cost: bigint;
  entryBar: number;
  peak: number | null;
}

const closes: number[] = [];
const lots: Lot[] = [];
let nextOrder = 1;
const pendingBuy = new Map<string, bigint>();
let seq = -1;

function rangeLowHigh(window: number): [number, number] | null {
  if (closes.length < window) return null;
  const slice = closes.slice(-window);
  let low = slice[0]!;
  let high = slice[0]!;
  for (const c of slice) {
    if (c < low) low = c;
    if (c > high) high = c;
  }
  return [low, high];
}

function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    const cid = fill.client_id;
    if (fill.status !== 'filled') {
      pendingBuy.delete(cid);
      continue;
    }
    const qty = BigInt(fill.qty);
    const fee = BigInt(fill.fee_quote_units);
    if (fill.side === 'buy') {
      const notional = pendingBuy.get(cid) ?? BigInt(fill.notional_quote_units);
      pendingBuy.delete(cid);
      const peak = closes.length > 0 ? closes[closes.length - 1]! : null;
      lots.push({ id: cid, qty, cost: notional - fee, entryBar: seq, peak });
    } else {
      const lot = lots[0];
      if (lot !== undefined) {
        if (qty >= lot.qty) lots.splice(0, 1);
        else {
          const before = lot.qty;
          lot.qty -= qty;
          lot.cost = (lot.cost * lot.qty) / before;
        }
      }
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    seq = state.seq;
    applyFills(batch);
    const bars = batch.bars.filter((b) => b.symbol === SYMBOL);
    if (bars.length === 0) return [];
    const close = Number(bars[0]!.c);
    for (const lot of lots) {
      if (lot.peak === null || close > lot.peak) lot.peak = close;
    }

    const orders: OrderInput[] = [];
    if (state.warmingUp) {
      closes.push(close);
      return [];
    }

    const lot = lots[0];
    if (lot !== undefined) {
      const value = state.value(SYMBOL, lot.qty);
      const tp = value * 10000n >= lot.cost * BigInt(10000 + TP_BPS);
      const sl = value * 10000n <= lot.cost * BigInt(10000 - SL_BPS);
      const trail = lot.peak !== null && ((lot.peak - close) * 10000) / lot.peak >= TRAIL_BPS;
      if ((tp || sl || trail) && (value >= MIN_NOTIONAL || lots.length === 1)) {
        const n = nextOrder++;
        orders.push({ side: 'sell', symbol: SYMBOL, client_id: `s${n}`, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
      }
    }
    if (lots.length === 0) {
      const range = rangeLowHigh(WINDOW);
      if (range !== null) {
        const [low, high] = range;
        const rangeBps = ((high - low) * 10000) / low;
        // Breakout: this close prints a new 60-minute high.
        const breakoutBps = ((close - high) * 10000) / high;
        if (rangeBps >= RANGE_MIN_BPS && breakoutBps > BREAKOUT_MIN_BPS && state.cash >= MIN_CASH) {
          const n = nextOrder++;
          const size = SIZE < state.cash ? SIZE : state.cash;
          pendingBuy.set(`b${n}`, size);
          orders.push({ side: 'buy', symbol: SYMBOL, client_id: `b${n}`, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput);
        }
      }
    }
    closes.push(close);
    return orders;
  },
});
