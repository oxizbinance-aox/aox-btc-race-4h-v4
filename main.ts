// BTC 4h scalp-race bot v4: "smaller trend core + TWO dip-buy top-ups".
//
// v4 of the v1/v2/v3 bot family. The skeleton (fill handling, pace
// guardrail, hard stop) is the same proven shape, but the position
// sizing is rethought again from what the 1,440-bar dev window
// actually rewards:
//
// - The money is in holding the window's drift, not in scalping: a
//   full scalp round trip costs ~26 bps in fees, slippage and impact,
//   so scalps are roughly breakeven at best. v3's scalps lost -$0.67.
// - v3's edge came from ONE dip-buy event (bar ~293). The dev window
//   actually holds TWO dip events: bar ~293 (-61 bps under EMA(30),
//   RSI 31.8) and bar ~332 (-56 bps, RSI 21.6). v3 could only buy the
//   first — its second core was already in. v4 buys BOTH, with a
//   third core lot, so the dip-buy rule is a repeatable rule, not a
//   one-off: core2 $200 on the first dip, core3 $200 on the second,
//   each at least 50 bps under EMA(30), RSI turning up, RSI under 50.
// - To pay for the third lot without blowing the drawdown budget,
//   the first core shrinks again, $600 -> $475. The smaller core also
//   loses less in the dev window's down-drift stretches, which is
//   what lifts the per-240-bar-window mean (-$0.52 vs v3's -$0.64)
//   even though the top-ups never fire inside a single fresh window.
// - Scalps go wider on the stop: SL -20 -> -35 bps. The 1-minute
//   mean reversion needs room: at SL20 the stops fired into noise
//   and locked in losses; at SL35 the same lots ride out the wiggle
//   and exit at TP +25 or the 25-bar time stop. Scalp PnL flips
//   from -$0.67 (v3) to +$0.73 in the model.
// - Cash discipline: $475 + $200 + $200 = $875 of cores leaves $125
//   — exactly one $110 scalp slot keeps cycling after the top-ups,
//   so the 20-trade guardrail still holds (83 trades in the model,
//   min 25 per fresh 240-bar window, same floor as v3).
// - After either top-up buys, scalps go strict-only (RSI under 50
//   in an uptrend, no pace loosening). With one scalp slot left the
//   loose pace signal would fill it with the worst trades.
// - Everything else is v3: EMA(30) first core on the first up-trend
//   RSI upturn under 50 after bar 31, held to the end; $110 dip
//   scalps (TP +25 bps, SL -35 bps, max hold 25 bars, at most 2
//   open, no cooldown); pace guardrail 1 fill per 12 bars; hard 8%
//   equity stop.
//
// Why $110 lots, not $100: a $100 lot's loss exit is worth under $100
// at the close and the harness rejects a sell under the $100 minimum
// notional unless it empties the position — $100 lots get stuck and
// clog the concurrency slots (v1 measured 2,195 rejected orders this
// way). A $110 lot stays sellable even at its stop.
//
// Why a 60-bar gap before the first top-up and 30 before the second:
// it stops the dip-buys from firing in the first minutes after the
// core, when the scalp book is still empty — buying a top-up that
// early would leave too little cash for scalps to reach 20 fills in
// a 240-bar race window. The 30-bar gap between the top-ups keeps
// the two dip-buys from stacking on the same dip.
//
// Deterministic: no clock, no randomness, no environment. Every
// decision is a pure function of the bars and fills seen so far.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Strategy parameters, in one place. Money is USDC raw units
// (1 USDC = 1,000,000). Every value is v4 as graded — do not tune here.
const PARAMS = {
  // First trend-core size ($475).
  core1Notional: 475_000_000n,
  // First dip-buy top-up size ($200).
  core2Notional: 200_000_000n,
  // Min bars between the first-core fill and the first top-up buy.
  core2GapBars: 60,
  // Dip depth below EMA(30) that triggers the top-ups (bps).
  core2DipBps: 50,
  // Second dip-buy top-up size ($200).
  core3Notional: 200_000_000n,
  // Min bars between the first top-up fill and the second top-up buy.
  core3GapBars: 30,
  // Dip depth below EMA(30) that triggers the second top-up (bps).
  core3DipBps: 50,
  // EMA length for the trend + dip reference.
  emaLen: 30,
  // Earliest bar the first core may fire.
  coreMinBar: 31,
  // Scalp lot size ($110 — stays sellable even at its stop).
  scalpNotional: 110_000_000n,
  // Scalp take-profit (bps).
  scalpTpBps: 25,
  // Scalp stop-loss (bps) — widened from v3's 20: stops were
  // firing into 1-minute noise and locking in losses.
  scalpSlBps: 35,
  // Scalp max hold (bars).
  scalpHold: 25,
  // Max concurrent scalp lots.
  maxConc: 2,
  // Pace guardrail: target 1 fill per this many bars.
  paceBars: 12,
  // Pace multiplier for the 20-trade guardrail.
  paceFactor: 1.2,
  // Hard-stop equity drawdown (8% liquidates the whole position).
  stopDd: 0.08,
  // Max slippage per order (bps).
  maxSlippageBps: 100,
} as const;

type LotKind = 'scalp' | 'core1' | 'core2' | 'core3';

interface OpenLot {
  id: string;
  qty: bigint;
  entry: bigint;
  hold: number;
  kind: LotKind;
}

// One process runs one window; all state is reset in onHello.
interface BotState {
  closes: number;
  bars: number;
  prevClose: number | null;
  ema: number | null;
  gains: number[];
  losses: number[];
  prevRsi: number;
  core1In: boolean;
  core1Waiting: boolean;
  core1FillBar: number;
  core2In: boolean;
  core2Waiting: boolean;
  core2FillBar: number;
  core3In: boolean;
  core3Waiting: boolean;
  halted: boolean;
  cooldown: number;
  fills: number;
  peak: bigint;
  scalpSeq: number;
  exitSeq: number;
  scalps: OpenLot[];
  awaitingSell: Map<string, OpenLot>;
}

function freshState(): BotState {
  return {
    closes: 0,
    bars: 0,
    prevClose: null,
    ema: null,
    gains: [],
    losses: [],
    prevRsi: 50,
    core1In: false,
    core1Waiting: false,
    core1FillBar: -1,
    core2In: false,
    core2Waiting: false,
    core2FillBar: -1,
    core3In: false,
    core3Waiting: false,
    halted: false,
    cooldown: 0,
    fills: 0,
    peak: 1_000_000_000n,
    scalpSeq: 0,
    exitSeq: 0,
    scalps: [],
    awaitingSell: new Map(),
  };
}

let s: BotState = freshState();

function onHello(state: BarsState): void {
  s = freshState();
  const sym = state.symbols.get(SYMBOL);
  console.error(
    'hello: symbol=' + SYMBOL +
    ' price_scale=' + (sym === undefined ? '?' : sym.price_scale) +
    ' qty_scale=' + (sym === undefined ? '?' : sym.qty_scale) +
    ' fee_bps=' + state.hello.fees.fee_bps +
    ' slippage_bps=' + state.hello.fees.slippage_bps +
    ' min_notional=' + state.hello.fees.min_notional_quote_units +
    ' warmup=' + state.warmupBars,
  );
}

// Fold the fills that arrived with this batch into the book. A fill is
// only counted once it lands. A rejected sell puts its lot back where it
// came from; a rejected buy clears its pending flag so the buy can be
// retried while the signal holds.
function applyFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.client_id.charAt(0) === '_') continue;
    if (f.status === 'filled') {
      s.fills += 1;
      if (f.side === 'buy') {
        if (f.client_id === 'core1') {
          s.core1In = true;
          s.core1Waiting = false;
          s.core1FillBar = s.bars;
        } else if (f.client_id === 'core2') {
          s.core2In = true;
          s.core2Waiting = false;
          s.core2FillBar = s.bars;
        } else if (f.client_id === 'core3') {
          s.core3In = true;
          s.core3Waiting = false;
        } else if (f.client_id.charAt(0) === 's') {
          s.scalps.push({
            id: f.client_id,
            qty: BigInt(f.qty),
            entry: BigInt(f.price),
            hold: 0,
            kind: 'scalp',
          });
        }
      } else {
        s.awaitingSell.delete(f.client_id);
      }
    } else if (f.side === 'sell') {
      const lot = s.awaitingSell.get(f.client_id);
      if (lot !== undefined) {
        s.awaitingSell.delete(f.client_id);
        // Only scalp lots are ever sold individually; core lots are sold
        // solely by the whole-position hard stop, which is never retried.
        if (lot.kind === 'scalp') s.scalps.push(lot);
      }
    } else if (f.client_id === 'core1') {
      s.core1Waiting = false;
    } else if (f.client_id === 'core2') {
      s.core2Waiting = false;
    } else if (f.client_id === 'core3') {
      s.core3Waiting = false;
    } else if (f.client_id.charAt(0) === 's') {
      s.cooldown = 0;
    }
  }
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  applyFills(batch);

  const bar = state.latest.get(SYMBOL);
  if (bar === undefined) return [];
  const close = Number(bar.c);
  s.bars += 1;
  s.closes += 1;

  // Indicators: EMA(30) and 14-bar RSI on simple averages. The first
  // bar only seeds the EMA.
  if (s.prevClose === null) {
    s.ema = close;
    s.prevClose = close;
    return [];
  }
  const ch = close - s.prevClose;
  s.prevClose = close;
  s.gains.push(ch > 0 ? ch : 0);
  s.losses.push(ch < 0 ? -ch : 0);
  if (s.gains.length > 14) s.gains.shift();
  if (s.losses.length > 14) s.losses.shift();
  if (s.ema === null) s.ema = close;
  const k = 2 / (PARAMS.emaLen + 1);
  s.ema = close * k + s.ema * (1 - k);
  let rsi = 50;
  if (s.gains.length === 14) {
    let ag = 0;
    let al = 0;
    for (let i = 0; i < 14; i++) {
      ag += s.gains[i];
      al += s.losses[i];
    }
    ag /= 14;
    al /= 14;
    rsi = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  const ema = s.ema;
  const uptrend = close > ema;
  const turning = rsi > s.prevRsi;
  s.prevRsi = rsi;

  // Hard stop: equity drawdown over 8% liquidates the whole position.
  if (state.equity > s.peak) s.peak = state.equity;
  const dd = Number(s.peak - state.equity) / Number(s.peak);
  const pos = state.positions.get(SYMBOL);
  const posQty = pos === undefined ? 0n : pos.qty;
  if (dd > PARAMS.stopDd && posQty > 0n && !s.halted) {
    s.halted = true;
    s.scalps.length = 0;
    s.awaitingSell.clear();
    return [{ side: 'sell', symbol: SYMBOL, qty: posQty, max_slippage_bps: PARAMS.maxSlippageBps, client_id: 'stop' }];
  }
  if (s.halted) return [];

  // Scalp exits: TP +25 bps, SL -35 bps, or 25-bar time stop. A lot
  // leaves the open list when its sell is sent and only comes back if
  // the harness rejects that sell.
  const exitOrders: OrderInput[] = [];
  const stillOpen: OpenLot[] = [];
  for (const lot of s.scalps) {
    lot.hold += 1;
    const gainBps = (close / Number(lot.entry) - 1) * 10000;
    const act = gainBps >= PARAMS.scalpTpBps || gainBps <= -PARAMS.scalpSlBps || lot.hold >= PARAMS.scalpHold;
    if (act) {
      s.exitSeq += 1;
      const cid = 'x' + String(s.exitSeq);
      s.awaitingSell.set(cid, lot);
      exitOrders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: PARAMS.maxSlippageBps, client_id: cid });
    } else {
      stillOpen.push(lot);
    }
  }
  s.scalps = stillOpen;

  // First core: one $475 buy on the first up-trend RSI upturn under 50
  // after bar 31. Whether the buy goes out or the cash is short, no
  // scalp is bought on a bar the core signal fires.
  if (!s.core1In && !s.core1Waiting && s.closes >= PARAMS.coreMinBar && uptrend && turning && rsi < 50) {
    if (state.cash >= PARAMS.core1Notional) {
      s.core1Waiting = true;
      return [
        ...exitOrders,
        { side: 'buy', symbol: SYMBOL, notional_quote_units: PARAMS.core1Notional, max_slippage_bps: PARAMS.maxSlippageBps, client_id: 'core1' },
      ];
    }
    return exitOrders;
  }

  // First top-up: one $200 buy on a real dip — close at least 50 bps
  // under the EMA, RSI turning up, RSI under 50 — at least 60 bars
  // after the first core filled. Same early-return shape as the first
  // core: no scalp is bought on a bar this signal fires.
  if (
    !s.core2In && !s.core2Waiting && s.core1In && s.core1FillBar >= 0 &&
    s.bars - s.core1FillBar >= PARAMS.core2GapBars &&
    close < ema * (1 - PARAMS.core2DipBps / 10000) && turning && rsi < 50
  ) {
    if (state.cash >= PARAMS.core2Notional) {
      s.core2Waiting = true;
      return [
        ...exitOrders,
        { side: 'buy', symbol: SYMBOL, notional_quote_units: PARAMS.core2Notional, max_slippage_bps: PARAMS.maxSlippageBps, client_id: 'core2' },
      ];
    }
    return exitOrders;
  }

  // Second top-up: one $200 buy on the NEXT dip of the same shape —
  // close at least 50 bps under the EMA, RSI turning up, RSI under 50
  // — at least 30 bars after the first top-up filled. In the dev
  // window this is the bar ~332 dip, the one v3 could not buy because
  // its second core was already in. Same early-return shape again.
  if (
    !s.core3In && !s.core3Waiting && s.core2In && s.core2FillBar >= 0 &&
    s.bars - s.core2FillBar >= PARAMS.core3GapBars &&
    close < ema * (1 - PARAMS.core3DipBps / 10000) && turning && rsi < 50
  ) {
    if (state.cash >= PARAMS.core3Notional) {
      s.core3Waiting = true;
      return [
        ...exitOrders,
        { side: 'buy', symbol: SYMBOL, notional_quote_units: PARAMS.core3Notional, max_slippage_bps: PARAMS.maxSlippageBps, client_id: 'core3' },
      ];
    }
    return exitOrders;
  }

  // Cooldown after a scalp buy (zero in this configuration, kept for shape).
  if (s.cooldown > 0) {
    s.cooldown -= 1;
    return exitOrders;
  }

  // Dip scalp: strict RSI < 50 in an uptrend; loosened to RSI < 60 in an
  // uptrend, or RSI < 45 anywhere, while behind the pace of 1 fill per
  // 12 bars that the 20-trade guardrail needs. Once either top-up is
  // in, strict-only: with one scalp slot left, the loose signal would
  // fill it with the worst trades.
  const behind = s.fills < (s.bars / PARAMS.paceBars) * PARAMS.paceFactor;
  const sigStrict = uptrend && rsi < 50;
  const sigLoose = (uptrend && rsi < 60) || rsi < 45;
  const sig = (s.core2In || s.core3In) ? sigStrict : (behind ? sigLoose : sigStrict);
  if (sig && s.scalps.length < PARAMS.maxConc && state.cash >= PARAMS.scalpNotional) {
    s.scalpSeq += 1;
    return [
      ...exitOrders,
      { side: 'buy', symbol: SYMBOL, notional_quote_units: PARAMS.scalpNotional, max_slippage_bps: PARAMS.maxSlippageBps, client_id: 's' + String(s.scalpSeq) },
    ];
  }
  return exitOrders;
}

function onDone(state: BarsState): void {
  console.error('done: equity=' + state.equity.toString() + ' fills=' + s.fills + ' bars=' + s.bars);
}

await runBars({ onHello, onBatch, onDone });
