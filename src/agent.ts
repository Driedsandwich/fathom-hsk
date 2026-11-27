// Fathom agent: measure the pool depth first, then size the trade.
// One runOnce = read settings -> (stop-loss check) -> measure depth -> decide -> swap each
// leg through DepthGuard -> log events -> update position and mark-to-mid PnL.
// This module never imports hardhat: it works on any viem client pointed at a local fork.

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { formatUnits, isAddressEqual, keccak256, parseAbi, parseEventLogs, stringToHex, type Address, type Hex,
  type PublicClient, type WalletClient } from "viem";
import { canonicalJson, decide, type Leg } from "./decide";
import { ceilDiv, measureDepth, type Depth } from "./depth";
import { discoverPools, QUOTER, quoterAbi, TOKENS } from "./market";
import { tokenOf, type PairName, type Settings } from "./settings";
import { planStoploss } from "./stoploss";

// ---------- events ----------

export type EventKind = "SIGNAL" | "DEPTH" | "DECISION" | "FILL" | "SKIP" | "STOPLOSS" | "SETTINGS";
export interface AgentEvent {
  seq: number;
  kind: EventKind;
  time: string;          // ISO time from ctx.now()
  block: number | null;  // local fork block the event refers to
  [field: string]: unknown;
}

const json = (v: unknown) => JSON.stringify(v, (_, x) => typeof x === "bigint" ? x.toString() : x);

/** In-memory ring plus optional JSON Lines file. */
export class EventLog {
  readonly events: AgentEvent[] = [];
  private listeners = new Set<(e: AgentEvent) => void>();
  private seq = 0;
  constructor(private opts: { file?: string; truncate?: boolean; keep?: number; now?: () => number } = {}) {
    if (opts.file) {
      mkdirSync(dirname(opts.file), { recursive: true });
      if (opts.truncate) writeFileSync(opts.file, "");
    }
  }
  emit(kind: EventKind, block: bigint | number | null, data: Record<string, unknown>): AgentEvent {
    const event: AgentEvent = { seq: ++this.seq, kind, time: new Date((this.opts.now ?? Date.now)()).toISOString(),
      block: block === null ? null : Number(block), ...data };
    this.events.push(event);
    if (this.events.length > (this.opts.keep ?? 5000)) this.events.shift();
    if (this.opts.file) appendFileSync(this.opts.file, json(event) + "\n");
    for (const l of this.listeners) l(event);
    return event;
  }
  subscribe(fn: (e: AgentEvent) => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
}

// ---------- state ----------

export interface Position { qty: bigint; cost: bigint }   // token base units; USDT base units
export interface Ratio { n: bigint; d: bigint }
export interface DecisionSummary {
  time: string; block: number; pair: PairName; side: Side; action: string; reasons: string[];
  decisionHash: string; amountIn: string; count: number; filledLegs: number; revisions: number;
}
export interface AgentState {
  settings: Settings;
  cash: Record<PairName, bigint>;
  startCash: Record<PairName, bigint>;
  positions: Record<PairName, Position>;
  usdtPerToken: Partial<Record<PairName, Ratio>>;   // latest mid, for mark-to-mid
  realized: bigint;
  tradeTimes: number[];                             // ms, one per executed swap
  lastDecision: DecisionSummary | null;
  runs: number;
}
export function createState(settings: Settings, startCash: Record<PairName, bigint>): AgentState {
  return {
    settings: { ...settings }, cash: { ...startCash }, startCash: { ...startCash },
    positions: { "WHSK/USDT": { qty: 0n, cost: 0n }, "WETH/USDT": { qty: 0n, cost: 0n } },
    usdtPerToken: {}, realized: 0n, tradeTimes: [], lastDecision: null, runs: 0,
  };
}

export interface AgentContext {
  client: PublicClient;
  wallet: WalletClient;
  agent: Address;                          // account that DepthGuard accepts (impersonated on the fork)
  venues: Record<PairName, Address>;       // one DepthGuard per pair
  state: AgentState;
  log: EventLog;
  now: () => number;                       // wall clock in ms; tests inject their own
  fees: Partial<Record<PairName, number>>; // cached pool fee tier
}

// ---------- signal ----------

export type Side = "buy" | "sell";
export interface MarketSignal {
  id?: string;
  side: Side;                // buy: USDT -> token. sell: token -> USDT (only what the agent holds).
  expectedEdgeBps: number;   // whole bps
  desiredUsd: number;        // wish size in USDT terms (capped by settings.maxTradeUsd)
  note?: string;
}
export const DEFAULT_SCENARIO: MarketSignal[] = [
  { id: "s1", side: "buy", expectedEdgeBps: 180, desiredUsd: 800, note: "strong edge" },
  { id: "s2", side: "buy", expectedEdgeBps: 15, desiredUsd: 800, note: "edge below the pool fee" },
  { id: "s3", side: "buy", expectedEdgeBps: 180, desiredUsd: 800, note: "same signal again" },
  { id: "s4", side: "sell", expectedEdgeBps: 120, desiredUsd: 600, note: "take profit" },
];

export function checkSignal(s: unknown): MarketSignal {
  const x = s as Partial<MarketSignal> | null;
  if (!x || typeof x !== "object") throw Error("signal must be an object");
  if (x.side !== "buy" && x.side !== "sell") throw Error("signal.side must be buy or sell");
  if (!Number.isSafeInteger(x.expectedEdgeBps) || x.expectedEdgeBps! < 0 || x.expectedEdgeBps! > 10000)
    throw Error("signal.expectedEdgeBps must be a whole number of bps (0-10000)");
  if (typeof x.desiredUsd !== "number" || !Number.isFinite(x.desiredUsd) || x.desiredUsd <= 0)
    throw Error("signal.desiredUsd must be a positive number");
  return { id: x.id, side: x.side, expectedEdgeBps: x.expectedEdgeBps!, desiredUsd: x.desiredUsd, note: x.note };
}

// ---------- constants and small helpers ----------

const USDT = TOKENS.USDT;
const DECIMALS = { WHSK: 18, WETH: 18, USDT: 6 } as const;
const LOT_USDT = 5_000_000n;                             // 5 USDT
const LOT_TOKEN = { WHSK: 50n * 10n ** 18n, WETH: 3n * 10n ** 15n } as const;   // about 4-5 USDT each
const HOUR_MS = 3_600_000;
const MAX_REVISIONS = 5;
const guardAbi = parseAbi([
  "function swapExactInputSingle(address,address,uint24,uint256,uint256,bytes32) returns (uint256)",
  "event Executed(bytes32 indexed decisionHash,address indexed assetIn,address indexed assetOut,uint256 amountIn,uint256 amountOut)",
]);
const usdt = (v: bigint) => formatUnits(v, 6);
const short = (e: unknown) => String((e as { shortMessage?: string; message?: string })?.shortMessage ??
  (e as Error)?.message ?? e).split("\n")[0].slice(0, 300);

export function tradesInLastHour(state: AgentState, now: number) {
  state.tradeTimes = state.tradeTimes.filter(t => now - t < HOUR_MS);
  return state.tradeTimes.length;
}
const blockNow = (ctx: AgentContext) => ctx.client.getBlockNumber({ cacheTime: 0 });

async function feeFor(ctx: AgentContext, pair: PairName, block: bigint) {
  const cached = ctx.fees[pair];
  if (cached !== undefined) return cached;
  const pools = await discoverPools(ctx.client, TOKENS[tokenOf(pair)], USDT, block);
  const chosen = pools.find(p => p.fee === 3000) ?? pools[0];
  if (!chosen) throw Error(`No pool found for ${pair}`);
  return (ctx.fees[pair] = chosen.fee);
}

/** How much worse (whole bps, rounded up) the output per input has become since `start`. Zero if it improved. */
function adverseMoveBps(start: Ratio, now: Ratio): number {
  const gap = start.n * now.d - now.n * start.d;
  return gap > 0n ? Number(ceilDiv(gap * 10_000n, start.n * now.d)) : 0;
}

function markFrom(d: Depth, buying: boolean): Ratio {   // USDT base units per token base unit
  return buying ? { n: d.mid.denominator, d: d.mid.numerator } : { n: d.mid.numerator, d: d.mid.denominator };
}

export function portfolio(state: AgentState) {
  let cash = 0n, start = 0n, marked = 0n, cost = 0n;
  const positions: Record<string, unknown> = {};
  for (const pair of Object.keys(state.positions) as PairName[]) {
    const p = state.positions[pair], m = state.usdtPerToken[pair];
    const value = m ? p.qty * m.n / m.d : 0n;
    cash += state.cash[pair]; start += state.startCash[pair];
    marked += value; cost += p.cost;
    const tokenDec = DECIMALS[tokenOf(pair)];
    positions[pair] = { token: tokenOf(pair), qty: formatUnits(p.qty, tokenDec), costUsdt: usdt(p.cost),
      markUsdt: usdt(value), unrealizedUsdt: usdt(value - p.cost),
      unrealizedBps: p.cost > 0n ? Number((value - p.cost) * 10000n / p.cost) : 0,
      cashUsdt: usdt(state.cash[pair]) };
  }
  const equity = cash + marked;
  return { positions, cashUsdt: usdt(cash), equityUsdt: usdt(equity), startUsdt: usdt(start),
    pnlUsdt: usdt(equity - start), realizedUsdt: usdt(state.realized),
    unrealizedUsdt: usdt(marked - cost),
    valuation: "mid before the latest run's own trades" as const };
}

export function viewState(ctx: AgentContext) {
  const s = ctx.state;
  const used = tradesInLastHour(s, ctx.now());
  return { settings: s.settings, ...portfolio(s), trades: { lastHour: used, max: s.settings.maxTradesPerHour },
    lastDecision: s.lastDecision, runs: s.runs, eventCount: ctx.log.events.length };
}

// ---------- settings ----------

export function applySettings(ctx: AgentContext, next: Settings, meta: { reason: string; changes?: unknown; text?: string }) {
  ctx.state.settings = { ...next };
  return ctx.log.emit("SETTINGS", null, { reason: meta.reason, settings: ctx.state.settings,
    changes: meta.changes ?? [], ...(meta.text !== undefined ? { text: meta.text } : {}) });
}

// ---------- swaps ----------

interface LegCtx { pair: PairName; side: Side; assetIn: Address; assetOut: Address; fee: number;
  mid: Ratio;        // output base units per input base unit when this leg was measured
  startMid: Ratio;   // same, at the start of the run (before any of its own trades)
  decisionHash: Hex; revision: number; legIndex: number }

async function quoteOut(ctx: AgentContext, l: LegCtx, amountIn: bigint) {
  const { result } = await ctx.client.simulateContract({ address: QUOTER, abi: quoterAbi,
    functionName: "quoteExactInputSingle",
    args: [{ tokenIn: l.assetIn, tokenOut: l.assetOut, amountIn, fee: l.fee, sqrtPriceLimitX96: 0n }] });
  return result[0];
}

/** Sends one leg through DepthGuard. Throws if the vault reverts. Updates position and cash from the Executed event. */
async function swapLeg(ctx: AgentContext, l: LegCtx, leg: Leg) {
  const guard = ctx.venues[l.pair];
  const hash = await ctx.wallet.writeContract({ account: ctx.agent, address: guard, abi: guardAbi,
    functionName: "swapExactInputSingle", chain: null, gas: 4_000_000n,
    args: [l.assetIn, l.assetOut, l.fee, leg.amountIn, leg.amountOutMinimum, l.decisionHash] });
  const receipt = await ctx.client.getTransactionReceipt({ hash });
  if (receipt.status !== "success") throw Error("transaction failed");
  const [executed] = parseEventLogs({ abi: guardAbi, logs: receipt.logs, eventName: "Executed" })
    .filter(e => isAddressEqual(e.address, guard));
  if (!executed || executed.args.amountIn !== leg.amountIn) throw Error("Executed event missing or mismatched");
  const out = executed.args.amountOut!;
  const s = ctx.state, pos = s.positions[l.pair];
  const buying = l.side === "buy";
  if (buying) { s.cash[l.pair] -= leg.amountIn; pos.qty += out; pos.cost += leg.amountIn; }
  else {
    const removed = pos.qty > 0n ? pos.cost * leg.amountIn / pos.qty : 0n;
    pos.qty -= leg.amountIn; pos.cost -= removed;
    s.cash[l.pair] += out; s.realized += out - removed;
  }
  s.tradeTimes.push(ctx.now());
  // Expected output at mid, for the realised slippage figure (includes the 30 bps pool fee).
  const bpsBelow = (mid: Ratio) => {
    const expected = leg.amountIn * mid.n / mid.d;
    return expected > 0n ? Number((expected - out) * 1_000_000n / expected) / 100 : 0;
  };
  const slipBps = bpsBelow(l.mid), vsStartBps = bpsBelow(l.startMid);
  const inDec = buying ? 6 : DECIMALS[tokenOf(l.pair)], outDec = buying ? DECIMALS[tokenOf(l.pair)] : 6;
  ctx.log.emit("FILL", receipt.blockNumber, { pair: l.pair, side: l.side, decisionHash: l.decisionHash,
    revision: l.revision, leg: l.legIndex, txHash: hash,
    amountIn: formatUnits(leg.amountIn, inDec), amountOut: formatUnits(out, outDec),
    minimumOut: formatUnits(leg.amountOutMinimum, outDec), slippageVsMidBps: slipBps,
    slippageVsStartMidBps: vsStartBps,
    ...portfolioBrief(s) });
  return out;
}

function portfolioBrief(s: AgentState) {
  const p = portfolio(s);
  return { equityUsdt: p.equityUsdt, pnlUsdt: p.pnlUsdt };
}

// ---------- stop loss ----------

async function checkStop(ctx: AgentContext, settings: Settings, pair: PairName) {
  const sym = tokenOf(pair), pos = ctx.state.positions[pair], lot = LOT_TOKEN[sym];
  const desired = pos.qty / lot * lot;
  if (desired === 0n) return { triggered: false };
  const block = await blockNow(ctx);
  const fee = await feeFor(ctx, pair, block);
  const costBasisOut = pos.cost * desired / pos.qty;
  const d = await measureDepth(ctx.client, { assetIn: TOKENS[sym], assetOut: USDT, fee, desired, lot,
    impactLimitBps: settings.maxImpactBps, perSwapCap: desired, blockNumber: block });
  ctx.state.usdtPerToken[pair] = markFrom(d, false);
  const plan = planStoploss(d, { costBasisOut, triggerBps: settings.stopLossBps, perSwapCap: desired,
    maxStages: Math.max(settings.splitMaxParts, 6) });
  if (plan.status === "HOLD") return { triggered: false };
  const mark = desired * d.mid.numerator / d.mid.denominator;
  const hash = keccak256(stringToHex(canonicalJson({ kind: "STOPLOSS", pair, block, legs: plan.legs })));
  const base = { pair, status: plan.status, triggerBps: settings.stopLossBps,
    lossBps: Number((costBasisOut - mark) * 10000n / costBasisOut), costBasisUsdt: usdt(costBasisOut), markUsdt: usdt(mark),
    plannedLegs: plan.legs.map(l => formatUnits(l.amountIn, 18)),
    remainingToken: formatUnits(plan.remaining, 18), unrealizedLossUsdt: usdt(plan.unrealizedLossOut) };
  let done = 0, stopped: string | null = null;
  for (const [i, leg] of plan.legs.entries()) {
    const l: LegCtx = { pair, side: "sell", assetIn: TOKENS[sym], assetOut: USDT, fee, mid: { n: d.mid.numerator, d: d.mid.denominator },
      startMid: { n: d.mid.numerator, d: d.mid.denominator }, decisionHash: hash, revision: 0, legIndex: i };
    // The first stage is sized on the measured pool. Later stages face the price this stage moved:
    // quote again, never loosen the minimum, and leave the rest to the next run.
    if (await quoteOut(ctx, l, leg.amountIn) < leg.amountOutMinimum) { stopped = "NEXT_STAGE_NEEDS_RECOVERY"; break; }
    try { await swapLeg(ctx, l, leg); done++; }
    catch (e) { stopped = "EXECUTION_REVERTED: " + short(e); break; }
  }
  ctx.log.emit("STOPLOSS", block, { ...base, executedLegs: done, stopped });
  return { triggered: true };
}

// ---------- one run ----------

export interface RunResult {
  signal: MarketSignal; pair: PairName; block: number; action: string; reasons: string[];
  decisionHash: string | null; filled: number; revisions: number; skipped: string | null; stopLossTriggered: boolean;
  remaining: string | null;          // wish not filled, in input-token units (null if the run ended before sizing)
  costVsStartMidBps: number | null;  // all fills of this run against the mid seen at its start (fee + impact)
}

function depthEvent(pair: PairName, side: Side, d: Depth, desired: bigint, revision: number) {
  const inDec = d.decimalsIn, outDec = d.decimalsOut;
  const impactLimit = d.impactLimitBps;
  const price = Number(d.mid.numerator * 10n ** 18n / d.mid.denominator) / 1e18 * 10 ** (inDec - outDec);
  return { pair, side, revision, pool: d.pool, fee: d.fee, impactLimitBps: impactLimit,
    desired: formatUnits(desired, inDec), midOutPerIn: price,
    maxAmountInWithinLimit: formatUnits(d.maxAmountIn, inDec),
    levels: d.levels.map(({ percent, quote: q }) => ({ percent, amountIn: formatUnits(q.amountIn, inDec),
      amountOut: formatUnits(q.amountOut, outDec), impactBps: q.impactBps })) };
}

export async function runOnce(ctx: AgentContext, rawSignal: MarketSignal): Promise<RunResult> {
  const signal = checkSignal(rawSignal);
  const settings: Settings = { ...ctx.state.settings };          // read once; chat changes apply from the next run
  const { pair } = settings, sym = tokenOf(pair), token = TOKENS[sym];
  const buying = signal.side === "buy";
  const state = ctx.state;
  state.runs++;
  let block = await blockNow(ctx);
  ctx.log.emit("SIGNAL", block, { pair, side: signal.side, id: signal.id ?? null, note: signal.note ?? null,
    expectedEdgeBps: signal.expectedEdgeBps, desiredUsd: signal.desiredUsd });

  const result: RunResult = { signal, pair, block: Number(block), action: "SKIP", reasons: [], decisionHash: null,
    filled: 0, revisions: 0, skipped: null, stopLossTriggered: false, remaining: null, costVsStartMidBps: null };
  const skip = (reason: string, extra: Record<string, unknown> = {}) => {
    result.skipped = reason;
    ctx.log.emit("SKIP", block, { pair, side: signal.side, reason, ...extra });
  };
  const remember = (hash: string, action: string, reasons: string[], amountIn: bigint, count: number) => {
    const inDec = buying ? 6 : DECIMALS[sym];
    state.lastDecision = { time: new Date(ctx.now()).toISOString(), block: Number(block), pair, side: signal.side,
      action, reasons, decisionHash: hash, amountIn: formatUnits(amountIn, inDec), count,
      filledLegs: result.filled, revisions: result.revisions };
  };

  // 1) Stop loss comes first and may block a new signal.
  const stop = await checkStop(ctx, settings, pair);
  if (stop.triggered) {
    result.stopLossTriggered = true;
    block = await blockNow(ctx); result.block = Number(block);
    skip("STOPLOSS_ACTIVE");
    state.lastDecision = { time: new Date(ctx.now()).toISOString(), block: Number(block), pair, side: signal.side,
      action: "SKIP", reasons: ["STOPLOSS_ACTIVE"], decisionHash: "", amountIn: "0", count: 0, filledLegs: 0, revisions: 0 };
    return result;
  }

  // 2) Size the wish. Buy: USDT on hand. Sell: only what is held.
  block = await blockNow(ctx); result.block = Number(block);
  const fee = await feeFor(ctx, pair, block);
  const wishUsdt = BigInt(Math.floor(Math.min(signal.desiredUsd, settings.maxTradeUsd))) * 1_000_000n;
  let desired: bigint, lot: bigint, assetIn: Address, assetOut: Address;
  if (buying) {
    lot = LOT_USDT; assetIn = USDT; assetOut = token;
    desired = (wishUsdt < state.cash[pair] ? wishUsdt : state.cash[pair]) / lot * lot;
    if (desired < lot) { skip(state.cash[pair] < lot ? "NO_CASH" : "TOO_SMALL"); return result; }
  } else {
    lot = LOT_TOKEN[sym]; assetIn = token; assetOut = USDT;
    const m = state.usdtPerToken[pair], held = state.positions[pair].qty;
    if (held < lot || !m) { skip("NO_POSITION"); return result; }
    const wishTokens = wishUsdt * m.d / m.n;
    desired = (wishTokens < held ? wishTokens : held) / lot * lot;
    if (desired < lot) { skip("TOO_SMALL"); return result; }
  }

  // 3) Measure the pool, then decide.
  let left = desired, revision = 0, partsUsed = 0, previousHash: string | null = null;
  let depth: Depth | null = null;
  let startMid: Ratio | null = null, sumIn = 0n, sumOut = 0n, halted = false;
  for (;;) {
    block = await blockNow(ctx);
    depth = await measureDepth(ctx.client, { assetIn, assetOut, fee, desired: left, lot,
      impactLimitBps: settings.maxImpactBps, perSwapCap: left, blockNumber: block });
    // Mark at the mid seen before this run's own trades; later legs would otherwise value the position at a price they pushed.
    if (revision === 0) {
      state.usdtPerToken[pair] = markFrom(depth, buying);
      startMid = { n: depth.mid.numerator, d: depth.mid.denominator };
    }
    const nowMid: Ratio = { n: depth.mid.numerator, d: depth.mid.denominator };
    ctx.log.emit("DEPTH", block, depthEvent(pair, signal.side, depth, left, revision));

    const hourlyLeft = settings.maxTradesPerHour - tradesInLastHour(state, ctx.now());
    const allowed = Math.min(settings.splitMaxParts - partsUsed, hourlyLeft);
    if (allowed < 1) {
      skip(hourlyLeft < 1 ? "HOURLY_LIMIT" : "SPLIT_PARTS_USED", { remaining: formatUnits(left, depth.decimalsIn),
        tradesLastHour: settings.maxTradesPerHour - hourlyLeft, maxTradesPerHour: settings.maxTradesPerHour });
      if (!previousHash) remember("", "SKIP", [result.skipped!], 0n, 0);
      break;
    }
    // The promised edge is measured from the mid at the start of the run. After our own legs moved the pool,
    // the rest of the order starts from a worse mid: take that move out of the edge so the budget stays the same.
    const adverseBps = revision === 0 ? 0 : adverseMoveBps(startMid!, nowMid);
    const edgeBps = signal.expectedEdgeBps - adverseBps;
    const d = decide({ assetIn, assetOut, desired: left, expectedEdgeBps: edgeBps },
      { impactLimitBps: settings.maxImpactBps, perSwapCap: left, maxParts: allowed, minEdgeBps: settings.minEdgeBps }, depth);
    result.action = revision === 0 ? d.action : result.action;
    result.reasons = d.reasons; result.decisionHash = d.decisionHash; result.revisions = revision;
    const outDec = depth.decimalsOut;
    ctx.log.emit("DECISION", block, { pair, side: signal.side, revision, replaces: previousHash,
      action: d.action, reasons: d.reasons, decisionHash: d.decisionHash, desired: formatUnits(left, depth.decimalsIn),
      expectedEdgeBps: signal.expectedEdgeBps, adverseMoveBps: adverseBps, edgeUsedBps: edgeBps, maxParts: allowed, count: d.count,
      legs: d.legs.map(l => ({ amountIn: formatUnits(l.amountIn, depth!.decimalsIn),
        minimumOut: formatUnits(l.amountOutMinimum, outDec),
        impactBps: depth!.quotes.find(q => q.amountIn === l.amountIn)?.impactBps ?? null })) });
    remember(d.decisionHash, revision === 0 ? d.action : state.lastDecision?.action ?? d.action, d.reasons, d.amountIn, d.count);
    previousHash = d.decisionHash;
    if (d.action === "SKIP") { skip(d.reasons.join(","), { decisionHash: d.decisionHash }); break; }

    // 4) Swap each leg. If an earlier leg moved the pool so far that the next leg's minimum
    //    can no longer be met, re-measure the rest and decide again (new hash) instead of loosening the minimum.
    let replan = false;
    for (const [i, leg] of d.legs.entries()) {
      const l: LegCtx = { pair, side: signal.side, assetIn, assetOut, fee, mid: nowMid, startMid: startMid!,
        decisionHash: d.decisionHash as Hex, revision, legIndex: i };
      if (i > 0 && await quoteOut(ctx, l, leg.amountIn) < leg.amountOutMinimum) { replan = true; break; }
      try { sumOut += await swapLeg(ctx, l, leg); }
      catch (e) {
        skip("EXECUTION_REVERTED", { decisionHash: d.decisionHash, leg: i, message: short(e) });
        halted = true; break;
      }
      sumIn += leg.amountIn; left -= leg.amountIn; partsUsed++; result.filled++;
    }
    result.revisions = revision;
    if (state.lastDecision) { state.lastDecision.filledLegs = result.filled; state.lastDecision.revisions = revision; }
    if (halted || !replan || left < lot) break;
    if (++revision > MAX_REVISIONS) { skip("REPLAN_LIMIT", { remaining: formatUnits(left, depth.decimalsIn) }); break; }
  }
  result.remaining = formatUnits(left, buying ? 6 : DECIMALS[sym]);
  if (sumIn > 0n && startMid) {
    const expected = sumIn * startMid.n / startMid.d;
    result.costVsStartMidBps = Number((expected - sumOut) * 1_000_000n / expected) / 100;
  }
  return result;
}
