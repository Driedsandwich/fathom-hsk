// Plain-English settings chat. A fixed set of phrase patterns, no language model.
// parseChat never mutates `current`; it returns a new settings object.

import { checkValue, isPairName, LIMITS, NUMERIC_KEYS, PAIRS, type NumericKey, type Settings } from "./settings";

export interface Change { key: keyof Settings; from: number | string; to: number | string }
export interface ChatResult {
  settings: Settings;
  changes: Change[];
  reply: string;
  understood: boolean;      // At least one phrase was recognised (even if it changed nothing).
  rejected: string[];       // Recognised but refused, with the reason.
}

/**
 * Plug-in point for a language model. Interface only: nothing in this repo implements
 * or calls it. Any implementation must stop at `maxCalls`; parseChat's own patterns
 * stay the first and the default path, and their output is re-validated with checkValue.
 */
export interface ChatInterpreter {
  readonly maxCalls: number;
  callsMade(): number;
  interpret(text: string, current: Settings): Promise<Partial<Settings> | null>;
}

export const CHAT_EXAMPLES = [
  "keep impact under 50 bps",
  "at most 3 trades an hour",
  "max 600 USDT per trade",
  "trade WETH/USDT",
  "split into at most 3 parts",
  "require at least 20 bps edge",
  "stop loss at 5%",
  "be more careful",
  "be more aggressive",
];

const LABEL: Record<keyof Settings, string> = {
  pair: "pair",
  maxImpactBps: "max impact (bps)",
  maxTradeUsd: "max trade size (USDT)",
  maxTradesPerHour: "max trades per hour",
  minEdgeBps: "min edge (bps)",
  splitMaxParts: "max split parts",
  stopLossBps: "stop loss (bps)",
};

const NUM = String.raw`(\d+(?:\.\d+)?)`;
const BPS_UNIT = String.raw`(bps|bp|basis\s+points?|%|percent|pct)`;

function bps(value: string, unit: string): number {
  const n = Number(value);
  return Math.round(/^(%|percent|pct)$/.test(unit) ? n * 100 : n);
}

function clauses(text: string): string[] {
  return text.toLowerCase()
    .replace(/(?<=\d),(?=\d{3}\b)/g, "")          // 1,000 -> 1000
    .split(/\.(?!\d)|(?<!\d)\.|[;,\n!?]+|\band\b|\bbut\b|\bthen\b|\balso\b/)
    .map(c => c.trim()).filter(Boolean);
}

type Proposal = { key: keyof Settings; value: number | string };

export function parseChat(text: string, current: Settings): ChatResult {
  const proposals: Proposal[] = [];
  const rejected: string[] = [];
  let understood = false;
  let relative = null as "careful" | "aggressive" | "both" | null;

  const propose = (key: keyof Settings, value: number | string) => {
    understood = true;
    proposals.push({ key, value });
  };

  for (const c of clauses(String(text ?? ""))) {
    let m: RegExpMatchArray | null;

    // Pair. "trade WETH/USDT", "switch to whsk/usdt", "use the WETH pool".
    if ((m = c.match(/\b([a-z][a-z0-9.]*)\s*\/\s*usdt\b/))) {
      const name = `${m[1].toUpperCase()}/USDT`;
      if (isPairName(name)) propose("pair", name);
      else { understood = true; rejected.push(`pair ${name} is not supported (supported: ${PAIRS.join(", ")})`); }
      continue;
    }
    if ((m = c.match(/\b(?:trade|switch to|use|move to|go to)\s+(?:the\s+)?(whsk|weth)\b/))) {
      propose("pair", `${m[1].toUpperCase()}/USDT`);
      continue;
    }

    // Trades per hour (checked before "parts" so "3 swaps an hour" is not read as parts).
    if ((m = c.match(new RegExp(String.raw`(\d+)\s*(?:trades?|swaps?|orders?)\s*(?:an|a|per|each|/)\s*hour`)))) {
      propose("maxTradesPerHour", Number(m[1]));
      continue;
    }

    // Switching splitting off (before "stop", so "stop splitting" is not a stop loss).
    if (/\b(?:don'?t|do not|never|no|without|stop)\s+split|\bno splitting\b|\bwithout splitting\b/.test(c)) {
      propose("splitMaxParts", 1);
      continue;
    }

    // Price impact.
    if (/\bimpact\b|\bslippage\b/.test(c)) {
      const fwd = c.match(new RegExp(String.raw`\b(?:impact|slippage)\b\D{0,30}?${NUM}\s*${BPS_UNIT}`));
      const rev = c.match(new RegExp(String.raw`${NUM}\s*${BPS_UNIT}\s*(?:of\s+)?(?:price\s+)?(?:impact|slippage)\b`));
      const hit = fwd ?? rev;
      if (hit) propose("maxImpactBps", bps(hit[1], hit[2]));
      continue;
    }

    // Stop loss.
    if (/\bstop\b/.test(c)) {
      const hit = c.match(new RegExp(String.raw`\bstop\b\D{0,25}?${NUM}\s*${BPS_UNIT}`));
      if (hit) propose("stopLossBps", bps(hit[1], hit[2]));
      continue;
    }

    // Minimum edge.
    if (/\bedge\b/.test(c)) {
      const fwd = c.match(new RegExp(String.raw`\bedge\b\D{0,25}?${NUM}\s*${BPS_UNIT}`));
      const rev = c.match(new RegExp(String.raw`${NUM}\s*${BPS_UNIT}\s*(?:of\s+)?(?:net\s+)?(?:expected\s+)?edge\b`));
      const hit = fwd ?? rev;
      if (hit) propose("minEdgeBps", bps(hit[1], hit[2]));
      continue;
    }

    // Split parts.
    if ((m = c.match(new RegExp(String.raw`${NUM}\s*(?:parts?|pieces?|chunks?|slices?|legs?)\b`)))) {
      propose("splitMaxParts", Math.round(Number(m[1])));
      continue;
    }

    // Trade size in USDT.
    const sizes = [
      String.raw`${NUM}\s*(?:usdt|usd|dollars?)\s*(?:per|a|each|/)\s*(?:trade|order|swap)`,
      String.raw`\$\s*${NUM}\s*(?:per|a|each|/)\s*(?:trade|order|swap)`,
      String.raw`\b(?:trade|order)\s+size\b\D{0,20}?\$?\s*${NUM}`,
      String.raw`\bmax(?:imum)?\s+(?:trade|order)\b\D{0,12}?\$?\s*${NUM}`,
      String.raw`\b(?:cap|limit|keep)\s+(?:each\s+)?(?:trade|order)s?\s+(?:to|at|under|below)\s+\$?\s*${NUM}`,
    ];
    let sized = false;
    for (const pattern of sizes) {
      if ((m = c.match(new RegExp(pattern)))) { propose("maxTradeUsd", Math.round(Number(m[1]))); sized = true; break; }
    }
    if (sized) continue;

    // Relative moves. Applied after the absolute values of the same message.
    if (/\b(?:more|bit more|little more)\s+(?:careful|cautious|conservative|safe)\b|\bplay (?:it )?safe\b|\bbe (?:careful|cautious|conservative)\b/.test(c)) {
      understood = true;
      relative = relative && relative !== "careful" ? "both" : "careful";
      continue;
    }
    if (/\b(?:more|bit more|little more)\s+(?:aggressive|bold|risky)\b|\bbe (?:aggressive|bold)\b/.test(c)) {
      understood = true;
      relative = relative && relative !== "aggressive" ? "both" : "aggressive";
      continue;
    }
  }

  const next: Settings = { ...current };
  const changes: Change[] = [];
  const setIfValid = (key: keyof Settings, value: number | string) => {
    const problem = checkValue(key, value);
    if (problem) { rejected.push(problem); return; }
    (next as unknown as Record<string, unknown>)[key] = value;
  };
  for (const p of proposals) setIfValid(p.key, p.value);   // last mention of a key wins

  if (relative === "both") rejected.push("asked to be both more careful and more aggressive; left as is");
  else if (relative) {
    const clamp = (k: NumericKey, v: number) => Math.min(LIMITS[k][1], Math.max(LIMITS[k][0], Math.round(v)));
    const careful = relative === "careful";
    next.maxImpactBps = clamp("maxImpactBps", next.maxImpactBps * (careful ? 0.5 : 2));
    next.maxTradeUsd = clamp("maxTradeUsd", next.maxTradeUsd * (careful ? 0.5 : 2));
    next.maxTradesPerHour = clamp("maxTradesPerHour", next.maxTradesPerHour * (careful ? 0.5 : 2));
    next.minEdgeBps = clamp("minEdgeBps", careful ? next.minEdgeBps + 10 : next.minEdgeBps - 5);
    next.stopLossBps = clamp("stopLossBps", next.stopLossBps * (careful ? 0.75 : 1.5));
  }

  for (const key of ["pair", ...NUMERIC_KEYS] as (keyof Settings)[])
    if (next[key] !== current[key]) changes.push({ key, from: current[key], to: next[key] });

  let reply: string;
  if (!understood) {
    reply = `I did not recognise that, so nothing changed. Try, for example: ${CHAT_EXAMPLES.map(e => `"${e}"`).join(", ")}.`;
  } else {
    const parts: string[] = [];
    if (changes.length) parts.push("Updated: " + changes.map(c => `${LABEL[c.key]} ${c.from} -> ${c.to}`).join("; ") + ".");
    else if (!rejected.length) parts.push("Understood, but those settings already have these values.");
    if (rejected.length) parts.push("Not applied: " + rejected.join("; ") + ".");
    reply = parts.join(" ");
  }
  return { settings: next, changes, reply, understood, rejected };
}
