// Net PnL Grinder: a paper-trading bot for the pump.fun replay.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the
// SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.
// The hello message opens the run; each batch brings new events and the bot
// answers with orders, one decision per slot of tape it has seen so far.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
