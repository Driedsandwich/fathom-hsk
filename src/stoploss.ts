import { executable, minimumOut, type Leg } from "./decide";
import type { Depth } from "./depth";

export interface StopPolicy {
  costBasisOut: bigint; // Total acquisition cost of depth.desired, in assetOut base units.
  triggerBps: number;
  perSwapCap: bigint;
  maxStages: number;
}
export function planStoploss(d: Depth, p: StopPolicy) {
  if (p.costBasisOut <= 0n || p.perSwapCap <= 0n || !Number.isInteger(p.triggerBps) ||
      p.triggerBps < 0 || p.triggerBps > 10000 || !Number.isSafeInteger(p.maxStages) ||
      p.maxStages < 1) throw Error("Invalid stop policy");
  const mark = d.desired * d.mid.numerator / d.mid.denominator;
  const loss = mark < p.costBasisOut ? p.costBasisOut - mark : 0n;
  let remaining = d.desired;
  const legs: Leg[] = [];
  function result(status: "HOLD" | "STAGED" | "UNEXITABLE" | "REQUOTE" | "STAGE_LIMIT") {
    return { status, legs, remaining, unrealizedLossOut: loss * remaining / d.desired };
  }
  if (!loss || loss * 10000n < p.costBasisOut * BigInt(p.triggerBps)) return result("HOLD");
  const choices = executable(d, p.perSwapCap, d.impactLimitBps);
  const cost = BigInt(d.fee) + BigInt(d.impactLimitBps) * 100n;
  while (remaining && legs.length < p.maxStages) {
    const q = choices.find(q => q.amountIn <= remaining);
    if (!q) {
      const available = p.perSwapCap < remaining ? p.perSwapCap : remaining;
      const measured = d.quotes.filter(row => row.amountIn <= available).length;
      const proven = d.maxAmountIn === 0n || BigInt(measured) === available / d.lot;
      return result(proven ? "UNEXITABLE" : "REQUOTE");
    }
    legs.push({ amountIn: q.amountIn, amountOutMinimum: minimumOut(d, q.amountIn, cost) });
    remaining -= q.amountIn;
  }
  return result(remaining ? "STAGE_LIMIT" : "STAGED");
}
