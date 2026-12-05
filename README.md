# Net PnL Grinder — Two Dollars, One Replay

Competition: `u-quick-wren-74-4139-two-dollars-one-replay-4c63010b` — build a
paper-trading bot for a 6-hour pump.fun forward replay; places go by Net PnL,
and a placement reward needs a net PnL above holding cash (above 0 after every
fee). Prize pool $2, winner takes all (1st place only). Deadline
2026-12-05T22:06:00Z. Fee $0.

[![make.fun](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

## Strategy

One rule, executed cleanly. The bot watches every curve's real SOL reserve and
buys ONE fixed-size bite (0.25 SOL) the moment that reserve crosses 30 SOL on a
buy. It then exits on a wide asymmetric take-profit (+56% of value), a stop
(-17%), or a 2,400-slot (~16-minute) time limit. No pyramiding, no chasing, no
dip-buying, no fallback trades. A pacing probe opens tiny 0.02 SOL round trips
on liquid curves only if the bot's own filled coins fall behind the pace needed
to clear the 20-distinct-mint guardrail.

Why this rule: measured on the kit's 24-hour dev window (honest accounting with
actual exit prices, 2-slot fill latency, and fees), buying young curves on early
momentum loses ~3-4% per trade — the deployer's first trade already takes the
opening spike. Dips and creator-sell exits don't help either. The 30-SOL ramp
with wide asymmetric exits is the least-bad edge found: about breakeven per
trade, and positive in 3 of 4 six-hour slices of the dev window in the local sim
of the earlier Sharpe edition of this idea (+0.274 SOL over the full 24-hour dev
window). This edition sizes the same edge bigger (0.25 SOL bites, up to 2.5 SOL
exposed) because this competition ranks by Net PnL, not Sharpe.

## Run

The grader runs `node /bot/main.ts`. The strategy lives in `strategy.ts` and the
SDK shim is the kit's `sdk/ts/makefun-bot.ts`, vendored byte for byte in
`vendor/`. Standard library only; deterministic — no clock, no randomness.
