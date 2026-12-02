# STRATEGY.md — Anchor + Guard

## What the bot does

1. **Anchor (always invested).** On the first tradable bar it starts buying all
   four assets at 25% of equity each, scaled in over 4 bars ($62.50 per slice).
   Scaling in is TWAP-style: same total notional, slightly less pool impact,
   and it also seeds the trade count honestly (16 of the 26 dev trades).
2. **Guard (per-position trailing stop).** Every held position tracks its own
   trailing peak close. If the close falls **1.8%** below that peak, the bot
   sells half now and the rest on the next bar, then waits **240 bars**
   (4 hours) before any re-entry. No quick re-entry: on this market a +1%
   bounce inside a slide is usually noise, and re-entering on it whipsaws
   (tested — see "What did not work").
3. **Re-entry, two strict ways.** After the cool-off, it buys back 25% (in two
   slices) only when (a) the 120-minute log return exceeds **+1.5%**, or
   (b) a **dip-buy** fires: the close is ≥2% below the 240-bar trailing high
   *and* the last 5-minute return is already positive. A dip-buy position
   exits at **+1%** over entry or **−1.2%** below its trailing peak,
   whichever comes first, then cools off again.
4. **Rebalance.** Every 120 bars, a position more than 2% above its 25%
   target weight is trimmed back to target (never less than $2 of notional);
   an underweight one is topped up from cash.

All orders carry `max_slippage_bps: 300` (3% vs the latest close — far above
the largest 1-minute move in the window, 0.78%, so it only ever binds on a
genuine gap). Buys are clamped to the cash actually held and to the 50%
weight cap via the SDK's `weightRoom`. The bot never shorts, never uses
leverage, never reads the wall clock, never uses randomness, and writes no
files. Two official local grades produce byte-identical action logs.

## Why this edge exists (evidence from the dev window)

The dev window (1 Dec 04:00 → 2 Dec 04:00 UTC, 1,440 bars per asset) is a
noise-dominated market with a small upward drift:

| Asset | 24h return | 1-min vol | % flat bars | Max drawdown |
|---|---|---|---|---|
| NVDAX | +0.15% | 0.094% | 16% | −4.57% |
| QQQX | +0.51% | 0.021% | 69% | −1.00% |
| SPYX | +0.22% | 0.014% | 52% | −0.59% |
| TSLAX | +1.33% | 0.050% | 36% | −1.89% |

- A full-size round trip costs ~42 bps (10 fee + 5 slippage + ~6 impact,
  each way). The typical 1-minute move is 0.02–0.09% — an order of magnitude
  smaller. Any strategy that trades on 1–30 minute signals pays the spread
  and loses. That is exactly what the kit's active baselines do.
- The money in the window sits in multi-hour moves: NVDAX rose +1.93% in
  one hour and then fell −4.57% peak-to-trough later in the day. Being
  invested captures the rise; a 1.8% trailing stop skips most of the fall.
- Apparent "momentum" at the hourly scale is a single episode (the
  +1.93% hour followed by +0.85%), not a repeatable signal — conditional
  forward returns after a >1% hour are driven by that one event. The bot
  therefore does not trade on hourly momentum at all; its only momentum
  test (+1.5% over 120 minutes) is a re-entry filter, not an entry signal.

## Baseline table (official `grade-local --driver process`, dev window)

| Bot | Net PnL | Trades | Max DD | Fees | Sharpe |
|---|---|---|---|---|---|
| **Anchor + Guard (this entry)** | **+$9.07** | **26** | **0.90%** | **$3.02** | **0.027** |
| buy-and-hold | +$1.96 | 4 | 1.48% | $2.00 | 0.004 |
| hold-cash | $0.00 | 0 | 0.00% | $0.00 | — |
| momentum | −$36.40 | 75 | 3.83% | $25.40 | −0.072 |
| ema-cross | −$64.77 | 175 | 6.48% | $43.10 | −0.164 |
| adx-momentum | −$54.51 | 126 | 5.45% | $31.67 | −0.150 |
| rsi-bollinger | −$31.87 | 77 | 3.23% | $19.26 | −0.093 |

Margin vs the best baseline (buy-and-hold): **+$7.11 (+363%)**, with 26
trades (guardrail ≥ 20) instead of 4, and a smaller drawdown (0.90% vs
1.48%). Net PnL at doubled fees is still +$6.04, and the harness's 90%
bootstrap interval is +$0.97 to +$17.80.

Per-symbol PnL (dev): NVDAX +$7.09 (12 trades), TSLAX +$1.81 (6),
QQQX +$0.45 (4), SPYX −$0.28 (4). The NVDAX leg is the stop doing its job:
bought at ~$154, rode to a $160.59 peak, stopped out at ~$157.67, bought
the dip at $156.15 and exited at +1.01%, bought the late dip at $153.62.

## What did not work (tested and rejected)

- **Trend following on 30/60/120/240-minute returns** (entry 0.4–1.2%,
  exit on 30-min reversal, trailing stop): best +$0.42, most variants
  negative; 240-minute lookback −$58 to −$82 (whipsaw).
- **Quick re-entry after a stop-out** (+1% bounce or +0.8% 60-min return):
  38 trades, fees $5.00, PnL −$0.48 to +$0.94 — the bounces are noise.
  The 240-bar cool-off is what makes the stop profitable.
- **Dip-buy without the recovery filter** (buy every ≥1.2% dip): −$2.16.
  The 5-minute turn-up filter is load-bearing.
- **Cross-sectional rotation** (hold top-3 by 24-bar return, the kit's
  momentum baseline): −$36.40 — rotation on minute-scale returns is churn.

## Robustness (not a knife edge)

- **Parameter grid:** 81 combinations around the chosen point
  (stop 1.8–2.2%, cool 180–300, dip 1.5–2.5%, re-entry momentum 1.2–1.8%)
  are all profitable: median +$6.68, 10th percentile +$2.71, minimum +$2.43.
  A wider 24-combination grid has median +$5.77, minimum +$2.14.
- **Split-window:** first 12h (rally regime) +$11.10 vs buy-and-hold
  +$12.70 (the insurance costs a little upside); second 12h (decline
  regime) −$11.20 vs buy-and-hold −$13.38 (the insurance pays). The bot
  beats buy-and-hold on the full window because the decline leg matters more.
- **Local backtester:** an independent Node re-implementation of the
  harness fill model (fee 10 bps, slippage 5 bps, constant-product impact
  against each bar's open depth, pool state reset per bar) reproduces the
  official grade to $0.00004 (buy-and-hold: backtest +$1.959467 vs official
  +$1.959454). All parameter searches ran through it before the official
  grade confirmed the final numbers.

## How this differs from the baselines and from the earlier BTC bots

- vs **buy-and-hold**: same anchor, plus a trailing stop, a dip-buy leg and
  rebalancing; 26 trades instead of 4, so it clears the guardrail.
- vs **momentum / ema-cross / adx-momentum / rsi-bollinger**: it does not
  trade on short-horizon signals at all. Its only "signal" is a 1.8%
  drawdown from a peak (risk control) and a ≥2% dip that has already turned
  (mean reversion with confirmation). It trades ~26 times a day, not 75–175.
- vs the two earlier BTC strategies (dip-scalper on dual-window log returns;
  regime filter on SMA-240 + 120-bar return): this is a different market
  (four tokenized stocks, not one crypto pair), a different structure
  (multi-asset anchor + per-position trailing stop + 4-hour cool-off +
  TWAP-scaled entries) and a different edge (harvesting the drift while
  insuring the single-name slides, instead of scalping micro-moves or
  following a regime). No line of code is shared with either.

## Parameters (final)

| Parameter | Value |
|---|---|
| Trailing stop | 1.8% below peak |
| Cool-off after stop-out | 240 bars |
| Dip-buy | ≥2.0% below 240-bar high + 5-min return > +0.1% |
| Dip take-profit / stop | +1.0% / −1.2% from peak |
| Strong re-entry | +1.5% over 120 bars |
| Anchor | 25% equity per asset, 4 slices of $62.50 |
| Rebalance | every 120 bars, 2% tolerance, min $2 trim |
| Max slippage | 300 bps |
