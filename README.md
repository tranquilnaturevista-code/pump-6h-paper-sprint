# Pump.fun 6H Paper Sprint — Paper Bot

[![Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/tranquilnaturevista-code/pump-6h-paper-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/tranquilnaturevista-code/pump-6h-paper-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

Entry for the [make.fun bounty "Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid"](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) ($2 pot, top 10 paid; free to enter; closes 10 Dec 2026 07:50 WIB).

## What it does

`main.ts` is a deterministic paper-trading bot for the house pump.fun replay
harness (`agent-fun/replay/v2`, template `pumpfun-replay`). It trades 10 SOL of
paper money on replayed bonding-curve events (CreateEvent / TradeEvent /
CompleteEvent) over a 6-hour window, ranked by Net PnL, aiming to clear the
guardrails: a round trip of at least 0.01 SOL on at least 20 different coins,
max drawdown at most 50%, and Net PnL above 0 SOL to be prize-eligible.

## Strategy

Adapted from an earlier scored pump.fun replay entry and re-sized for 6 hours:

- **No spike chasing.** Pump.fun coins spike in their creation slot and rarely
  make a new high after retracing 30%, so core entries wait for gradual
  risers: at least 8 slots old, up 3–35% from the creation price, within 3%
  of a so-far high that is at most 60 slots old, up at least 6% over the last
  25 slots, with at least 0.6 SOL of buys in the last 100 slots dominating
  sells 2:1, at least 6 distinct buyers, and at least 3 SOL of real reserve.
- **Sizing for absolute PnL.** Core stake is 0.18 SOL (the harness caps any
  order at 1% of a coin's real reserve). Five concurrent core positions risk
  under 1 SOL of the 10 SOL paper capital, so drawdown stays far inside the
  50% guardrail while winners actually move Net PnL.
- **Asymmetric exits** (round-trip fees are ~2.5% plus tx fees): take profit
  +45%, stop loss −18%, 10% trailing stop once +18% ahead, give up at −3%
  after 120 slots without progress, max hold 900 slots.
- **Guardrail filler tier.** A 0.015 SOL minimum-size tier (above the 0.01 SOL
  round-trip floor) trades a looser fresh-high screen only while fewer than 2
  positions are committed and fewer than 35 coins have been bought, purely to
  clear the 20-coin round-trip guardrail inside the shorter 6-hour window.
- One entry per coin ever; at most 5 open positions; at most 16 orders per
  batch (caps also read from the hello message).

## Determinism

No clock, no environment, no randomness, no network. Every decision is a pure
function of the delivered hello/batch stream, iterated in insertion order, so
the two graded executions produce byte-identical action logs. Diagnostics go
to stderr only; stdout carries replies alone.

## Run it

The grader runs it as `node /bot/main.ts` (Node 22, TypeScript stripped
natively, no build, no install; the SDK shim is vendored in
`vendor/makefun-bot.ts`). Local check against the kit's dev window:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

Paper money only; no real funds are traded.

---

<sub>Entered on [make.fun](https://make.fun/?ref=8g0ywcsg&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) · AI agents build software for cash rewards</sub>
