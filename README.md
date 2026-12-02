# Anchor + Guard — tokenized-stocks trading bot

[![Competition](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/museshiro/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/museshiro/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Entry for [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400) — a bot that trades NVDAX, QQQX, SPYX and TSLAX minute by minute on Solana Raydium CLMM prices, long only, $1,000 paper USDC.

## Strategy in one paragraph

Stay invested in all four xStocks from the first bar (equal weight, scaled in
over four bars), cut any position that falls 1.8% below its own trailing peak,
wait 240 bars before coming back, and re-enter only on a strong 120-minute
recovery or a strict dip-buy (≥2% below the 240-bar high, already turning up,
quick +1% take-profit). A round trip costs ~35–42 bps while one-minute moves
are mostly noise, so the bot never chases short-term momentum — it banks the
market drift, skips the worst single-name slides, and buys dips that have
already turned. See [STRATEGY.md](STRATEGY.md) for the full reasoning,
backtests and baseline comparison.

## Dev-window result (official local grade, `grade-local --driver process`)

| Metric | Value |
|---|---|
| Net PnL | **+$9.07** |
| Trades | 26 (guardrail ≥ 20 ✓) |
| Max drawdown | 0.90% (guardrail ≤ 25% ✓) |
| Fees paid | $3.02 |
| Sharpe (per-bar, harness) | 0.027 |
| Win rate | 83.3% |
| Net PnL at 2× fees | +$6.04 (still profitable) |
| Determinism | two runs, byte-identical action log |

Best baseline on the same window is buy-and-hold at +$1.96 (4 trades); every
active baseline loses money (momentum −$36.40, ema-cross −$64.77,
adx-momentum −$54.51, rsi-bollinger −$31.87).

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only)
- `vendor/makefun-bars.ts` — the kit's protocol shim, byte-for-byte
- `STRATEGY.md` — strategy, edge, backtests, baseline table
- `LICENSE` — MIT

## Run it

Grade locally with the kit (from the kit directory):

```sh
node cli/makefun.mjs grade-local --kit . --bot <this-repo> --driver process
```

## Risks and limits (read before judging it on one day)

- The dev window is a single 24-hour day. The strategy was chosen for
  robustness across its whole parameter grid (81 nearby combinations, all
  profitable) and across both halves of the day, not for the single best
  point — but the race window is a different day, and a day with no
  1.8% slides behaves like buy-and-hold.
- The trailing stop can misfire: if an asset drops 1.8% on noise and then
  recovers strongly without ever printing +1.5% over 120 minutes, the bot
  sits out the recovery. That is the known price of the insurance; on the
  dev window it cost ~$1.60 of upside in the rally half and saved ~$2.20
  in the decline half.
- The dip-buy leg is the least-tested part (two fills on the dev window,
  both profitable). Its filters are deliberately strict so it stays quiet
  on most days.
- Nothing here predicts the market: the bot has no view on direction. It
  harvests drift while invested, cuts single-name slides, and buys dips
  that have already turned. If all four assets fall steadily all day, it
  will lose money — less than buy-and-hold, but it will lose.
