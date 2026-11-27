// Starts the local fork world and the Fathom HTTP mouth on 127.0.0.1.
//   npm run serve              (port 8297, or FATHOM_PORT=...)
//   FATHOM_ALLOW_ORIGIN=http://127.0.0.1:5173 npm run serve   (lets one other local page call the API)
import { resolve } from "node:path";
import { applySettings, DEFAULT_SCENARIO } from "../src/agent";
import { createFathomServer } from "../src/server";
import { DEFAULT_SETTINGS } from "../src/settings";
import { setupAgentEnv } from "./agent-env";

async function main() {
  const ctx = await setupAgentEnv({ eventsFile: resolve(__dirname, "../out/serve-events.jsonl") });
  applySettings(ctx, DEFAULT_SETTINGS, { reason: "initial" });
  const port = Number(process.env.FATHOM_PORT ?? 8297);
  const app = createFathomServer({ ctx, scenario: DEFAULT_SCENARIO, allowOrigin: process.env.FATHOM_ALLOW_ORIGIN });
  const bound = await app.listen(port);
  console.log(`fathom listening on http://127.0.0.1:${bound}  (local fork 31337 only; Ctrl-C to stop)`);
  await new Promise<void>(done => { process.once("SIGINT", done); process.once("SIGTERM", done); });
  await app.close();
}
main().catch(e => { console.error(e); process.exitCode = 1; });
