// Net PnL Grinder — entrypoint for "Two Dollars, One Replay".
// The grader runs `node /bot/main.ts`: this file only wires the strategy into the replay
// shim. All trading logic lives in strategy.ts. Standard library only; deterministic.

import { runBot } from './vendor/makefun-bot.ts';
import { createNetPnlGrinder } from './strategy.ts';

// runBot reads hello/batch/done lines on stdin and writes one reply per batch on stdout;
// the top-level await resolves once the replay ends (done), then the process exits.
await runBot(createNetPnlGrinder());
