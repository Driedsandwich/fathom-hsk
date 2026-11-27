import { isAddressEqual, type Address, type PublicClient } from "viem";
import { discoverPools, poolAbi, QUOTER, quoterAbi, tokenAbi } from "./market";

export const PIPS = 1_000_000n;
export function ceilDiv(n: bigint, d: bigint) { return (n + d - 1n) / d; }
export interface Direction { assetIn: Address; assetOut: Address }
export interface Quote {
  amountIn: bigint;
  amountOut: bigint;
  impactPips: bigint; // Mid shortfall after subtracting the nominal fee, rounded up.
  impactBps: number;
}
export interface Depth extends Direction {
  blockNumber: bigint;
  pool: Address;
  fee: number;
  decimalsIn: number;
  decimalsOut: number;
  mid: { numerator: bigint; denominator: bigint }; // raw output units per raw input unit
  desired: bigint;
  lot: bigint;
  impactLimitBps: number;
  levels: { percent: number; quote: Quote }[];
  maxAmountIn: bigint;
  quotes: Quote[];
}
export interface Measure extends Direction {
  desired: bigint;
  impactLimitBps: number;
  fee: number;
  lot?: bigint;
  perSwapCap?: bigint;
  blockNumber?: bigint;
}

export async function measureDepth(client: PublicClient, m: Measure): Promise<Depth> {
  const lot = m.lot ?? 1n;
  if (lot <= 0n || m.desired < lot || m.desired % lot !== 0n ||
      !Number.isInteger(m.impactLimitBps) || m.impactLimitBps < 0 || m.impactLimitBps > 10000 ||
      !Number.isInteger(m.fee) || m.fee < 0 || m.fee >= Number(PIPS) ||
      (m.perSwapCap !== undefined && m.perSwapCap <= 0n)) throw Error("Invalid measurement bounds");
  const blockNumber = m.blockNumber ?? await client.getBlockNumber({ cacheTime: 0 });
  const [match] = await discoverPools(client, m.assetIn, m.assetOut, blockNumber, [m.fee]);
  if (!match) throw Error("No factory pool for this pair and fee");
  const readPool = { address: match.pool, abi: poolAbi, blockNumber };
  const decimals = (address: Address) => client.readContract({ address, abi: tokenAbi, functionName: "decimals", blockNumber });
  const [[sqrt], token0, token1, decimalsIn, decimalsOut] = await Promise.all([
    client.readContract({ ...readPool, functionName: "slot0" }),
    client.readContract({ ...readPool, functionName: "token0" }),
    client.readContract({ ...readPool, functionName: "token1" }), decimals(m.assetIn), decimals(m.assetOut),
  ]);
  const forward = isAddressEqual(m.assetIn, token0);
  if (!sqrt || !isAddressEqual(m.assetOut, forward ? token1 : token0) ||
      !isAddressEqual(m.assetIn, forward ? token0 : token1)) throw Error("Invalid pool state");
  const square = sqrt * sqrt, scale = 1n << 192n;
  const mid = forward ? { numerator: square, denominator: scale } : { numerator: scale, denominator: square };
  const cache = new Map<bigint, Quote>();
  async function quote(amountIn: bigint) {
    const cached = cache.get(amountIn);
    if (cached) return cached;
    const { result: [amountOut] } = await client.simulateContract({
      address: QUOTER, abi: quoterAbi, functionName: "quoteExactInputSingle", blockNumber,
      args: [{ tokenIn: m.assetIn, tokenOut: m.assetOut, amountIn, fee: m.fee, sqrtPriceLimitX96: 0n }],
    });
    const ideal = amountIn * mid.numerator;
    const gap = ideal * (PIPS - BigInt(m.fee)) - amountOut * mid.denominator * PIPS;
    const impactPips = gap > 0n ? ceilDiv(gap, ideal) : 0n;
    const row = { amountIn, amountOut, impactPips, impactBps: Number(impactPips) / 100 };
    cache.set(amountIn, row);
    return row;
  }

  const limit = BigInt(m.impactLimitBps) * 100n;
  const fits = (q: Quote) => q.amountOut > 0n && q.impactPips <= limit;
  const lots = m.desired / lot;
  const levels: Depth["levels"] = [];
  for (const percent of [1, 5, 25, 50, 100]) {
    const count = lots * BigInt(percent) / 100n;
    levels.push({ percent, quote: await quote((count || 1n) * lot) });
  }

  // Output is nondecreasing, but rounded average execution price can have holes.
  // Search the upper half first. Prune only if even its largest output cannot
  // cover the minimum input in that interval at the required execution price.
  async function largest(lo: bigint, hi: bigint): Promise<bigint> {
    if (hi < lo) return 0n;
    const upper = await quote(hi * lot);
    if (fits(upper)) return hi;
    const retained = PIPS - BigInt(m.fee) - limit;
    if (!upper.amountOut || hi === lo) return 0n;
    const possible = retained > 0n
      ? upper.amountOut * mid.denominator * PIPS / (lot * mid.numerator * retained)
      : hi - 1n;
    const end = possible < hi ? possible : hi - 1n;
    if (end < lo) return 0n;
    const half = (lo + end) / 2n;
    return await largest(half + 1n, end) || await largest(lo, half);
  }
  const maxAmountIn = await largest(1n, lots) * lot;
  // Include the precise cap and its tail in the pure planner's quote set.
  const cap = m.perSwapCap ?? m.desired;
  const chunk = (cap < maxAmountIn ? cap : maxAmountIn) / lot * lot;
  if (chunk) {
    await quote(chunk);
    const tail = m.desired % chunk;
    if (tail) await quote(tail);
  }
  return { assetIn: m.assetIn, assetOut: m.assetOut, fee: m.fee, blockNumber, pool: match.pool,
    decimalsIn, decimalsOut, mid, desired: m.desired, lot, impactLimitBps: m.impactLimitBps,
    levels, maxAmountIn, quotes: [...cache.values()].sort((a, b) => a.amountIn < b.amountIn ? -1 : 1) };
}
