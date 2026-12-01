# BTC 4h Scalper v4 — Smaller Core + Two Dip-Buy Top-Ups

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/oxizbinance-aox/aox-btc-race-4h-v4/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/oxizbinance-aox/aox-btc-race-4h-v4/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A trading bot for the [make.fun](https://make.fun/bounty/btc-race-4h-20261201-1000) BTC 4h scalp race
(`btc-race-4h-20261201-1000`). It trades Coinbase Wrapped BTC (CBBTC) against USDC on 1-minute
bars, starting from 1,000 USDC, long only. Entry point: `main.ts` (Node 22, TypeScript run as-is).

## Strategy

- **First core $475** on the first up-trend RSI upturn under 50 after bar 31 (EMA(30)), held to the end.
  The money is in holding the window's drift, not in scalping.
- **Two dip-buy top-ups, $200 each:** the dev window holds two real dips under EMA(30) — bar ~293
  (-61 bps, RSI 31.8) and bar ~332 (-56 bps, RSI 21.6). Each top-up buys only on a dip of at least
  50 bps under the EMA with RSI turning up under 50 (60 bars after the core for the first, 30 bars
  after the first top-up for the second). Buying low is the only way the extra size earns its drawdown.
- **Scalps $110** (TP +25 bps, SL -35 bps, max hold 25 bars, at most 2 open, no cooldown). The wider
  stop (v3 used -20) stops the 1-minute noise from locking in losses; scalp PnL flips positive.
- **Pace guardrail** 1 fill per 12 bars (x1.2) keeps the 20-trade bar met; after either top-up buys,
  scalps go strict-only (RSI under 50 in an uptrend).
- **Hard stop:** equity drawdown over 8% liquidates the whole position. Deterministic: no clock,
  no randomness, no environment.

## Grade-local (dev window, 1,440 bars)

| Metric | v3 | **v4** |
|---|---|---|
| Net PnL | +$18.34 | **+$25.36** |
| Trades | 86 | 83 |
| Max drawdown | 2.45% | **2.33%** |
| Rejected orders | 0 | 0 |
| Fees | $4.34 | $4.23 |
| Per-240-bar-window mean | -$0.64 | **-$0.52** |
| Min trades per window | 25 | 25 |

Regrade byte-identical (`action_log_sha256 7336c0ef…`). Core PnL +$24.63, scalp PnL +$0.73.

## Run

```sh
node main.ts
```

Built with the make.fun kit's bars-replay harness (`vendor/makefun-bars.ts` is the kit SDK shim,
copied byte-for-byte). Grade locally with the kit CLI:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <repo-dir> --driver process
```
