# Pump.fun Paper Sprint: Sharpest 6h Trader Wins

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Nebulanime/pumpfun-sharpest-20261213/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Nebulanime/pumpfun-sharpest-20261213/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A disciplined, deterministic early-momentum paper trader for pump.fun. It reads the `agent-fun/replay/v2`
NDJSON stream, tracks per-mint buyers, buy/sell volume and price, and buys short-lived
momentum only when a mint is young, has multiple distinct buyers, thin sell pressure and enough
real SOL reserve. Positions are managed with a stop-loss, take-profit, trailing stop and time
exit, plus a lottery stub that holds reserve-heavy mints toward graduation.

## Strategy

- Entry: age <= 300 slots, price +4%..+45% vs create, >= 3 distinct buyers, buy volume >= 0.8 SOL,
  sell volume <= 45% of buy volume, real SOL reserve >= 1.5 SOL, < 5 open positions, >= 1.5 SOL cash left.
- Size: `min(0.30 SOL, 0.8% of real SOL reserve, cash - 1.5 SOL)`, skipped below 0.012 SOL.
- Exit: -6% stop, +20% take-profit, 7% trail after +10% peak, 450-slot time exit; reserve >= 35 SOL
  mints get a 3500-slot hold with half-off at +70% and the rest at +160% or -12% trailing.
- Fast bail when a single batch shows dominant selling into a falling price.
- Deterministic, one order per mint per batch, 300bps buy / 500bps sell slippage.

## Usage

```sh
node main.ts < stream.ndjson
```

Reads `hello` / `batch` / `done` NDJSON lines on stdin and emits one `{"type":"reply","seq":...}` line per batch.
