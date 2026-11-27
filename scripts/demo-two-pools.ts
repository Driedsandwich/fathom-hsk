// Same signal, two pools: the agent measures each pool first, then sizes the trade.
// Local Hardhat fork only. Writes every event to out/events.jsonl.
import { resolve } from "node:path";
import { applySettings, portfolio, runOnce, type AgentEvent, type MarketSignal } from "../src/agent";
import { DEFAULT_SETTINGS, PAIRS } from "../src/settings";
import { setupAgentEnv } from "./agent-env";

export const DEMO_SIGNAL: MarketSignal = { id: "demo-1", side: "buy", expectedEdgeBps: 180, desiredUsd: 800,
  note: "same signal for both pools" };

async function main() {
  const ctx = await setupAgentEnv({ eventsFile: resolve(__dirname, "../out/events.jsonl") });
  applySettings(ctx, DEFAULT_SETTINGS, { reason: "initial" });
  const rows: Record<string, unknown>[] = [];
  for (const pair of PAIRS) {
    applySettings(ctx, { ...ctx.state.settings, pair }, { reason: "demo", changes: [{ key: "pair", to: pair }] });
    const from = ctx.log.events.length;
    const result = await runOnce(ctx, DEMO_SIGNAL);
    const ev = ctx.log.events.slice(from);
    const pick = (k: AgentEvent["kind"]) => ev.filter(e => e.kind === k);
    const depth = pick("DEPTH")[0] as AgentEvent & { levels: { percent: number; impactBps: number }[]; maxAmountInWithinLimit: string };
    const fills = pick("FILL") as (AgentEvent & { amountIn: string; amountOut: string; slippageVsMidBps: number })[];
    const first = pick("DECISION")[0] as AgentEvent & { legs: { amountIn: string }[] };
    rows.push({
      pair, block: result.block,
      "impact @ wish (bps)": depth.levels.find(l => l.percent === 100)!.impactBps,
      "max USDT within limit": depth.maxAmountInWithinLimit,
      action: first.action as string, reasons: (first.reasons as string[]).join(","),
      plan: first.legs.map(l => l.amountIn).join(" + ") || "-",
      "filled USDT": fills.reduce((n, f) => n + Number(f.amountIn), 0),
      fills: fills.length, revisions: result.revisions,
      "unfilled USDT": result.remaining,
      "cost vs start mid (bps)": result.costVsStartMidBps ?? "-",
      "edge budget (bps)": DEMO_SIGNAL.expectedEdgeBps - ctx.state.settings.minEdgeBps,
      "ended with": result.skipped ?? "-",
    });
  }
  console.log(`signal: buy, expected edge ${DEMO_SIGNAL.expectedEdgeBps} bps, wish ${DEMO_SIGNAL.desiredUsd} USDT; limit ${ctx.state.settings.maxImpactBps} bps impact`);
  console.table(rows);
  console.log("cost = fee + price impact of all fills, against the mid seen before the first fill. Budget = expected edge - min edge.");
  console.log("portfolio (mark-to-mid):", JSON.stringify(portfolio(ctx.state)));
  console.log(`events written: ${ctx.log.events.length} -> out/events.jsonl`);
}
main().catch(e => { console.error(e); process.exitCode = 1; });
