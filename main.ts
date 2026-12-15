// Pump.fun 6H Paper Sprint (Dec 15): deterministic momentum scalper.
// The grader runs `node /bot/main.ts`; strategy.ts holds the logic and
// vendor/makefun-bot.ts is the kit SDK shim, vendored byte for byte.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
