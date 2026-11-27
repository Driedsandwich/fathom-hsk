import assert from "node:assert/strict";
import hre from "hardhat";
import { formatUnits, isAddressEqual, keccak256, parseAbi, parseEventLogs, stringToHex,
  toHex, zeroHash, type Abi, type Address, type Hex } from "viem";
import { checkFork, client, wallet, balance, marketBook, examples, showDepth, unit, verifiedDecimals } from "../scripts/fork";
import { measureDepth, type Depth } from "../src/depth";
import { decide } from "../src/decide";
import { planStoploss } from "../src/stoploss";
import { FACTORY, QUOTER, ROUTER, TOKENS, tokenAbi } from "../src/market";

const owner: Address = "0x000000000000000000000000000000000000a101";
const agent: Address = "0x000000000000000000000000000000000000a102";
const { WHSK, USDT } = TOKENS;
const eventAbi = parseAbi(["event Executed(bytes32 indexed decisionHash,address indexed assetIn,address indexed assetOut,uint256 amountIn,uint256 amountOut)"]);
const pair = [WHSK, USDT];
const send = (method: string, params: unknown[] = []) => hre.network.provider.send(method, params);
async function mined(hash: Hex) {
  const receipt = await client.getTransactionReceipt({ hash });
  assert.equal(receipt.status, "success");
  return receipt;
}

describe("HSKSwap depth agent | Hardhat fork", function () {
  let block: bigint, book: Depth, guard: Address, abi: Abi, snapshot: string;
  async function write(account: Address, address: Address, contractAbi: Abi, functionName: string,
    args: unknown[] = [], value = 0n) {
    return mined(await wallet.writeContract({ account, address, abi: contractAbi, functionName, args,
      value, chain: null, gas: 4_000_000n }));
  }
  const vault = (who: Address, fn: string, args: unknown[] = []) => write(who, guard, abi, fn, args);
  const view = (fn: string, args: unknown[]) => client.readContract({address: guard, abi, functionName: fn, args});
  const swap = (who: Address, amount = unit("100"), minimum = 1n, a = WHSK, b = USDT) =>
    vault(who, "swapExactInputSingle", [a, b, book.fee, amount, minimum, zeroHash]);
  const config = (single: bigint, daily: bigint) => vault(owner, "setConfig",
    [pair, [single, 1000000000000n], [daily, 1000000000000n]]);
  async function execute(plan: ReturnType<typeof decide>) {
    assert.ok(plan.legs.length);
    for (const leg of plan.legs) {
      const before = await balance(USDT, guard);
      const receipt = await vault(agent, "swapExactInputSingle", [WHSK, USDT, book.fee,
        leg.amountIn, leg.amountOutMinimum, plan.decisionHash]);
      const events = parseEventLogs({ abi: eventAbi, logs: receipt.logs, eventName: "Executed" });
      assert.equal(events.length, 1);
      const [e] = events;
      assert.ok(isAddressEqual(e.address, guard));
      assert.equal(e.args.decisionHash, plan.decisionHash);
      assert.ok(isAddressEqual(e.args.assetIn, WHSK) && isAddressEqual(e.args.assetOut, USDT));
      assert.equal(e.args.amountIn, leg.amountIn);
      assert.equal(e.args.amountOut, await balance(USDT, guard) - before);
      assert.ok(e.args.amountOut >= leg.amountOutMinimum);
      assert.equal(await client.readContract({address: WHSK, abi: tokenAbi, functionName: "allowance",
        args: [guard, ROUTER]}), 0n);
      console.log(`    Executed block=${receipt.blockNumber} hash=${plan.decisionHash} in=${formatUnits(leg.amountIn,18)} WHSK out=${formatUnits(e.args.amountOut,6)} USDT`);
    }
  }

  before(async function () {
    block = await checkFork();
    console.log(`    upstream=177 block=${block} fork=31337`);
    const result = await marketBook("WHSK", block);
    assert.ok(result);
    book = result;
    showDepth("WHSK/USDT", book);
    for (const address of [owner, agent]) {
      await send("hardhat_setBalance", [address, toHex(unit("100000"))]);
      await send("hardhat_impersonateAccount", [address]);
    }
    const artifact = await hre.artifacts.readArtifact("DepthGuard");
    abi = artifact.abi;
    const deployed = await mined(await wallet.deployContract({account: owner, abi, chain: null,
      bytecode: artifact.bytecode as Hex, args: [agent, ROUTER], gas: 4_000_000n}));
    assert.ok(deployed.contractAddress);
    guard = deployed.contractAddress;
    await config(unit("10000"), unit("50000"));
    await write(owner, WHSK, tokenAbi, "deposit", [], unit("51000"));
    await write(owner, WHSK, tokenAbi, "approve", [guard, unit("50000")]);
    await vault(owner, "deposit", [WHSK, unit("50000")]);
    await vault(owner, "setPaused", [false]);
    const seed = book.levels[0].quote;
    await swap(agent, seed.amountIn, seed.amountOut);
    snapshot = await send("evm_snapshot");
  });
  afterEach(async function () {
    assert.equal(await send("evm_revert", [snapshot]), true);
    snapshot = await send("evm_snapshot");
  });

  it("reads deployed code, token decimals, and the funded two-asset vault", async function () {
    for (const address of [FACTORY, ROUTER, QUOTER, book.pool]) {
      const code = await client.getCode({ address, blockNumber: block });
      assert.ok(code && code !== "0x");
    }
    const digits = await verifiedDecimals(block);
    console.log("    decimals", digits);
    assert.deepEqual(digits, { WHSK: 18, USDT: 6, WETH: 18, "USDC.e": 6, WBTC: 8 });
    for (const a of pair) {
      assert.ok(await balance(a, guard) > 0n);
      assert.equal(await view("managed", [a]), await balance(a, guard));
    }
  });
  it("measures the WETH/USDT ladder and verifies its maximum and next lot", async function () {
    const d = await marketBook("WETH", block);
    if (!d) return this.skip();
    showDepth("WETH/USDT", d);
    assert.equal(d.levels.length, 5);
    assert.ok(d.maxAmountIn > 0n && d.maxAmountIn < d.desired);
    const at = d.quotes.find(q => q.amountIn === d.maxAmountIn)!;
    assert.ok(at.impactBps <= d.impactLimitBps);
    const next = await measureDepth(client, {...d, desired: d.maxAmountIn + d.lot});
    assert.ok(next.levels[4].quote.impactBps > d.impactLimitBps);
    assert.equal(next.maxAmountIn, d.maxAmountIn);
  });
  it("inverts slot0 mid and quotes USDT -> WHSK at the same block", async function () {
    const reverse = await measureDepth(client, {assetIn: USDT, assetOut: WHSK, fee: book.fee,
      desired: 100000000n, lot: 1000000n, impactLimitBps: 100, blockNumber: block});
    assert.equal(reverse.mid.numerator, book.mid.denominator);
    assert.equal(reverse.mid.denominator, book.mid.numerator);
    assert.ok(reverse.levels[4].quote.amountOut > unit("100"));
  });
  it("produces four decisions with reproducible hashes, reasons and net edge checks", function () {
    const plans = examples(book);
    assert.deepEqual(plans.map(p => p.action), ["FULL", "REDUCE", "SPLIT", "SKIP"]);
    assert.ok(plans[1].reasons.includes("IMPACT_OVER_LIMIT"));
    assert.ok(plans[3].reasons.includes("EDGE_BELOW_COST"));
    assert.deepEqual(examples(book), plans);
    for (const p of plans) {
      assert.equal(p.decisionHash, keccak256(stringToHex(p.json)));
      for (const leg of p.legs) {
        assert.ok(leg.amountOutMinimum > 0n);
        assert.ok(leg.amountOutMinimum <= book.quotes.find(q => q.amountIn === leg.amountIn)!.amountOut);
      }
    }
    const policy = plans[0].config;
    const edge = book.levels[4].quote.impactBps + book.fee / 100 + policy.minEdgeBps;
    const withEdge = (expectedEdgeBps: number) => decide({...plans[0].signal, expectedEdgeBps}, policy, book);
    assert.equal(withEdge(Math.ceil(edge)).action, "FULL");
    assert.equal(withEdge(Math.ceil(edge)-1).action, "SKIP");
  });
  for (const action of ["FULL", "SPLIT"] as const) {
    it(`settles every ${action} leg via SwapRouter02 and checks Executed`, async function () {
      const current = await marketBook("WHSK", await client.getBlockNumber());
      assert.ok(current);
      const plan = examples(current).find(p => p.action === action)!;
      assert.equal(plan.count, action === "FULL" ? 1 : 4);
      await execute(plan);
    });
  }
  it("reverts above the single cap", async function () {
    await assert.rejects(swap(agent, unit("10001")), /SINGLE_CAP/);
  });
  it("preserves daily spend across reconfiguration and resets the limit at UTC midnight", async function () {
    const now = (await client.getBlock()).timestamp;
    const day = now / 86400n;
    const spent = await view("spent", [WHSK, day]) as bigint;
    assert.ok(spent > 0n);
    await config(unit("10000"), spent + unit("10"));
    await assert.rejects(swap(agent, unit("11")), /DAILY_CAP/);
    assert.equal(await view("spent", [WHSK, day]), spent);
    await send("evm_setNextBlockTimestamp", [Number((day + 1n) * 86400n)]);
    await swap(agent, unit("11"));
    assert.equal(await view("spent", [WHSK, day + 1n]), unit("11"));
  });
  it("reverts while paused", async function () {
    await vault(owner, "setPaused", [true]);
    await assert.rejects(swap(agent), /PAUSED/);
  });
  it("reverts when the owner trades or the agent attempts owner operations", async function () {
    await assert.rejects(swap(owner), /AGENT/);
    for (const [fn, args] of [["setPaused", [true]], ["withdraw", [WHSK, 1n]],
      ["deposit", [WHSK, 1n]], ["setConfig", [pair,[1n,1n],[2n,2n]]]] as const)
      await assert.rejects(vault(agent, fn, [...args]), /OWNER/);
  });
  it("reverts on a zero minimum, wrong pair, and unattainable output", async function () {
    await assert.rejects(swap(agent, unit("100"), 0n), /ZERO_MIN/);
    await assert.rejects(swap(agent, unit("100"), 1n, WHSK, TOKENS.WETH), /PAIR/);
    const before = await balance(WHSK, guard);
    await assert.rejects(swap(agent, unit("100"), 10n**24n), /Too little received|OUTPUT/);
    assert.equal(await balance(WHSK, guard), before);
  });
  it("withdraws to the owner and excludes unsolicited transfers from the trading budget", async function () {
    const managed = await view("managed", [WHSK]) as bigint;
    const before = await balance(WHSK, owner);
    await vault(owner, "withdraw", [WHSK, managed]);
    assert.equal(await balance(WHSK, owner), before + managed);
    await write(owner, WHSK, tokenAbi, "transfer", [guard, unit("200")]);
    await assert.rejects(swap(agent), /DEPOSIT/);
  });
  it("stages a triggered stop by depth and retains the unsold mark-to-mid loss when no lot fits", async function () {
    const d = await measureDepth(client, {...book, impactLimitBps: 10});
    assert.ok(d.maxAmountIn > 0n && d.maxAmountIn < d.desired);
    const mark = d.desired * d.mid.numerator / d.mid.denominator;
    const policy = { costBasisOut: 2n*mark, triggerBps: 1000, perSwapCap: d.desired, maxStages: 10 };
    const staged = planStoploss(d, policy);
    assert.equal(staged.status, "STAGED");
    assert.ok(staged.legs.length > 1 && staged.legs.every(leg => leg.amountIn <= d.maxAmountIn));
    assert.equal(staged.remaining, 0n);
    assert.equal(planStoploss(d, {...policy, costBasisOut: mark}).status, "HOLD");
    const dry = await measureDepth(client, {...book, lot: unit("2500"), impactLimitBps: 1});
    const stuck = planStoploss(dry, policy);
    assert.equal(stuck.status, "UNEXITABLE");
    assert.deepEqual([stuck.remaining, stuck.unrealizedLossOut], [d.desired, mark]);
    console.log(`    stop stages=${staged.legs.map(l=>formatUnits(l.amountIn,18)).join("+")} WHSK; unexitable=${formatUnits(stuck.remaining,18)} WHSK; unrealizedLoss=${formatUnits(stuck.unrealizedLossOut,6)} USDT`);
  });
  it("splits solely on depth with the same signal and no per-swap restriction", async function () {
    const d = await measureDepth(client, {...book, impactLimitBps: 10});
    const base = examples(book)[0];
    const split = decide(base.signal, {...base.config, impactLimitBps: 10}, d);
    assert.equal(split.action, "SPLIT");
    assert.deepEqual(split.reasons, ["IMPACT_OVER_LIMIT"]);
    assert.equal(split.legs[0].amountIn, d.maxAmountIn);
    assert.equal(split.amountIn, base.signal.desired);
    console.log(`    impact-only SPLIT: ${split.legs.map(l=>formatUnits(l.amountIn,18)).join("+")} WHSK`);
  });
  it("reports residual quantity and proportional loss after a partially executable stop", async function () {
    // A single lot rounds down to zero micro-USDT at this block.
    const lot = unit("0.00001");
    const d = await measureDepth(client, {...book, lot, desired: lot * 3n, perSwapCap: lot * 2n, impactLimitBps: 4000});
    const stop = planStoploss(d, { costBasisOut: 6n, triggerBps: 1000, perSwapCap: lot * 2n, maxStages: 3 });
    assert.equal(stop.status, "UNEXITABLE");
    assert.deepEqual(stop.legs.map(l=>l.amountIn), [lot * 2n]);
    assert.equal(stop.remaining, lot);
    assert.equal(stop.unrealizedLossOut, 1n);
  });
});
