// pump-sprint-dec15: selective-inflow paper-trading bot for make.fun's pumpfun-replay
// harness (agent-fun/replay/v2). The grader runs `node main.ts`; it reads batches on
// stdin and writes one reply per batch on stdout. Paper money only.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
