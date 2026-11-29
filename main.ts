// BTC scalp race 4h — dip-buy core + pace-grid churn (entri 4, akun 4).
// Protocol: agent-fun/bars-replay/v1 (symbol CBBTC, 1-minute bars).
//
// Why this family, not entry 1's pure pace grid, entry 2's dip-buy core
// + RSI scalp, or entry 3's V-recovery core + pace-grid churn: on the dev
// window (24h, 1440 1-minute bars, 28 Nov 15:00Z-29 Nov 15:00Z) pure
// trend/momentum bots all lose, RSI/Bollinger/VWAP scalps lose standalone,
// and breakout rides lose standalone — the money sits in dips and in
// choppy mean reversion. Entry 2 proved the dip-buy core works (+$18.42
// standalone: buy full size on an 80 bps dip vs the 60-bar high, sell at
// +200 bps), but its RSI scalp churn loses money and drags the hybrid to
// +$4.17. Entry 3 proved a split-capital core + pace-grid churn works
// (+$9.95 grade-local). This entry takes the STRONGEST core (dip-buy,
// not the recovery rider — it buys INTO the dip at a lower price than
// entry 3's recovery confirmation) on a BIGGER allocation ($600 of the
// $1,000) and pairs it with a pace-grid churn on the remaining $400
// with DIFFERENT steps (-6/+8 bps, cap 6/3 vs SMA-240, pace 30/240 bars)
// than entry 1/3 (-8/+10 bps), so the churn trades on different bars.
// Backtest (Python, fill model validated by reproducing entry 1's
// grade-local exactly: +$5.93/146 trades vs +$5.907/146):
// dev +$10.72, 126 trades (21.0 / 240 bars), maxDD 1.20% — the best dev
// PnL of our four entries in backtest (E1 +$5.93, E2 +$4.17, E3 +$7.45
// for the v3A design / +$10.39 for the submitted flatten design).
// Divergence gate vs entry 1 (+$5.93/146), entry 2 (+$4.17/151) and
// entry 3 (+$9.95 grade-local / 130 trades): action logs not
// byte-identical (overlap 90/146 (bar,side) pairs vs E1, 15/151 vs E2,
// 83/110 vs E3 — the shared pace-grid mechanism trades many of the same
// bars, but the dip core buys on different bars at different prices and
// the grid steps differ), |dPnL| $4.79 vs E1, $6.56 vs E2, $3.27 vs E3
// (all >= $0.30), 4 families (pace grid / dip-buy core + RSI scalp /
// V-recovery core + pace-grid churn / dip-buy core + pace-grid churn
// with different steps). The core is the PnL-dominant component and its
// $600 dip entries exist in no earlier entry.
// Runs on Node 22+ / 24 without extra deps (erasable syntax only).

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const CORE_ALLOC_USDC = 600_000_000n; // $600 for the dip-buy core.
const GRID_ALLOC_USDC = 400_000_000n; // $400 for the grid churn.
const TRANCHE_USDC = 110_000_000n; // $110 per grid tranche.
const MIN_NOTIONAL = 100_000_000n; // $100, fees.min_notional_quote_units.
const DIP_BPS = 80; // core entry: dip vs 60-bar high (previous bars), in bps.
const TP_BPS = 200; // core exit: rise vs core fill price, in bps.
const HIGH_N = 60; // lookback for the dip reference high (bars).
const GRID_BUY = 0.0006; // grid buy step vs last trade price.
const GRID_SELL = 0.0008; // grid sell step vs last trade price.
const PACE_TARGET = 30; // grid trades per 240 bars the pace controller aims for.
const SMA_N = 240; // trend filter window (bars).
const CAP_UP = 6; // max grid tranches while price >= SMA-240.
const CAP_DOWN = 3; // max grid tranches while price < SMA-240.
const MAX_SLIPPAGE_BPS = 100; // max slippage vs latest close.

// ---- bot state ----------------------------------------------------------
let priceScale = 5; // CBBTC price_scale, set from hello.
let qtyScale = 8; // CBBTC qty_scale, set from hello.
let quoteScale = 6; // capital quote_scale, set from hello.
const closes: number[] = []; // closes of previous bars (dip window + SMA).
const hist: number[] = []; // closes of previous bars (SMA-240).
let histSum = 0;
let coreQty = 0n; // CBBTC qty (base units) held by the core lot.
let coreEntry = 0; // fill price (USDC) of the core lot.
let gridQty = 0n; // CBBTC qty (base units) held by grid lots.
let lastRef: number | null = null; // close at the last grid trade decision.
let gtrades = 0; // filled grid orders seen so far (pace controller input).
// Pending orders in send order; fills are matched by client_id, so a
// bar that sends both a core order and a grid order assigns each fill
// to the right lot. At most one order per (lot, side) is pending at a
// time: an order decided on bar t fills on bar t+1 and is reported in
// the next batch.
let pending: { clientId: string; lot: 'core' | 'grid'; side: 'buy' | 'sell' }[] = [];

async function main() {
  await runBars({
    onHello(state) {
      const s = state.symbols.get(SYM);
      if (s !== undefined) {
        priceScale = s.price_scale;
        qtyScale = s.qty_scale;
      }
      quoteScale = state.hello.capital.quote_scale;
      console.error(`hello: ${SYM} first close ms ${state.hello.first_close_ms}`);
    },
    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      const seq = batch.seq;

      // Fills from previous decisions land in this batch.
      // NOTE: f.decided_bar / f.fill_bar are bar-time timestamps (ms),
      // NOT bar indexes — the pace controller counts bars with batch.seq
      // and trades with the fills reported here (a decision fills one
      // bar later, so the count lags the decision by one bar, exactly
      // like the Python backtester's per-bar trade log).
      // Fill.qty and Fill.price are U64 DECIMAL STRINGS: adding a qty
      // to a bigint would string-concatenate (0n + "185581" =
      // "0185581") and corrupt the lot bookkeeping. Convert first.
      // client_id must be FRESH per order (state.clientId()): reusing a
      // fixed client_id is rejected by the harness (duplicate_client_id).
      for (const f of batch.fills) {
        if (f.symbol !== SYM || f.status !== 'filled') continue;
        const q = BigInt(f.qty);
        const p = pending.find((x) => x.clientId === f.client_id);
        if (p === undefined) continue;
        if (f.side === 'buy' && p.lot === 'core') {
          coreQty += q;
          coreEntry = Number(f.price) / 10 ** priceScale;
        } else if (f.side === 'buy' && p.lot === 'grid') {
          gridQty += q;
          gtrades += 1;
        } else if (f.side === 'sell' && p.lot === 'core') {
          coreQty -= q;
          if (coreQty < 0n) coreQty = 0n;
        } else if (f.side === 'sell' && p.lot === 'grid') {
          gridQty -= q;
          if (gridQty < 0n) gridQty = 0n;
          gtrades += 1;
        }
      }
      // A pending order with no fill by now was rejected; clear it.
      pending = [];

      const bar = batch.bars.find((b) => b.symbol === SYM);
      if (bar === undefined) return [];
      const close = Number(bar.c) / 10 ** priceScale;

      // Record this close first (the dip window and the SMA both include
      // the current bar, exactly like the Python backtester — except the
      // dip reference high, which uses the previous 60 closes only).
      closes.push(close);
      hist.push(close);
      histSum += close;
      if (hist.length > SMA_N) histSum -= hist.shift() as number;

      if (lastRef === null) lastRef = close;
      if (state.warmingUp) return [];

      const orders: OrderInput[] = [];

      // --- core lot: exit first (take profit only, no trailing stop) ---
      if (coreQty > 0n) {
        if (close >= coreEntry * (1 + TP_BPS / 10000)) {
          const cid = state.clientId();
          orders.push({
            side: 'sell',
            symbol: SYM,
            qty: coreQty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: cid,
          });
          pending.push({ clientId: cid, lot: 'core', side: 'sell' });
        }
      } else if (closes.length > HIGH_N) {
        // --- core lot: entry (dip-buy: 80 bps below the 60-bar high) ---
        // High over the PREVIOUS 60 closes, excluding today's close
        // (closes[closes.length - 61 .. closes.length - 2]).
        let hi = 0;
        for (let i = closes.length - HIGH_N - 1; i < closes.length - 1; i++) {
          if (closes[i] > hi) hi = closes[i];
        }
        if (close <= hi * (1 - DIP_BPS / 10000)) {
          const notional =
            state.cash >= CORE_ALLOC_USDC ? CORE_ALLOC_USDC : state.cash;
          if (notional >= MIN_NOTIONAL) {
            const cid = state.clientId();
            orders.push({
              side: 'buy',
              symbol: SYM,
              notional_quote_units: notional,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
              client_id: cid,
            });
            pending.push({ clientId: cid, lot: 'core', side: 'buy' });
          }
        }
      }

      // --- grid churn: runs every bar, on its own $400 allocation ---
      // (it keeps trading while the core holds, like the backtester).
      const sma = hist.length >= SMA_N ? histSum / SMA_N : null;
      const cap = sma !== null && close < sma ? CAP_DOWN : CAP_UP;
      const gridPosValue = state.value(SYM, gridQty);
      const gridAllocLeft = GRID_ALLOC_USDC - gridPosValue;
      const gridAvail = state.cash < gridAllocLeft ? state.cash : gridAllocLeft;

      // --- pace controller: tighten steps while behind the trade pace ---
      const expected = ((seq + 1) * PACE_TARGET) / 240;
      const behind = expected - gtrades;
      let stepBuy = GRID_BUY;
      let stepSell = GRID_SELL;
      if (behind > 10) {
        stepBuy = GRID_BUY * 0.375;
        stepSell = GRID_SELL * 0.4;
      } else if (behind > 4) {
        stepBuy = GRID_BUY * 0.625;
        stepSell = GRID_SELL * 0.7;
      }

      // --- grid sells first (one tranche, $110, or the whole lot) ---
      if (gridQty > 0n && close >= lastRef * (1 + stepSell)) {
        const sellQty = BigInt(
          Math.min(Number(gridQty), Math.floor((110 / close) * 10 ** qtyScale)),
        );
        if (sellQty > 0n && state.value(SYM, sellQty) >= MIN_NOTIONAL) {
          lastRef = close;
          const cid = state.clientId();
          orders.push({
            side: 'sell',
            symbol: SYM,
            qty: sellQty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: cid,
          });
          pending.push({ clientId: cid, lot: 'grid', side: 'sell' });
        } else if (gridPosValue >= MIN_NOTIONAL) {
          lastRef = close;
          const cid = state.clientId();
          orders.push({
            side: 'sell',
            symbol: SYM,
            qty: gridQty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: cid,
          });
          pending.push({ clientId: cid, lot: 'grid', side: 'sell' });
        }
        return orders;
      }

      // --- grid buys: one $110 tranche on a dip vs the last trade price ---
      if (
        gridAvail >= MIN_NOTIONAL &&
        close <= lastRef * (1 - stepBuy) &&
        gridPosValue < BigInt(cap) * TRANCHE_USDC
      ) {
        const notional =
          gridAvail >= TRANCHE_USDC ? TRANCHE_USDC : gridAvail;
        if (notional >= MIN_NOTIONAL) {
          lastRef = close;
          const cid = state.clientId();
          orders.push({
            side: 'buy',
            symbol: SYM,
            notional_quote_units: notional,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: cid,
          });
          pending.push({ clientId: cid, lot: 'grid', side: 'buy' });
        }
      }
      return orders;
    },
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

// Guard: dip-buy core ($600, buy on >= 80 bps dip vs the 60-bar high,
// exit +200 bps vs fill price, no trailing stop) + pace-grid churn
// ($110 tranches, buy -6 bps / sell +8 bps vs last trade price, pace
// 30/240 bars, cap 6/3 vs SMA-240) — dev backtest +$10.72, 126 trades,
// maxDD 1.20%. Grade-local WAJIB sebelum submit.
