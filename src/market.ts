import { getAddress, parseAbi, type Address, type PublicClient, zeroAddress } from "viem";

const address = (s: string) => getAddress(s.toLowerCase());
export const FACTORY = address("0x972cA9D1662F5e029cD18327D29026532E84c742");
export const ROUTER = address("0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3");
export const QUOTER = address("0x1095A23A4812185344D9abd5143191D8a3A7E36f");
export const TOKENS = {
  WHSK: address("0xB210D2120d57b758EE163cFfb43e73728c471Cf1"),
  USDT: address("0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029"),
  WETH: address("0xefd4bC9afD210517803f293ABABd701CaeeCdfd0"),
  "USDC.e": address("0x054ed45810DbBAb8B27668922D110669c9D88D0a"),
  WBTC: address("0x6119CA49a79f5825C8B345F8d7aC36B272565b14"),
} as const;
export const tokenAbi = parseAbi([
  "function decimals() view returns (uint8)",
  "function deposit() payable",
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
  "function allowance(address,address) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
]);
const factoryAbi = parseAbi([
  "function getPool(address,address,uint24) view returns (address)",
]);
export const poolAbi = parseAbi([
  "function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
]);
export const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256,uint160,uint32,uint256)",
]);
export async function discoverPools(client: PublicClient, a: Address, b: Address, blockNumber: bigint,
  tiers: readonly number[] = [100, 500, 3000, 10000]) {
  const pools = await Promise.all(tiers.map(async fee => {
    const pool = await client.readContract({ address: FACTORY, abi: factoryAbi, functionName: "getPool",
      args: [a, b, fee], blockNumber });
    return { fee, pool };
  }));
  return pools.filter(p => p.pool !== zeroAddress);
}
