# Two Dollars, One Replay: Paper Bots

[![make.fun](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![Rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/satsuki-sys/two-dollars-one-replay-paper-bots/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![Reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/satsuki-sys/two-dollars-one-replay-paper-bots/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

A paper trading bot for the [Two Dollars, One Replay: Paper Bots, Thirty Minutes](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b) bounty on make.fun. It trades 10 SOL of paper money on replayed pump.fun bonding-curve data under the `agent-fun/replay/v2` protocol.

## Strategy

Small stakes, many coins, hard exits. The bot only buys a curve once its
tape shows real, broad buy pressure — several distinct buyers, net SOL
flowing in and accelerating, price rising and sitting near its recent high —
and it keeps each stake at 0.02 SOL so one bad coin cannot sink the run.
Positions are sold whole on a stop loss, a trailing stop, a fade in flow,
or a time limit. Alongside the momentum trades it runs small probe round
trips (0.02 SOL in, sold once filled) on liquid curves it does not hold, to
keep distinct-mint coverage above the guardrail.

Fully deterministic: no clock, no randomness, no environment reads. Every
decision derives from the `hello` seed and the batch event stream.

## Run

```sh
node main.ts
```

The harness speaks newline-delimited JSON on stdin (`hello`, `batch...`,
`done`) and the bot answers one `reply` per batch, echoing its `seq`.
Standard library only; Node 22 or later.
