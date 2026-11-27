# Fathom: size the trade to the pool

Fathom is a trading agent for HSKSwap pools on HSK Chain. It measures how much a pool can absorb before it sizes an order, and it measures again between the slices of a split order.

Built for the HSK Chain Horizon Hackathon (track: AI Agent Trading). Everything in this repository runs on a local Hardhat fork of HSK Chain mainnet (local chainId 31337). Nothing here sends a transaction to HSK Chain (chainId 177).

![Fathom screen (public demo, ?mock=1)](docs/screenshot.png)

![Fathom architecture](docs/architecture.svg)

## What is new

- **Depth first, size second.** For a given signal, Fathom asks HSKSwap's QuoterV2 for quotes at 1%, 5%, 25%, 50% and 100% of the requested size. A binary search then finds the largest size within the configured price-impact ceiling. Deterministic code chooses FULL, REDUCE, SPLIT or SKIP and records the reasons.
- **Split plans are conditional.** Before each later slice, Fathom quotes it again against its minimum output. If the pool has moved so far that the minimum can no longer be met, Fathom measures the remainder again, subtracts the adverse move since the start of the run from the expected edge, and decides again with a new `decisionHash`. Later slices can therefore be skipped.
- **Decision fingerprints in contract events.** Each decision is a canonical JSON object. Its keccak256 hash (`decisionHash`) is emitted in the `Executed` event of the DepthGuard contract, so every fill can be matched with the decision that caused it.
- **DepthGuard execution controls.** `contracts/DepthGuard.sol` (115 lines, no external libraries) holds funds deposited by the owner and lets a separate agent address trade within per-trade and UTC-day caps, a pause flag, a nonzero minimum output and a check of the balance actually received. The router approval covers only the input of each trade and is reset to zero afterwards. The agent cannot withdraw funds or change settings.
- **Staged stop-loss by depth.** When the stop-loss line is reached, Fathom plans the exit in stages that each fit the impact limit.
- **No LLM in the loop.** Trading decisions and the supported chat commands are deterministic. `src/chat.ts` reads a fixed set of English phrases (for example "keep impact under 50 bps", "at most 3 trades an hour", "trade WETH/USDT"). `ChatInterpreter` is an interface only; nothing implements it.

## Recorded run

`evidence/events.jsonl` is the event log of one run of `npm run demo:two-pools` on the local fork (fork blocks 30564393 to 30564395). The same buy signal (expected edge 180 bps, 800 USDT, impact ceiling 50 bps) was given to both pools:

| Pool | Decision | What happened |
| --- | --- | --- |
| WHSK/USDT | FULL | One 800 USDT trade at 18.92 bps of quoted impact |
| WETH/USDT | SPLIT | Largest admissible slice 210 USDT; plan 210 + 210 + 210 + 170 USDT. After the first 210 USDT fill the pool had moved 99 bps against the starting mid, leaving 81 bps of expected edge. The remaining 590 USDT was skipped (`IMPACT_OVER_LIMIT`, `EDGE_BELOW_COST`). |

The `txHash` values in this file are transactions on the local fork, not on HSK Chain. Separate depth probes at fork block 30564383 measured 19.11 bps of quoted impact for selling 10,000 WHSK into WHSK/USDT and 755.88 bps for selling 2 WETH into WETH/USDT (see `docs/DEV_NOTES_ja.md`).

## Run it

Requirements:

- Node.js 22 (`.nvmrc` pins 22.15.0) and npm 10 (`packageManager` is npm@10.9.2).
- Read access to the public HSK Chain RPC `https://mainnet.hsk.xyz`. Hardhat forks block 30564383 by default; set `HSK_FORK_BLOCK` to fork another block. The numbers above belong to the default block.
- No keys, tokens or `.env` file.

```sh
nvm use                  # or any Node 22.x
npm ci
npm run typecheck
npm test                 # 30 Hardhat tests (24 on the fork, 6 without a chain)
npm run demo:fork        # depth tables and the four decision types
npm run demo:two-pools   # same signal, two pools; writes out/events.jsonl
npm run serve            # screen and HTTP API on http://127.0.0.1:8297/
```

`npm run compile` compiles the contract only (solc-js 0.8.26 from npm).

`npm run serve` binds to 127.0.0.1. `FATHOM_PORT` changes the port. Open `http://127.0.0.1:8297/` for the screen. The API:

| Endpoint | What it does |
| --- | --- |
| `GET /api/state` | Settings, positions, P&L, trades in the last hour, latest decision, position in the demo scenario |
| `GET /api/events` | Server-Sent Events: history, then new events |
| `POST /api/chat` `{"text": "..."}` | Reads the supported phrases and updates the settings |
| `POST /api/run` `{}` | Runs the agent once on the next scenario signal; refused unless the chain is the local fork (chainId 31337) |

POST bodies must be `application/json`. The `Host` header must be `127.0.0.1` or `localhost`. POSTs from another browser origin are refused unless `FATHOM_ALLOW_ORIGIN` names that one origin.

To look at the screen without the fork or any network access, serve `web/` as static files and open it with `?mock=1`. This replays the recorded run above:

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory web
# then open http://127.0.0.1:8000/?mock=1
```

## Tests

`npm test` runs 30 Hardhat tests: 24 on the Hardhat network forked from HSK Chain mainnet and 6 for settings and chat without a chain.

- `test/fork.ts` (15), including: deployed code and token decimals, the WETH/USDT depth ladder, mid-price inversion, the four decisions with reproducible hashes, FULL and SPLIT settlement through SwapRouter02 with `Executed` events, per-trade cap, UTC-day reset, pause, permissions, zero or unattainable minimum output, owner withdrawal, staged and partially executable stop-losses.
- `test/agent.ts` (15), including: settings validation, chat phrases, the two-pool split and edge budget, the hourly trade cap, buy then sell with matching books, skipping below the net edge, the staged stop-loss exit, and the HTTP endpoints on 127.0.0.1.

Last full run: 2026-11-27, 30 passing.

## Status

| Item | Status |
| --- | --- |
| DepthGuard on HSK Chain mainnet (chainId 177) | Planned (not deployed yet) |
| Owner-approved microtrade on mainnet | Planned (not executed yet) |
| Demo video | https://youtu.be/oNDNtNuyLA8 |
| Public demo | https://driedsandwich.github.io/fathom-hsk/?mock=1 (runs in the browser, no backend, no real funds) |

Limits of the current evidence:

- Signals are supplied, not discovered. Live arbitrage is not part of this build.
- The cost model is price impact plus pool fee. Gas is not included.
- On the fork, the slices of a split are mined in consecutive blocks with no other traders, so the pool does not recover between slices. How much a real pool recovers over time is not measured here.
- Only fee tiers 100, 500, 3000 and 10000 were probed. Both measured pools use the 3000 tier.

## Safety notes

- Trades run only on the local fork. The scripts refuse to start unless the local chainId is 31337 and the forked chain is 177, and `POST /api/run` refuses unless the chainId is 31337.
- `hardhat.config.ts` sets `accounts: []`. The owner and the agent are Hardhat's well-known default accounts #0 and #1, used through account impersonation on the fork, so no private key is read or written. The private keys of these default accounts are public: never use them on a real network.
- On the fork, USDT is credited to the vaults by a storage write. It does not move any pool.
- The HTTP API has no authentication. It is meant for 127.0.0.1 only; do not expose it to a network.
- DepthGuard has not been audited.

## Repository layout

| Path | Contents |
| --- | --- |
| `contracts/DepthGuard.sol` | Execution vault with caps, pause and minimum-output checks |
| `src/` | Depth measurement, decisions, stop-loss, agent loop, chat reader, HTTP server |
| `scripts/` | Fork setup, demos and the `serve` entry point |
| `test/` | Hardhat tests on the fork |
| `web/` | Screen (HTML, CSS, JavaScript and inline SVG; no build step) |
| `evidence/events.jsonl` | Event log of the recorded run |
| `docs/AGENT.md` | Agent rules, settings, chat phrases and event kinds |
| `docs/DEV_NOTES_ja.md` | Development notes from the fork measurements (Japanese) |

## Credits and license

The QuoterV2 and SwapRouter02 call shapes follow Uniswap's [IQuoterV2](https://github.com/Uniswap/v3-periphery/blob/main/contracts/interfaces/IQuoterV2.sol) and [IV3SwapRouter](https://github.com/Uniswap/swap-router-contracts/blob/main/contracts/interfaces/IV3SwapRouter.sol) interfaces, which Uniswap publishes under GPL-2.0-or-later. `contracts/DepthGuard.sol` re-declares only the `ExactInputSingleParams` struct and the `exactInputSingle` function so that it can call the deployed router; no other Uniswap code is included.

MIT License (Fathom's own code). Copyright (c) 2026 Shintaku Era. See [LICENSE](LICENSE).
