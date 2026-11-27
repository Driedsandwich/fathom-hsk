// Builds the agent's world on the local Hardhat fork (chainId 31337 only):
// one DepthGuard per pair, funded with USDT, agent = Hardhat default account #1.
import hre from "hardhat";
import { encodeAbiParameters, keccak256, pad, toHex, type Address, type Hex } from "viem";
import { createState, EventLog, type AgentContext } from "../src/agent";
import { ROUTER, TOKENS, tokenAbi } from "../src/market";
import { DEFAULT_SETTINGS, PAIRS, tokenOf, type PairName } from "../src/settings";
import { checkFork, client, wallet } from "./fork";

// Hardhat's well-known default accounts #0 and #1 (derived from its public default mnemonic).
// config has `accounts: []`, so they are used by impersonation: no private key is read or written.
export const OWNER: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
export const AGENT: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const send = (method: string, params: unknown[] = []) => hre.network.provider.send(method, params);

/** USDT keeps balances in the mapping at storage slot 0 (found by probing on this fork). Local fork only. */
async function creditUsdt(to: Address, amount: bigint) {
  const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [to, 0n]));
  await send("hardhat_setStorageAt", [TOKENS.USDT, slot, pad(toHex(amount), { size: 32 })]);
  const got = await client.readContract({ address: TOKENS.USDT, abi: tokenAbi, functionName: "balanceOf", args: [to] });
  if (got !== amount) throw Error("USDT funding by storage write did not take effect");
}

export interface EnvOptions { usdtPerVault?: bigint; eventsFile?: string; now?: () => number }

export async function setupAgentEnv(opts: EnvOptions = {}): Promise<AgentContext> {
  await checkFork();     // refuses anything but the 31337 fork of chain 177
  const usdtPerVault = opts.usdtPerVault ?? 5_000_000_000n;   // 5,000 USDT
  for (const a of [OWNER, AGENT]) {
    await send("hardhat_setBalance", [a, toHex(10n ** 24n)]);
    const code = await client.getCode({ address: a });
    if (code && code !== "0x") await send("hardhat_setCode", [a, "0x"]);   // drop any delegation code on the fork copy
    await send("hardhat_impersonateAccount", [a]);
  }
  const artifact = await hre.artifacts.readArtifact("DepthGuard");
  const write = async (address: Address, abi: unknown, functionName: string, args: unknown[]) => {
    const hash = await wallet.writeContract({ account: OWNER, address, abi: abi as never, functionName,
      args, chain: null, gas: 4_000_000n } as never);
    const r = await client.getTransactionReceipt({ hash });
    if (r.status !== "success") throw Error(`${functionName} failed`);
  };
  await creditUsdt(OWNER, usdtPerVault * BigInt(PAIRS.length));
  const venues = {} as Record<PairName, Address>;
  const startCash = {} as Record<PairName, bigint>;
  for (const pair of PAIRS) {
    const token = TOKENS[tokenOf(pair)];
    const hash = await wallet.deployContract({ account: OWNER, abi: artifact.abi, bytecode: artifact.bytecode as Hex,
      args: [AGENT, ROUTER], chain: null, gas: 4_000_000n });
    const guard = (await client.getTransactionReceipt({ hash })).contractAddress;
    if (!guard) throw Error("DepthGuard deployment failed");
    const big = 10n ** 30n;
    await write(guard, artifact.abi, "setConfig", [[TOKENS.USDT, token], [big, big], [big, big]]);
    await write(TOKENS.USDT, tokenAbi, "approve", [guard, usdtPerVault]);
    await write(guard, artifact.abi, "deposit", [TOKENS.USDT, usdtPerVault]);
    await write(guard, artifact.abi, "setPaused", [false]);
    venues[pair] = guard;
    startCash[pair] = usdtPerVault;
  }
  const log = new EventLog({ file: opts.eventsFile, truncate: true, now: opts.now });
  const ctx: AgentContext = { client, wallet, agent: AGENT, venues, state: createState(DEFAULT_SETTINGS, startCash),
    log, now: opts.now ?? Date.now, fees: {} };
  return ctx;
}
