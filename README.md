# BTC scalp race 4h — dip-buy core + pace-grid churn

Entry 4 for make.fun `btc-race-4h-20261129-1500` (account 4, milikaVaro).

## Strategy

Two components on separate allocations of the $1,000 paper capital,
with separate lots and separate cash ledgers:

- **Dip-buy core ($600).** Buys the dip itself: full $600 allocation when
  close is >= 80 bps below the 60-bar high (previous bars only). Exits
  at +200 bps vs the core fill price, no trailing stop. Standalone the
  dip-buy core makes +$18.42 (3 trades) on the dev window — it buys at a
  lower price than entry 3's recovery confirmation, on a bigger
  allocation.
- **Pace-grid churn ($400).** Buys $110 tranches at -6 bps and sells one
  tranche at +8 bps vs the last trade price, with a pace controller
  (target 30 trades / 240 bars) that tightens the steps while behind
  pace, and a tranche cap of 6 above / 3 below SMA-240. Different steps
  from entry 1/3 (-8/+10 bps), so the churn trades on different bars.
  Keeps the trade count above the race guardrail (>= 20 trades /
  240 bars) and keeps trading while the core holds.

## Backtest (dev window, 24h, 1440 1-minute bars)

Python backtester, fill model validated by reproducing entry 1's
grade-local exactly (+$5.93/146 trades vs +$5.907/146):

- dev **+$10.72**, 126 trades (21.0 / 240 bars), maxDD 1.20%
- best dev PnL of our four entries in backtest (E1 +$5.93, E2 +$4.17,
  E3 +$7.45 for the v3A design / +$10.39 for the submitted design)

## Divergence gate vs entries 1, 2 and 3

- Action logs not byte-identical; overlap 90/146 (bar,side) pairs vs E1,
  15/151 vs E2, 83/110 vs E3.
- |dPnL| $4.79 vs E1, $6.56 vs E2, $3.27 vs E3 (all >= $0.30).
- 4 families: pace grid / dip-buy core + RSI scalp / V-recovery core +
  pace-grid churn / dip-buy core + pace-grid churn (different steps).

## Files

- `main.ts` — the bot (bars-replay/v1, symbol CBBTC, 1-minute bars).
- `vendor/makefun-bars.ts` — kit SDK, byte-identical to the kit.
