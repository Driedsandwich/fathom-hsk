import { formatUnits } from "viem";
import { decide } from "../src/decide";
import { measureDepth } from "../src/depth";
import { checkFork, client, examples, marketBook, showDepth, verifiedDecimals } from "./fork";

async function main() {
  const block = await checkFork();
  console.log("chainId=31337 upstream=177", await verifiedDecimals(block));
  for (const symbol of ["WHSK", "WETH"] as const) {
    const d = await marketBook(symbol, block);
    if (!d) {
      if (symbol === "WHSK") throw Error("Missing WHSK/USDT pool");
      continue;
    }
    showDepth(symbol + "/USDT", d);
    if (symbol === "WHSK") {
      const [full, , capped, skip] = examples(d);
      const tight = await measureDepth(client, { ...d, impactLimitBps: 10 });
      const policy = { ...full.config, impactLimitBps: 10 };
      const reduced = decide(full.signal, { ...policy, maxParts: 1 }, tight);
      const split = decide(full.signal, policy, tight);
      console.table([full, reduced, split, capped, skip].map(x => ({
        action: x.action, limitBps: x.config.impactLimitBps, amountIn: formatUnits(x.amountIn, d.decimalsIn),
        count: x.count, inputs: x.legs.map(leg => formatUnits(leg.amountIn, d.decimalsIn)).join(" / "),
        minimums: x.legs.map(leg => formatUnits(leg.amountOutMinimum, d.decimalsOut)).join(" / "),
        reasons: x.reasons.join(","), hash: x.decisionHash,
      })));
    }
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
