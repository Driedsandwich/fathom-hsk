import { isAddressEqual, keccak256, stringToHex } from "viem";
import { ceilDiv, PIPS, type Depth, type Direction, type Quote } from "./depth";

export interface Signal extends Direction { desired: bigint; expectedEdgeBps: number }
export interface Config {
  impactLimitBps: number;
  perSwapCap: bigint;
  maxParts: number;
  minEdgeBps: number; // Required net edge after costs.
}
export type Action = "FULL" | "REDUCE" | "SPLIT" | "SKIP";
export interface Leg { amountIn: bigint; amountOutMinimum: bigint }
export type Reason = "WITHIN_LIMITS" | "IMPACT_OVER_LIMIT" | "PER_SWAP_CAP" | "PART_LIMIT" |
  "EDGE_BELOW_COST" | "NO_EXECUTABLE_QUOTE";

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, v) => {
    if (typeof v === "bigint") return v.toString();
    if (v && typeof v === "object" && !Array.isArray(v))
      return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]));
    return v;
  });
}

export function minimumOut(d: Depth, amount: bigint, costBudgetPips: bigint) {
  const retained = PIPS - costBudgetPips;
  if (retained <= 0n) return 1n;
  return ceilDiv(amount * d.mid.numerator * retained, d.mid.denominator * PIPS);
}

export function executable(d: Depth, cap: bigint, limitBps: number) {
  return d.quotes.filter(q => q.amountIn <= cap && q.amountOut > 0n &&
    q.impactPips <= BigInt(limitBps) * 100n).sort((a,b) => a.amountIn > b.amountIn ? -1 : 1);
}

export function decide(s: Signal, c: Config, d: Depth) {
  if (!isAddressEqual(s.assetIn, d.assetIn) || !isAddressEqual(s.assetOut, d.assetOut) ||
      s.desired !== d.desired) throw Error("Signal and snapshot mismatch");
  if (!Number.isSafeInteger(c.maxParts) || c.maxParts < 1 || c.perSwapCap <= 0n ||
      !Number.isInteger(c.impactLimitBps) || c.impactLimitBps < 0 || c.impactLimitBps > d.impactLimitBps ||
      !Number.isSafeInteger(s.expectedEdgeBps) || !Number.isSafeInteger(c.minEdgeBps) ||
      c.minEdgeBps < 0) throw Error("Invalid policy or insufficient measured impact range");

  const reasons: Reason[] = [];
  const budget = (BigInt(s.expectedEdgeBps) - BigInt(c.minEdgeBps)) * 100n;
  const impactBudget = BigInt(d.fee) + BigInt(c.impactLimitBps) * 100n;
  function finish(action: Action, quotes: Quote[]) {
    const legs: Leg[] = quotes.map(q => ({ amountIn: q.amountIn,
      amountOutMinimum: minimumOut(d, q.amountIn, budget < impactBudget ? budget : impactBudget) }));
    const amountIn = legs.reduce((n, leg) => n + leg.amountIn, 0n);
    const decision = { action, signal: s, config: c, blockNumber: d.blockNumber, pool: d.pool,
      fee: d.fee, amountIn, count: legs.length, legs, reasons };
    const json = canonicalJson(decision);
    return { ...decision, json, decisionHash: keccak256(stringToHex(json)) };
  }
  const full = d.levels.find(row => row.percent === 100)!.quote;
  if (full.impactPips > BigInt(c.impactLimitBps) * 100n) reasons.push("IMPACT_OVER_LIMIT");
  if (s.desired > c.perSwapCap) reasons.push("PER_SWAP_CAP");
  const choices = executable(d, c.perSwapCap, c.impactLimitBps);
  if (!choices.length) {
    reasons.push("NO_EXECUTABLE_QUOTE");
    return finish("SKIP", []);
  }
  let left = s.desired;
  let plan: Quote[] = [];
  while (left && plan.length < c.maxParts) {
    const next = choices.find(q => q.amountIn <= left);
    if (!next) break;
    plan.push(next);
    left -= next.amountIn;
  }
  if (left) {
    reasons.push(plan.length === c.maxParts ? "PART_LIMIT" : "NO_EXECUTABLE_QUOTE");
    plan = [choices[0]];
  }
  if (plan.some(q => BigInt(d.fee) + q.impactPips > budget)) {
    reasons.push("EDGE_BELOW_COST");
    return finish("SKIP", []);
  }
  if (!reasons.length) reasons.push("WITHIN_LIMITS");
  return finish(left ? "REDUCE" : plan.length > 1 ? "SPLIT" : "FULL", plan);
}
