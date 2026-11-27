import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import hre from "hardhat";
import { formatUnits, toHex, type Address } from "viem";
import { AGENT, OWNER, setupAgentEnv } from "../scripts/agent-env";
import { balance, client, wallet } from "../scripts/fork";
import { applySettings, checkSignal, createState, EventLog, runOnce, type AgentContext, type AgentEvent,
  type MarketSignal } from "../src/agent";
import { parseChat } from "../src/chat";
import { ROUTER, TOKENS, tokenAbi } from "../src/market";
import { createFathomServer } from "../src/server";
import { DEFAULT_SETTINGS, validateSettings, type Settings } from "../src/settings";

const send = (method: string, params: unknown[] = []) => hre.network.provider.send(method, params);
const BUY: MarketSignal = { side: "buy", expectedEdgeBps: 180, desiredUsd: 800 };
const kinds = (log: EventLog) => log.events.map(e => e.kind);
const ofKind = (log: EventLog, kind: string) => log.events.filter(e => e.kind === kind);

describe("Fathom settings and chat (no chain)", function () {
  const cur: Settings = Object.freeze({ ...DEFAULT_SETTINGS, maxImpactBps: 100 }) as Settings;
  const one = (text: string, key: keyof Settings, expected: number | string) => {
    const r = parseChat(text, cur);
    assert.equal(r.settings[key], expected, `${text} -> ${key}: ${r.reply}`);
    assert.deepEqual(r.changes.map(c => c.key), [key], text);
    assert.ok(r.understood);
  };

  it("validates settings and rejects bad values", function () {
    assert.deepEqual(validateSettings({}), DEFAULT_SETTINGS);
    assert.equal(validateSettings({ maxTradesPerHour: 3 }).maxTradesPerHour, 3);
    for (const bad of [{ maxImpactBps: 0 }, { maxImpactBps: 12.5 }, { maxTradeUsd: "600" }, { pair: "WBTC/USDT" },
      { splitMaxParts: 11 }, { stopLossBps: 5 }, { nope: 1 }, null, []])
      assert.throws(() => validateSettings(bad), Error, JSON.stringify(bad));
  });

  it("reads each phrase", function () {
    one("keep impact under 50 bps", "maxImpactBps", 50);
    one("Keep the price impact below 0.4%", "maxImpactBps", 40);
    one("30 bps of impact at most", "maxImpactBps", 30);
    one("at most 3 trades an hour", "maxTradesPerHour", 3);
    one("no more than 2 trades per hour", "maxTradesPerHour", 2);
    one("max 600 USDT per trade", "maxTradeUsd", 600);
    one("at most 1,200 usdt a trade", "maxTradeUsd", 1200);
    one("$250 per trade", "maxTradeUsd", 250);
    one("trade WETH/USDT", "pair", "WETH/USDT");
    one("switch to weth", "pair", "WETH/USDT");
    one("split into at most 2 parts", "splitMaxParts", 2);
    one("don't split", "splitMaxParts", 1);
    one("require at least 20 bps edge", "minEdgeBps", 20);
    one("edge of at least 25 bps", "minEdgeBps", 25);
    one("stop loss at 5%", "stopLossBps", 500);
    one("set the stop-loss to 150 bps", "stopLossBps", 150);
  });

  it("reads several phrases in one message", function () {
    const r = parseChat("keep impact under 30 bps, at most 2 trades an hour and max 1000 USDT per trade. Trade WETH/USDT", cur);
    assert.equal(r.settings.maxImpactBps, 30);
    assert.equal(r.settings.maxTradesPerHour, 2);
    assert.equal(r.settings.maxTradeUsd, 1000);
    assert.equal(r.settings.pair, "WETH/USDT");
    assert.equal(r.changes.length, 3);   // maxTradeUsd was already 1000
    assert.deepEqual(r.changes.map(c => c.key).sort(), ["maxImpactBps", "maxTradesPerHour", "pair"]);
  });

  it("moves several settings together for careful and aggressive", function () {
    const base = DEFAULT_SETTINGS as Settings;
    const careful = parseChat("be more careful", base).settings;
    assert.deepEqual(careful, { ...base, maxImpactBps: 25, maxTradeUsd: 500, maxTradesPerHour: 3, minEdgeBps: 20, stopLossBps: 225 });
    const bold = parseChat("Please be more aggressive", base).settings;
    assert.deepEqual(bold, { ...base, maxImpactBps: 100, maxTradeUsd: 2000, maxTradesPerHour: 12, minEdgeBps: 5, stopLossBps: 450 });
    assert.ok(careful.maxImpactBps < base.maxImpactBps && bold.maxImpactBps > base.maxImpactBps);
    const both = parseChat("be more careful and be more aggressive", base);
    assert.deepEqual(both.settings, base);
    assert.ok(both.rejected.length);
  });

  it("leaves settings unchanged and gives examples when it cannot read the text", function () {
    for (const text of ["what is the weather", "make me rich", "", "   ", "set it to 7", "impact"]) {
      const r = parseChat(text, cur);
      assert.deepEqual(r.settings, cur, text);
      assert.deepEqual(r.changes, [], text);
      assert.equal(r.understood, false, text);
      assert.match(r.reply, /keep impact under 50 bps/);
      assert.match(r.reply, /nothing changed/);
    }
  });

  it("refuses values out of range or pairs it does not support, and does not touch the input", function () {
    for (const text of ["keep impact under 0 bps", "at most 0 trades an hour", "trade WBTC/USDT", "max 3 USDT per trade"]) {
      const r = parseChat(text, cur);
      assert.deepEqual(r.settings, cur, text);
      assert.deepEqual(r.changes, [], text);
      assert.ok(r.rejected.length, text);
      assert.match(r.reply, /Not applied/);
    }
    assert.equal(cur.maxImpactBps, 100);       // frozen input was never mutated
  });
});

describe("Fathom agent | Hardhat fork", function () {
  let ctx: AgentContext, root: string, base: string, clock: number, dir: string;

  async function reset(settings: Partial<Settings> = {}) {
    assert.equal(await send("evm_revert", [base]), true);
    base = await send("evm_snapshot");
    clock = Date.UTC(2026, 10, 24, 12, 0, 0);
    ctx.now = () => clock;
    ctx.log = new EventLog({ now: () => clock });
    ctx.state = createState({ ...DEFAULT_SETTINGS, ...settings }, ctx.state.startCash);
    return ctx;
  }
  const guardBalances = async (pair: keyof AgentContext["venues"]) => ({
    usdt: await balance(TOKENS.USDT, ctx.venues[pair]),
    token: await balance(TOKENS[pair.split("/")[0] as "WHSK" | "WETH"], ctx.venues[pair]),
  });

  before(async function () {
    root = await send("evm_snapshot");
    dir = mkdtempSync(join(tmpdir(), "fathom-test-"));
    ctx = await setupAgentEnv({});
    base = await send("evm_snapshot");
  });
  after(async function () {
    assert.equal(await send("evm_revert", [root]), true);   // leave the shared chain as we found it for test/fork.ts
  });

  it("uses Hardhat default account #1 as the agent and keeps the guards funded in USDT", async function () {
    assert.equal(ctx.agent, AGENT);
    assert.equal(await client.getChainId(), 31337);
    for (const pair of ["WHSK/USDT", "WETH/USDT"] as const) assert.equal((await guardBalances(pair)).usdt, 5_000_000_000n);
  });

  it("same buy signal, two pools: the deep pool takes it whole, the shallow one is cut down", async function () {
    await reset();
    const file = join(dir, "events.jsonl");
    ctx.log = new EventLog({ file, truncate: true, now: () => clock });
    const out: Record<string, { action: string; reasons: string[]; filledUsdt: number; maxUsdt: string; cost: number | null; ended: string | null }> = {};
    for (const pair of ["WHSK/USDT", "WETH/USDT"] as const) {
      applySettings(ctx, { ...ctx.state.settings, pair }, { reason: "test" });
      const from = ctx.log.events.length;
      const result = await runOnce(ctx, BUY);
      const ev = ctx.log.events.slice(from);
      const decision = ev.find(e => e.kind === "DECISION")! as AgentEvent & { action: string; reasons: string[] };
      const depth = ev.find(e => e.kind === "DEPTH")! as AgentEvent & { maxAmountInWithinLimit: string };
      const fills = ev.filter(e => e.kind === "FILL") as (AgentEvent & { amountIn: string })[];
      out[pair] = { action: decision.action, reasons: decision.reasons, maxUsdt: depth.maxAmountInWithinLimit,
        filledUsdt: fills.reduce((n, f) => n + Number(f.amountIn), 0), cost: result.costVsStartMidBps, ended: result.skipped };
      // Every number in the books agrees with the vault on chain.
      const chain = await guardBalances(pair);
      assert.equal(chain.token, ctx.state.positions[pair].qty, `${pair} token`);
      assert.equal(chain.usdt, ctx.state.cash[pair], `${pair} cash`);
    }
    assert.equal(out["WHSK/USDT"].action, "FULL");
    assert.deepEqual(out["WHSK/USDT"].reasons, ["WITHIN_LIMITS"]);
    assert.equal(out["WHSK/USDT"].filledUsdt, 800);
    assert.equal(out["WHSK/USDT"].ended, null);
    // All fills of a run stay inside expected edge (180) minus min edge (10), measured from the mid at the start of the run.
    for (const pair of ["WHSK/USDT", "WETH/USDT"] as const) {
      assert.ok(out[pair].cost !== null && out[pair].cost! <= 170, `${pair} cost vs start mid ${out[pair].cost} bps`);
    }
    assert.ok(out["WETH/USDT"].filledUsdt > 0 && out["WETH/USDT"].filledUsdt <= 800);
    assert.ok(out["WETH/USDT"].ended === null || /EDGE_BELOW_COST/.test(out["WETH/USDT"].ended!), String(out["WETH/USDT"].ended));
    assert.notEqual(out["WETH/USDT"].action, "FULL");
    assert.ok(["SPLIT", "REDUCE", "SKIP"].includes(out["WETH/USDT"].action), out["WETH/USDT"].action);
    assert.ok(out["WETH/USDT"].reasons.includes("IMPACT_OVER_LIMIT"));
    assert.ok(Number(out["WETH/USDT"].maxUsdt) < 800 && Number(out["WHSK/USDT"].maxUsdt) === 800);
    // Event file: JSON Lines, ordered, only the seven kinds.
    const lines = readFileSync(file, "utf8").trim().split("\n").map(l => JSON.parse(l) as AgentEvent);
    assert.equal(lines.length, ctx.log.events.length);
    assert.deepEqual(lines.map(l => l.seq), lines.map((_, i) => i + 1));
    const allowed = new Set(["SIGNAL", "DEPTH", "DECISION", "FILL", "SKIP", "STOPLOSS", "SETTINGS"]);
    assert.ok(lines.every(l => allowed.has(l.kind) && typeof l.time === "string"));
    assert.ok(lines.filter(l => l.kind !== "SETTINGS").every(l => Number.isInteger(l.block)));
    assert.deepEqual(new Set(kinds(ctx.log)), new Set(["SETTINGS", "SIGNAL", "DEPTH", "DECISION", "FILL", "SKIP"]));   // SKIP: the rest of the shallow order
  });

  it("keeps trades inside the hourly cap, truncating a split and then refusing", async function () {
    await reset({ pair: "WETH/USDT", maxTradesPerHour: 2 });
    const first = await runOnce(ctx, BUY);
    assert.ok(first.filled >= 1 && first.filled <= 2, `filled ${first.filled}`);
    assert.ok(ctx.state.tradeTimes.length <= 2);
    const decision = ofKind(ctx.log, "DECISION")[0] as AgentEvent & { maxParts: number };
    assert.equal(decision.maxParts, 2);
    // Fill up the hour, then the next signal is refused with a reason.
    while (ctx.state.tradeTimes.length < 2) { clock += 1000; await runOnce(ctx, BUY); }
    const fillsBefore = ofKind(ctx.log, "FILL").length;
    clock += 60_000;
    const refused = await runOnce(ctx, BUY);
    assert.equal(refused.skipped, "HOURLY_LIMIT");
    assert.equal(ofKind(ctx.log, "FILL").length, fillsBefore);
    assert.equal(ctx.state.tradeTimes.length, 2);
    // An hour later the window has moved on.
    clock += 3_600_000;
    const again = await runOnce(ctx, BUY);
    assert.equal(again.skipped, null);
    assert.ok(again.filled >= 1);
  });

  it("applies settings changed through the chat to the next run", async function () {
    await reset();
    const r = parseChat("max 100 USDT per trade and keep impact under 20 bps", ctx.state.settings);
    applySettings(ctx, r.settings, { reason: "chat", changes: r.changes });
    const run = await runOnce(ctx, BUY);
    assert.equal(run.skipped, null);
    const decision = ofKind(ctx.log, "DECISION")[0] as AgentEvent & { desired: string };
    assert.equal(decision.desired, "100");
    assert.equal(ctx.state.cash["WHSK/USDT"], 5_000_000_000n - 100_000_000n);
    const unread = parseChat("gibberish", ctx.state.settings);
    assert.deepEqual(unread.settings, ctx.state.settings);
  });

  it("sells what it holds, and the books match the vault", async function () {
    await reset();
    const none = await runOnce(ctx, { side: "sell", expectedEdgeBps: 120, desiredUsd: 300 });
    assert.equal(none.skipped, "NO_POSITION");
    await runOnce(ctx, BUY);
    const held = ctx.state.positions["WHSK/USDT"].qty, cost = ctx.state.positions["WHSK/USDT"].cost;
    clock += 60_000;
    const sell = await runOnce(ctx, { side: "sell", expectedEdgeBps: 120, desiredUsd: 300 });
    assert.equal(sell.skipped, null);
    assert.ok(sell.filled >= 1 && sell.action !== "SKIP");
    const pos = ctx.state.positions["WHSK/USDT"];
    assert.ok(pos.qty < held && pos.qty > 0n);
    assert.equal(pos.cost, cost - cost * (held - pos.qty) / held);        // cost removed in proportion
    const chain = await guardBalances("WHSK/USDT");
    assert.equal(chain.token, pos.qty);
    assert.equal(chain.usdt, ctx.state.cash["WHSK/USDT"]);
    assert.ok(ofKind(ctx.log, "FILL").some(e => e.side === "sell"));
  });

  it("skips below the net edge and logs why", async function () {
    await reset();
    const run = await runOnce(ctx, { ...BUY, expectedEdgeBps: 15 });   // below the 30 bps pool fee
    assert.equal(run.action, "SKIP");
    assert.ok(run.reasons.includes("EDGE_BELOW_COST"));
    assert.equal(ofKind(ctx.log, "FILL").length, 0);
    assert.deepEqual(kinds(ctx.log), ["SIGNAL", "DEPTH", "DECISION", "SKIP"]);
    assert.equal(ctx.state.positions["WHSK/USDT"].qty, 0n);
  });

  it("rejects malformed signals", function () {
    for (const bad of [null, {}, { side: "hold", expectedEdgeBps: 1, desiredUsd: 1 },
      { side: "buy", expectedEdgeBps: 1.5, desiredUsd: 1 }, { side: "buy", expectedEdgeBps: 1, desiredUsd: -3 }])
      assert.throws(() => checkSignal(bad));
  });

  it("starts a staged stop-loss exit after the price falls, and blocks the new signal", async function () {
    await reset();
    await runOnce(ctx, BUY);
    assert.equal(ofKind(ctx.log, "STOPLOSS").length, 0);       // nothing triggered right after entry
    // A third party dumps WHSK into the pool.
    const dump = 400_000n * 10n ** 18n;
    const call = async (address: Address, abi: unknown, functionName: string, args: unknown[], value = 0n) => {
      const hash = await wallet.writeContract({ account: OWNER, address, abi: abi as never, functionName, args, value,
        chain: null, gas: 3_000_000n } as never);
      assert.equal((await client.getTransactionReceipt({ hash })).status, "success");
    };
    await send("hardhat_setBalance", [OWNER, toHex(10n ** 25n)]);
    await call(TOKENS.WHSK, tokenAbi, "deposit", [], dump);
    await call(TOKENS.WHSK, tokenAbi, "approve", [ROUTER, dump]);
    await call(ROUTER, [{ type: "function", name: "exactInputSingle", stateMutability: "payable",
      inputs: [{ type: "tuple", components: [{ name: "tokenIn", type: "address" }, { name: "tokenOut", type: "address" },
        { name: "fee", type: "uint24" }, { name: "recipient", type: "address" }, { name: "amountIn", type: "uint256" },
        { name: "amountOutMinimum", type: "uint256" }, { name: "sqrtPriceLimitX96", type: "uint160" }] }],
      outputs: [{ type: "uint256" }] }], "exactInputSingle",
      [[TOKENS.WHSK, TOKENS.USDT, 3000, OWNER, dump, 1n, 0n]]);
    const before = ctx.state.positions["WHSK/USDT"].qty;
    clock += 60_000;
    const run = await runOnce(ctx, BUY);
    assert.equal(run.stopLossTriggered, true);
    assert.equal(run.skipped, "STOPLOSS_ACTIVE");
    const [stop] = ofKind(ctx.log, "STOPLOSS") as (AgentEvent & { status: string; executedLegs: number; lossBps: number; triggerBps: number })[];
    assert.ok(stop, "STOPLOSS event");
    assert.ok(stop.lossBps >= stop.triggerBps, `loss ${stop.lossBps} vs trigger ${stop.triggerBps}`);
    assert.ok(["STAGED", "STAGE_LIMIT", "UNEXITABLE", "REQUOTE"].includes(stop.status), stop.status);
    assert.ok(stop.executedLegs >= 1);
    assert.ok(ctx.state.positions["WHSK/USDT"].qty < before);
    const sells = ofKind(ctx.log, "FILL").filter(e => e.side === "sell");
    assert.equal(sells.length, stop.executedLegs);
    assert.equal(ofKind(ctx.log, "FILL").filter(e => e.side === "buy").length, 1);   // no new buy after the stop
    const chain = await guardBalances("WHSK/USDT");
    assert.equal(chain.token, ctx.state.positions["WHSK/USDT"].qty);
    console.log(`    stop-loss: loss=${stop.lossBps}bps status=${stop.status} sold ${stop.executedLegs} stage(s); held ${formatUnits(before, 18)} -> ${formatUnits(ctx.state.positions["WHSK/USDT"].qty, 18)} WHSK`);
  });

  describe("HTTP mouth", function () {
    const call = (port: number, method: string, path: string, body?: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; text: string; json: () => any }>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, method, path, headers: { ...headers,
          ...(body !== undefined ? { "content-length": Buffer.byteLength(body) } : {}) } }, res => {
          let text = "";
          res.on("data", d => (text += d));
          res.on("end", () => resolve({ status: res.statusCode!, text, json: () => JSON.parse(text) }));
        });
        req.on("error", reject);
        req.end(body);
      });
    const post = (port: number, path: string, obj: unknown) =>
      call(port, "POST", path, JSON.stringify(obj), { "content-type": "application/json" });

    it("serves state, chat, run and Server-Sent Events on 127.0.0.1 only", async function () {
      await reset();
      const app = createFathomServer({ ctx, scenario: [BUY] });
      const port = await app.listen(0);
      try {
        assert.equal((app.server.address() as { address: string }).address, "127.0.0.1");
        // Open the event stream first and collect.
        const seen: string[] = [];
        const stream = http.get({ host: "127.0.0.1", port, path: "/api/events?since=0" }, res => {
          assert.match(String(res.headers["content-type"]), /text\/event-stream/);
          res.setEncoding("utf8");
          res.on("data", d => seen.push(d));
        });
        const st = await call(port, "GET", "/api/state");
        assert.equal(st.status, 200);
        assert.equal(st.json().settings.pair, "WHSK/USDT");
        assert.equal(st.json().scenario.total, 1);

        const chat = await post(port, "/api/chat", { text: "keep impact under 40 bps" });
        assert.equal(chat.status, 200);
        assert.deepEqual(chat.json().changes.map((c: { key: string }) => c.key), ["maxImpactBps"]);
        assert.equal(ctx.state.settings.maxImpactBps, 40);
        const noop = await post(port, "/api/chat", { text: "what is the weather" });
        assert.equal(noop.json().understood, false);
        assert.equal(ctx.state.settings.maxImpactBps, 40);

        const run = await post(port, "/api/run", {});
        assert.equal(run.status, 200, run.text);
        assert.equal(run.json().result.action, "FULL");
        assert.equal(run.json().state.scenario.index, 1);
        assert.equal((await post(port, "/api/run", {})).status, 409);   // scenario is used up

        for (let i = 0; i < 50 && !seen.join("").includes("event: FILL"); i++) await new Promise(r => setTimeout(r, 20));
        const text = seen.join("");
        for (const k of ["SETTINGS", "SIGNAL", "DEPTH", "DECISION", "FILL"]) assert.ok(text.includes(`event: ${k}`), k);
        stream.destroy();

        // Refusals.
        assert.equal((await call(port, "POST", "/api/chat", '{"text":"x"}', { "content-type": "text/plain" })).status, 415);
        assert.equal((await call(port, "POST", "/api/chat", "{nope", { "content-type": "application/json" })).status, 400);
        assert.equal((await post(port, "/api/chat", { text: "x".repeat(2000) })).status, 413);
        assert.equal((await post(port, "/api/chat", {})).status, 400);
        assert.equal((await call(port, "GET", "/api/state", undefined, { host: "evil.example" })).status, 403);
        assert.equal((await call(port, "POST", "/api/chat", '{"text":"be more careful"}',
          { "content-type": "application/json", origin: "http://evil.example" })).status, 403);
        assert.equal((await call(port, "GET", "/nope")).status, 404);
        assert.equal((await call(port, "DELETE", "/api/state")).status, 405);
        assert.equal(ctx.state.settings.maxImpactBps, 40);
      } finally { await app.close(); }
    });
  });
});
