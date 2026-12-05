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
buy — but only while the price is still genuinely rising: the price must be at
least 20% above where it was 20 slots ago. It then exits on a wide asymmetric
take-profit (+56% of value), a stop (-17%), or a 4,800-slot (~32-minute) time
limit. No pyramiding, no chasing, no dip-buying, no fallback trades. A pacing
probe opens tiny 0.02 SOL round trips on liquid curves only if the bot's own
filled coins fall behind the pace needed to clear the 20-distinct-mint
guardrail.

Why this rule: measured on the kit's 24-hour dev window (honest accounting with
actual exit prices, 2-slot fill latency, and fees), buying young curves on early
momentum loses ~3-4% per trade — the deployer's first trade already takes the
opening spike. Dips and creator-sell exits don't help either. The 30-SOL ramp
with wide asymmetric exits is the least-bad edge found. The momentum filter is
what turns it positive: requiring +20% over the last 20 slots at the crossing
keeps only crossings driven by sustained buying, not a single wash trade
pushing reserves over the line. This edition sizes the same edge bigger
(0.25 SOL bites, up to 2.5 SOL exposed) because this competition ranks by
Net PnL, not Sharpe.

## Local grade results (kit's own grader, dev window, 24 h)

| Variant | Net PnL (SOL) |
|---|---|
| Ramp 30, no momentum filter, hold 2400 | -0.113 |
| Same, take-profit +100% | -0.454 |
| Same, hold 4800 | -0.051 |
| Same, trailing stop armed +20% | -0.110 |
| Ramp 40, hold 4800 | -0.991 |
| Same, partial bank-out at +30% | -0.082 |
| Hold 4800, momentum +5% | -0.001 |
| Hold 4800, momentum +10% | +0.043 |
| Hold 4800, momentum +15% | +0.122 |
| Hold 4800, momentum +20% | +0.620 |
| Hold 4800, momentum +25% | +0.104 |
| **Hold 4800, momentum +20%, stake 0.30 (this entry)** | **+0.745** |

The +20% filter is a sharp peak on the dev window (+0.620 vs +0.122 / +0.104
either side), and the 0.30 SOL stake is the most the 1%-of-reserve order cap
allows at a 30 SOL ramp — it scales the same trades ~1.2x, which is what a
winner-takes-all Net PnL ranking rewards: the upside tail grows while the
downside case (a losing window) still wins nothing either way. Stress copies
of the dev window (20 rebuilt block surrogates): median -0.87 SOL, p90 -0.02,
18 of 20 losing — the dev score leans on this window's own coins, as the
kit itself warns; the copies are a spread, not a forecast of the fresh
6-hour final window. Final dev grade: +0.745 SOL over 59 round trips on
59 coins, win rate 25.4%, max drawdown 4.1%, guardrails met; still +0.387 SOL
at 2x fees.

## Run

The grader runs `node /bot/main.ts`. The strategy lives in `strategy.ts` and the
SDK shim is the kit's `sdk/ts/makefun-bot.ts`, vendored byte for byte in
`vendor/`. Standard library only; deterministic — no clock, no randomness.
