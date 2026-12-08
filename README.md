# pump-6h-paper-sprint-dec08

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/encoderrrr/pump-6h-paper-sprint-dec08/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/encoderrrr/pump-6h-paper-sprint-dec08/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Entry for the [make.fun "Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win" bounty](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8).

## The bot

A deterministic paper-trading bot for the `pumpfun-replay` template
(`agent-fun/replay/v2`): 10 SOL of paper capital over a six-hour pump.fun
bonding-curve replay, ranked by net PnL after every fee. Paper money only —
no real funds, no wallet, no network.

A round trip starts about 2.5% underwater (roughly 1.25% of curve fees on
each side, plus a transaction fee per order), and a buy in one batch is
capped at 1% of a coin's real SOL reserve, so the bot is selective and
small:

- **Entries** only on a pullback that is already rebounding on broad
  demand: at least 25 distinct buyers, a real reserve of at least 4 SOL,
  the price at least 20% below its high yet still near or above its launch
  price, substantial recent buy volume with sell volume at most 70% of it,
  a rebound of at least 25% across the flow window, and the creator still
  holding. In local grading this shape beat buying fresh breakouts.
- **Size** targets 0.2 SOL per coin but the 1%-of-reserve cap usually
  binds first; at most 5 open positions, one position per coin, and a coin
  is never re-bought after a round trip.
- **Exits** are mechanical, checked on every batch: a +7% take-profit, a
  -5% hard stop-loss, a short maximum holding time, an immediate exit if
  the creator sells, and an exit from a coin whose tape has gone quiet.
- **Guardrail pace**: the ranking bar asks for a round trip of at least
  0.01 SOL on at least 20 coins. If the selective rules are not starting
  round trips fast enough for the slots elapsed, the bot adds
  minimum-size pace trades on the most liquid still-active coins, with the
  same exits, so the bar is met without risking real size on second-choice
  entries.
- **Loss budget**: stakes halve if mark-to-market PnL falls far enough,
  and only pace trades continue below a deeper threshold.

Decisions depend only on the hello, batch and orders messages and their
slot numbers — no clock, no randomness, no environment reads — so the two
grading executions produce identical action logs.

## Running it

`main.ts` at the repository root is the entrypoint, run by the grader as
`node main.ts` (Node 22, standard library only, no arguments). It speaks
the replay protocol on stdin/stdout through the vendored SDK shim in
`vendor/makefun-bot.ts`.
