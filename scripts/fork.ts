import hre from "hardhat";
import { createPublicClient, createWalletClient, custom, formatUnits, parseUnits, type Address } from "viem";
import { decide, type Config, type Signal } from "../src/decide";
import { measureDepth, type Depth } from "../src/depth";
import { discoverPools, TOKENS, tokenAbi } from "../src/market";

const transport = custom(hre.network.provider, { retryCount: 0 });
export const client = createPublicClient({ transport, cacheTime: 0 });
export const wallet = createWalletClient({ transport });
export const unit = (n: string) => parseUnits(n, 18);
export async function checkFork() {
  if (hre.network.name !== "hardhat" || await client.getChainId() !== 31337)
    throw Error("Local Hardhat fork (31337) required");
  const meta = await hre.network.provider.send("hardhat_metadata");
  if (meta.forkedNetwork?.chainId !== 177) throw Error("Expected HSK fork upstream (177)");
  return BigInt(meta.forkedNetwork.forkBlockNumber);
}

export async function marketBook(symbol: "WHSK" | "WETH", blockNumber: bigint) {
  const assetIn = TOKENS[symbol], assetOut = TOKENS.USDT;
  const pools = await discoverPools(client, assetIn, assetOut, blockNumber);
  console.log(`getPool ${symbol}/USDT @${blockNumber}: ${pools.map(p => p.fee + "=" + p.pool).join(", ") || "none in probed tiers"}`);
  if (!pools.length) return;
  // Prefer the verified demo tier when present.
  const { fee } = pools.find(p => p.fee === 3000) ?? pools[0];
  return measureDepth(client, { assetIn, assetOut, fee, blockNumber,
    desired: symbol === "WHSK" ? unit("10000") : unit("2"),
    lot: symbol === "WHSK" ? unit("100") : unit("0.02"), impactLimitBps: 100 });
}

export function showDepth(title: string, d: Depth) {
  const midScaled = d.mid.numerator * 10n ** BigInt(d.decimalsIn + 12) /
    (d.mid.denominator * 10n ** BigInt(d.decimalsOut));
  console.log(`${title} | block=${d.blockNumber} fee=${d.fee} mid=${formatUnits(midScaled, 12)} max=${formatUnits(d.maxAmountIn, d.decimalsIn)} limit=${d.impactLimitBps}bps`);
  console.table(d.levels.map(({ percent, quote: q }) => ({
    pct: percent, amountIn: formatUnits(q.amountIn, d.decimalsIn),
    amountOut: formatUnits(q.amountOut, d.decimalsOut), impactBps: q.impactBps,
  })));
}

export function examples(d: Depth) {
  const signal: Signal = { assetIn: d.assetIn, assetOut: d.assetOut, desired: d.desired, expectedEdgeBps: 180 };
  const config: Config = { impactLimitBps: d.impactLimitBps, perSwapCap: d.desired, maxParts: 4, minEdgeBps: 10 };
  return [
    decide(signal, config, d),
    decide(signal, { ...config, impactLimitBps: 10, maxParts: 1 }, d),
    decide(signal, { ...config, perSwapCap: d.desired / 4n }, d),
    decide({ ...signal, expectedEdgeBps: 20 }, config, d),
  ];
}

export async function verifiedDecimals(blockNumber: bigint) {
  const result: Record<string, number> = {};
  for (const [s, address] of Object.entries(TOKENS))
    result[s] = await client.readContract({ address, abi: tokenAbi, functionName: "decimals", blockNumber });
  return result;
}

export const balance = (address: Address, account: Address) =>
  client.readContract({address, abi: tokenAbi, functionName: "balanceOf", args: [account]});
