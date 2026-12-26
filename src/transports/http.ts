import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostHeaderValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { type AuthInfo, InMemoryServerEventBus, createMcpHandler } from "@modelcontextprotocol/server";
import { STATUS_URI, createServer } from "../server.js";
import type { Bridge } from "../bridge.js";
import type { EventLog } from "../event-log.js";
import { fileLog, stderrLog } from "../log.js";
import { register, registryFile } from "../registry.js";
import type { Skills } from "../skills.js";
import { WebhookHub, retryDelays } from "../webhooks.js";

export interface HttpOptions {
  bridge: Bridge;
  /** Undefined with `FORGE_SKILLS=0`. */
  skills: Skills | undefined;
  events: EventLog;
  port: number;
  /** Bearer token every request must carry. Defaults to `FORGE_MCP_TOKEN`. Webhook delivery is offered only with one. */
  token?: string;
  /** Bearer token of a proxy that authenticates callers itself and names each one in `x-forge-principal`. Defaults to `FORGE_MCP_PROXY_TOKEN`. */
  proxyToken?: string;
  /** Defaults to a hub configured from `FORGE_MCP_SUBSCRIPTIONS` and `FORGE_MCP_WEBHOOK_INSECURE` when there is a token. */
  webhooks?: WebhookHub;
  /** Binds a free port when `port` is taken, so every server process on a machine has an endpoint. */
  fallbackToFreePort?: boolean;
  /**
   * Directory where this process writes its URL once it listens, see `registry.ts`. With it the process makes up
   * a token, accepts it beside `FORGE_MCP_TOKEN` and writes it there, for a client on the same machine that
   * subscribes by webhook.
   */
  registry?: string;
}

export const PRINCIPAL_HEADER = "x-forge-principal";

const digest = (value: string) => createHash("sha256").update(value).digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

const NAMED_EVENT_METHODS = new Set(["events/poll", "events/stream", "events/subscribe", "events/unsubscribe"]);
const HEADER_MISMATCH = -32020;

/** The value of an `Mcp-Name` header, which is plain or `=?base64?<utf-8>?=`. */
function decodeName(value: string): string {
  const encoded = /^=\?base64\?(.*)\?=$/.exec(value)?.[1];
  return encoded === undefined ? value : Buffer.from(encoded, "base64").toString("utf8");
}

/**
 * SEP-3415 "Streamable HTTP: Routing Headers": an events request that names an event carries the name in
 * `Mcp-Name`. The SDK checks that header only for its own methods. Returns the 400 for a request that fails,
 * and nothing for a request from before 2026-07-28, which has no such header.
 */
export async function eventNameMismatch(request: Request): Promise<Response | undefined> {
  if (request.method !== "POST" || (request.headers.get("mcp-protocol-version") ?? "") < "2026-07-28") return undefined;
  const message = (await request.clone().json().catch(() => undefined)) as { id?: unknown; method?: unknown; params?: { name?: unknown } } | undefined;
  const name = message?.params?.name;
  if (typeof message?.method !== "string" || !NAMED_EVENT_METHODS.has(message.method) || typeof name !== "string") return undefined;
  const header = request.headers.get("mcp-name");
  if (header !== null && decodeName(header.trim()) === name) return undefined;
  const body = header === null ? `the body names ${JSON.stringify(name)} but the Mcp-Name header is absent` : `the Mcp-Name header is ${JSON.stringify(header)} but the body names ${JSON.stringify(name)}`;
  const error = { code: HEADER_MISMATCH, message: `Bad Request: the request headers and body disagree: ${body}`, data: { mismatch: { header: "Mcp-Name", body } } };
  return Response.json({ jsonrpc: "2.0", id: message.id ?? null, error }, { status: 400 });
}

/**
 * Serves `/mcp` over Streamable HTTP. Servers are per request, so resource updates go on the handler's event bus.
 * With a token, a request without `Authorization: Bearer <token>` gets 401, and the caller's principal is
 * `token:` and the first 8 hex digits of the token's SHA-256. A request with the proxy token is from a proxy
 * that has authenticated the caller, and its principal is the `x-forge-principal` header the proxy set.
 * A request with the registry token is authenticated like one with `FORGE_MCP_TOKEN`, and webhook delivery is
 * offered to authenticated callers only.
 *
 * `FORGE_MCP_SUBSCRIPTIONS` is read only by the process that got `port`. A process on a fallback port keeps its
 * subscriptions in memory: the file holds one process's subscriptions and each save replaces it whole.
 */
export function listenHttp({ bridge, skills, events, port, ...opts }: HttpOptions) {
  const host = process.env.FORGE_MCP_HOST ?? "127.0.0.1";
  // FORGE_MCP_ALLOWED_HOSTS adds to the names a client on this machine uses, so the mod's poll of the local URL still passes.
  const added = (process.env.FORGE_MCP_ALLOWED_HOSTS ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "");
  const allowedHosts = [host, "localhost", "127.0.0.1", ...added];
  let token = opts.token ?? process.env.FORGE_MCP_TOKEN;
  const registryToken = opts.registry ? randomBytes(24).toString("hex") : undefined;
  const proxyToken = opts.proxyToken ?? process.env.FORGE_MCP_PROXY_TOKEN;
  const toFile = fileLog();
  const log = toFile ?? stderrLog;
  let fellBack = false;
  let url: string | undefined;
  let unregister: (() => void) | undefined;
  /** This process's registry file, once written. */
  const ownFile = () => (unregister && opts.registry ? registryFile(opts.registry) : undefined);
  // Made once the port is known: only the process that got `port` reads the subscriptions file
  let hub: WebhookHub | undefined;
  const webhooks = (): WebhookHub | undefined => {
    if (opts.webhooks) return opts.webhooks;
    if (!token && !proxyToken && !registryToken) return undefined;
    const file = fellBack ? undefined : process.env.FORGE_MCP_SUBSCRIPTIONS;
    return (hub ??= new WebhookHub(events, { file, insecure: process.env.FORGE_MCP_WEBHOOK_INSECURE === "1", retryDelaysMs: retryDelays(process.env.FORGE_MCP_WEBHOOK_RETRY_MS), log }));
  };
  const tokenAuth = (given: string): AuthInfo => ({ token: given, clientId: `token:${digest(given).toString("hex").slice(0, 8)}`, scopes: [] });
  const bus = new InMemoryServerEventBus((e) => console.error(`[forge-mcp-server] ${e.message}`));
  const handler = createMcpHandler((ctx) => createServer({ bridge, skills, events, servesHttp: () => true, httpUrl: () => url, registryFile: ownFile, webhooks: ctx.authInfo ? webhooks() : undefined, principal: ctx.authInfo?.clientId, log: ctx.authInfo ? log : toFile }), { bus });
  // A request's server is closed by the time a skill is added, so the handler tells the listen subscribers.
  const unlisten = skills?.onListChanged(() => handler.notify.resourcesChanged());
  const nodeHandler = toNodeHandler({ fetch: async (request, options) => (await eventNameMismatch(request)) ?? handler.fetch(request, options) });
  const guard = hostHeaderValidation(allowedHosts);

  /** The caller of a request: undefined for an anonymous caller when no token is configured, false when the request must be refused. */
  const authenticate = (req: IncomingMessage): AuthInfo | undefined | false => {
    const given = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
    const principal = req.headers[PRINCIPAL_HEADER];
    if (proxyToken && same(given, proxyToken) && typeof principal === "string" && principal.trim()) {
      return { token: given, clientId: principal.trim(), scopes: [] };
    }
    if (token && same(given, token)) return tokenAuth(token);
    if (registryToken && same(given, registryToken)) return tokenAuth(registryToken);
    return token || proxyToken ? false : undefined;
  };

  const http = createHttpServer((req, res) => {
    if (!guard(req, res)) return;
    if (!/^\/mcp\/?(\?|$)/.test(req.url ?? "")) {
      res.statusCode = 404;
      res.end("forge-mcp-server: POST /mcp");
      return;
    }
    const auth = authenticate(req);
    if (auth === false) {
      res.writeHead(401, { "www-authenticate": "Bearer" });
      res.end("forge-mcp-server: missing or wrong bearer token");
      return;
    }
    void nodeHandler(Object.assign(req, { auth }), res);
  });
  let settle: (listening: boolean) => void;
  const listening = new Promise<boolean>((resolve) => (settle = resolve));
  // A port that is already taken (another session's server) must not take the stdio server down with it.
  http.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE" && opts.fallbackToFreePort && !fellBack && port !== 0) {
      fellBack = true;
      // The port the user configured keeps the authentication they configured. This one they did not ask for, so it is never open.
      token ??= registryToken;
      http.listen(0, host);
      return;
    }
    console.error(`forge-mcp-server: no HTTP endpoint on ${host}:${port} (${err.code ?? err.message}); events over HTTP are unavailable in this process`);
    settle(false);
  });
  http.on("listening", () => {
    const mode = token || proxyToken ? "bearer token required" : "no authentication";
    url = `http://${host}:${(http.address() as AddressInfo).port}/mcp`;
    console.error(`forge-mcp-server on ${url} (${mode})${fellBack ? `, port ${port} being taken` : ""}; bridge at ${bridge.place}`);
    // Restored subscriptions deliver from the start, before any request
    webhooks();
    if (opts.registry) {
      try {
        unregister = register(opts.registry, { url, source: events.source, pid: process.pid, startedAt: new Date().toISOString(), ...(registryToken && { token: registryToken }) });
      } catch (err) {
        console.error(`forge-mcp-server: could not write to ${opts.registry}: ${(err as Error).message}`);
      }
    }
    settle(true);
  });
  http.listen(port, host);

  return {
    /** Resolves once the port is open, or with false when it could not be opened. */
    listening,
    statusChanged: () => bus.publish({ kind: "resource_updated", uri: STATUS_URI }),
    /** The port in use, once listening. */
    port: () => (http.address() as AddressInfo).port,
    /** The endpoint's URL, once listening. */
    url: () => url,
    registryFile: ownFile,
    close: () => {
      unlisten?.();
      unregister?.();
      http.close();
      void handler.close();
    },
  };
}
