// Small HTTP mouth for the Fathom agent (screens and other agents call it). node:http only.
// It binds to 127.0.0.1 and does not import hardhat: the caller passes in a ready AgentContext.
//   GET  /api/state    settings, positions, PnL, latest decision, scenario position
//   GET  /api/events   Server-Sent Events (replays from ?since=<seq>, then live)
//   POST /api/chat     {"text": "..."} -> parseChat, settings updated
//   POST /api/run      runs the agent once on the next scenario signal

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { applySettings, runOnce, viewState, type AgentContext, type AgentEvent, type MarketSignal } from "./agent";
import { parseChat } from "./chat";

export const HOST = "127.0.0.1";
const WEB_DIR = resolve(__dirname, "..", "web");
const WEB_FILES: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
};
const MAX_BODY = 16 * 1024;
const LOCAL_CHAIN_ID = 31337;

export interface ServerOptions {
  ctx: AgentContext;
  scenario: MarketSignal[];
  /** One exact browser origin allowed to call the API from another page. Default: none. */
  allowOrigin?: string;
}
export interface FathomServer { server: Server; listen(port?: number): Promise<number>; close(): Promise<void> }

const bigSafe = (_: string, v: unknown) => typeof v === "bigint" ? v.toString() : v;

class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") throw new HttpError(415, "Content-Type must be application/json");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, `body larger than ${MAX_BODY} bytes`);
    chunks.push(chunk as Buffer);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
  catch { throw new HttpError(400, "body is not valid JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new HttpError(400, "body must be a JSON object");
  return parsed as Record<string, unknown>;
}

export function createFathomServer(opts: ServerOptions): FathomServer {
  const { ctx, scenario } = opts;
  let next = 0;
  let running = false;
  const streams = new Set<ServerResponse>();

  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    const text = JSON.stringify(body, bigSafe);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
    res.end(text);
  };

  function stateBody() {
    return { ...viewState(ctx), scenario: { index: next, total: scenario.length, next: scenario[next] ?? null } };
  }

  function sse(req: IncomingMessage, res: ServerResponse, url: URL, cors: Record<string, string>) {
    const since = Number(url.searchParams.get("since") ?? req.headers["last-event-id"] ?? 0) || 0;
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store",
      connection: "keep-alive", ...cors });
    const write = (e: AgentEvent) => res.write(`id: ${e.seq}\nevent: ${e.kind}\ndata: ${JSON.stringify(e, bigSafe)}\n\n`);
    res.write(": fathom events\n\n");
    for (const e of ctx.log.events) if (e.seq > since) write(e);
    const unsubscribe = ctx.log.subscribe(write);
    const beat = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
    beat.unref();
    streams.add(res);
    const done = () => { clearInterval(beat); unsubscribe(); streams.delete(res); };
    req.on("close", done);
    res.on("close", done);
  }

  const server = createServer(async (req, res) => {
    try {
      const host = String(req.headers.host ?? "");
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) throw new HttpError(403, "unexpected Host header");
      const url = new URL(req.url ?? "/", `http://${HOST}`);
      const origin = req.headers.origin;
      const cors: Record<string, string> = opts.allowOrigin && origin === opts.allowOrigin
        ? { "access-control-allow-origin": origin, vary: "Origin" } : {};
      // The screen is served from this server, so its own origin
      // (http://<Host header>) is same-origin and allowed. Other origins still need allowOrigin.
      const sameOrigin = origin === `http://${host}`;
      if (origin && !sameOrigin && !cors["access-control-allow-origin"] && req.method !== "GET")
        throw new HttpError(403, "cross-origin request not allowed");
      if (req.method === "OPTIONS" && cors["access-control-allow-origin"]) {
        res.writeHead(204, { ...cors, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type" });
        return void res.end();
      }
      const route = `${req.method} ${url.pathname}`;
      // Serve the screen (web/) from the same origin. Fixed list only (no path joins from the URL).
      const page = WEB_FILES[url.pathname];
      if (req.method === "GET" && page) {
        const body = await readFile(join(WEB_DIR, page.file));
        res.writeHead(200, { "content-type": page.type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
        return void res.end(body);
      }
      if (route === "GET /api") {
        return send(res, 200, { name: "fathom", routes: ["GET /api/state", "GET /api/events", "POST /api/chat", "POST /api/run"] }, cors);
      }
      if (route === "GET /api/state") return send(res, 200, stateBody(), cors);
      if (route === "GET /api/events") return sse(req, res, url, cors);
      if (route === "POST /api/chat") {
        const body = await readJson(req);
        if (typeof body.text !== "string" || !body.text.trim()) throw new HttpError(400, 'body needs a non-empty "text"');
        if (body.text.length > 1000) throw new HttpError(413, "text longer than 1000 characters");
        const result = parseChat(body.text, ctx.state.settings);
        if (result.changes.length) applySettings(ctx, result.settings, { reason: "chat", changes: result.changes, text: body.text });
        return send(res, 200, result, cors);
      }
      if (route === "POST /api/run") {
        await readJson(req);
        if (await ctx.client.getChainId() !== LOCAL_CHAIN_ID) throw new HttpError(403, "refusing to trade: not the local fork (chainId 31337)");
        if (running) throw new HttpError(409, "a run is already in progress");
        const signal = scenario[next];
        if (!signal) throw new HttpError(409, "scenario finished: no more signals");
        running = true; next++;
        try { return send(res, 200, { result: await runOnce(ctx, signal), state: stateBody() }, cors); }
        finally { running = false; }
      }
      if (["/api", "/api/state", "/api/events", "/api/chat", "/api/run"].includes(url.pathname))
        throw new HttpError(405, "method not allowed");
      throw new HttpError(404, "not found");
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (!res.headersSent) send(res, status, { error: e instanceof Error ? e.message : String(e) });
      else res.end();
    }
  });

  return {
    server,
    listen: (port = 0) => new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, HOST, () => resolve((server.address() as AddressInfo).port));
    }),
    close: () => new Promise(resolve => {
      for (const s of streams) s.end();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
