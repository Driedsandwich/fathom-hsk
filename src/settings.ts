// Agent settings: type, validation and defaults. Pure functions, no I/O.

export const PAIRS = ["WHSK/USDT", "WETH/USDT"] as const;
export type PairName = (typeof PAIRS)[number];

export interface Settings {
  pair: PairName;
  maxImpactBps: number;      // Largest price impact allowed for one swap.
  maxTradeUsd: number;       // Largest order (sum of all parts) in USDT.
  maxTradesPerHour: number;  // Largest number of on-chain swaps in a rolling hour.
  minEdgeBps: number;        // Required net edge after fee and impact.
  splitMaxParts: number;     // Largest number of swaps one order may be cut into.
  stopLossBps: number;       // Unrealized loss (vs cost, marked at mid) that starts a staged exit.
}

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  pair: "WHSK/USDT",
  maxImpactBps: 50,
  maxTradeUsd: 1000,
  maxTradesPerHour: 6,
  minEdgeBps: 10,
  splitMaxParts: 4,
  stopLossBps: 300,
});

// Inclusive integer ranges.
export const LIMITS = {
  maxImpactBps: [1, 1000],
  maxTradeUsd: [5, 100_000],
  maxTradesPerHour: [1, 60],
  minEdgeBps: [0, 1000],
  splitMaxParts: [1, 10],
  stopLossBps: [10, 5000],
} as const satisfies Record<Exclude<keyof Settings, "pair">, readonly [number, number]>;

export type NumericKey = keyof typeof LIMITS;
export const NUMERIC_KEYS = Object.keys(LIMITS) as NumericKey[];

export function isPairName(v: unknown): v is PairName {
  return typeof v === "string" && (PAIRS as readonly string[]).includes(v);
}

/** Returns an error text, or null when the value is acceptable for this key. */
export function checkValue(key: keyof Settings, value: unknown): string | null {
  if (key === "pair") return isPairName(value) ? null : `pair must be one of ${PAIRS.join(", ")}`;
  const [lo, hi] = LIMITS[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return `${key} must be a whole number`;
  if (value < lo || value > hi) return `${key} must be between ${lo} and ${hi}`;
  return null;
}

/** Throws on any invalid or unknown field. Missing fields take the default. */
export function validateSettings(input: unknown): Settings {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("settings must be an object");
  const raw = input as Record<string, unknown>;
  const known = new Set<string>(["pair", ...NUMERIC_KEYS]);
  for (const k of Object.keys(raw)) if (!known.has(k)) throw Error(`unknown setting: ${k}`);
  const out: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  for (const k of known) {
    if (raw[k] === undefined) continue;
    const problem = checkValue(k as keyof Settings, raw[k]);
    if (problem) throw Error(problem);
    out[k] = raw[k];
  }
  return out as unknown as Settings;
}

export function tokenOf(pair: PairName): "WHSK" | "WETH" {
  return pair.split("/")[0] as "WHSK" | "WETH";
}
