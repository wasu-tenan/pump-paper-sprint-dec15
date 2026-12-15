# Pump Paper Sprint Dec 15 — 5 slots, 20-coin guardrail, 1% caps

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/wasu-tenan/pump-paper-sprint-dec15/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/wasu-tenan/pump-paper-sprint-dec15/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL): 10 SOL paper capital, at most
5 open positions, each reply's buys on one coin capped at 100 bps of its
real SOL reserve, 2-slot latency, about 1.25% curve fees a side, guardrails
of a >=0.01 SOL round trip on >=20 coins and max drawdown <=50%.

## Strategy

- Entry only on proven flow over the last 36 trades: net buying, at least
  7 buys from at least 6 distinct buyers, price up but not vertical, still
  near the window high, no single seller dominating volume, and enough real
  reserve that the 1% cap allows a meaningful ticket.
- Candidates in a batch are scored by flow-per-reserve, buyer breadth,
  capped momentum and reserve size; ties break by mint, so both grading
  executions agree byte for byte. No clock, no randomness, no network.
- Mechanical exits on sell-proceeds-to-cost ratio: hard stop, trailing stop
  once in profit, hard take-profit to recycle one of the 5 slots, a fade
  exit when recent flow flips negative, a reserve-collapse exit, and time
  stops so slots keep turning over toward the 20-coin guardrail in 6 hours.
- If round-trip pace projects below the guardrail, small probe tickets on
  mild momentum replace the strict entry filter rather than finishing
  unqualified.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`).
- `strategy.ts` — the whole strategy, readable and dependency-free.
- `vendor/makefun-bot.ts` — kit SDK shim, vendored byte for byte.
- `tools/sim.ts` — local approximation of the replay harness over the kit
  dev dataset (not run by the grader): 54,000-slot slices, 2-slot latency,
  1.25% fees a side, 2% seeded tx failures, slippage vs decision reserves.

## Local backtest (dev dataset, 7 slices of ~6h)

7 slices of 54,000 slots (~6h) over the kit dev dataset, simulated with
2-slot latency, 1.25% fees a side and 2% tx failures: net PnL per slice
[-0.019, +0.085, -0.035, -0.097, +0.141, +0.234, -0.126] SOL, mean
+0.026 SOL, 25-33 round-trip coins per slice (guardrail: 20), max
drawdown 0.35%-2.13% (guardrail: 50%). The dev window is a sample, not a
forecast: the final runs on 6 hours of chain data collected after
entries close, and the edge measured here is thin.
