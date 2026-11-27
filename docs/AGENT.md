# Fathom agent (local fork only)

Measure the pool depth first, then size the trade. FULL, REDUCE, SPLIT or SKIP, each with its reasons. Everything here runs on the Hardhat fork (chainId 31337). Nothing is sent to HSK Chain (177).

## Files

| File | Role |
|---|---|
| `src/settings.ts` | Settings type, ranges, defaults, `validateSettings` |
| `src/chat.ts` | `parseChat(text, current)` fixed-pattern English reader. `ChatInterpreter` is an interface only (a model plug-in point with `maxCalls`); nothing implements it |
| `src/agent.ts` | `runOnce(ctx, signal)`, `EventLog` (JSON Lines), `viewState`, `portfolio` |
| `src/server.ts` | `createFathomServer({ ctx, scenario })`, node:http, 127.0.0.1 only |
| `scripts/agent-env.ts` | Builds the fork world: one DepthGuard per pair, 5,000 USDT in each |
| `scripts/demo-two-pools.ts` | `npm run demo:two-pools`: same signal, two pools, writes `out/events.jsonl` |
| `scripts/serve.ts` | `npm run serve`: the HTTP mouth on port 8297 (`FATHOM_PORT` to change), events to `out/serve-events.jsonl` |
| `test/agent.ts` | 15 tests (chat phrases, hourly cap, two-pool split and edge budget, buy then sell, stop loss, HTTP) |

## Settings and chat

Defaults: pair WHSK/USDT, maxImpactBps 50, maxTradeUsd 1000, maxTradesPerHour 6, minEdgeBps 10, splitMaxParts 4, stopLossBps 300.
Only WHSK/USDT and WETH/USDT are supported (the two pools measured at block 30564383).

Phrases it reads: "keep impact under 50 bps", "at most 3 trades an hour", "max 600 USDT per trade", "trade WETH/USDT", "split into at most 3 parts", "don't split", "require at least 20 bps edge", "stop loss at 5%", "be more careful", "be more aggressive". Several can be joined with "and" or commas. Anything else changes nothing and the reply lists examples.
"More careful" halves impact, trade size and trades per hour, adds 10 bps to the edge and tightens the stop to 75%. "More aggressive" does the reverse (edge minus 5, stop 150%). Values are clamped to the ranges in `settings.ts`.

## Event kinds (`out/events.jsonl`)

`SETTINGS`, `SIGNAL`, `DEPTH`, `DECISION`, `FILL`, `SKIP`, `STOPLOSS`. Each line has `seq`, `kind`, `time`, `block` (fork block, null for SETTINGS) and the numbers for that kind. Amounts are decimal strings in token units.

## Rules the agent follows

- A signal is `{ side: "buy" | "sell", expectedEdgeBps, desiredUsd }`. Buy spends USDT. Sell sells only what the agent holds.
- The trades-per-hour cap counts on-chain swaps (legs) in a rolling hour. A split is cut down to the swaps still allowed. At zero the signal is skipped with `HOURLY_LIMIT`. Stop-loss exits ignore the cap but count towards it.
- Minimum output is never loosened. After a leg, if the next leg's minimum can no longer be met (the pool moved), the rest is measured and decided again (new `decisionHash`, `revision` and `replaces` in the DECISION event). The expected edge is counted from the mid at the start of the run: the adverse move since then is subtracted before deciding again (`adverseMoveBps`, `edgeUsedBps`), so all fills of one run stay inside expected edge minus min edge. When the rest no longer fits, it is skipped (`EDGE_BELOW_COST`) and `remaining` in the run result says how much was left unfilled.
- Stop loss is checked first on every run. If triggered, it sells in stages sized by depth, and the new signal is skipped (`STOPLOSS_ACTIVE`). A stage the pool cannot take yet waits for the next run.
- PnL is valued at mid: the mid seen before the run's own trades. It shows the cost of fees and impact, not what a sell-back would fetch.

## What the local fork cannot show

- Legs of a split are mined in consecutive blocks with no other traders and no arbitrage, so the pool does not recover between legs. With the demo signal (edge 180 bps, min edge 10) the shallow WETH/USDT pool takes the first 210 USDT leg (79 bps against the start mid) and the rest is skipped because the next legs would cost more than the 170 bps budget. Whether a real pool would recover enough over time to take the rest is not measured here.
- USDT in the vaults is credited by a storage write on the fork (USDT keeps balances at slot 0). It does not move any pool.
- The agent account is Hardhat default account #1, used by impersonation. `hardhat.config.ts` has `accounts: []`, so no private key is read or written.
