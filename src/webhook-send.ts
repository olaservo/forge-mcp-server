import { lookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

export type DeliveryErrorReason = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";

export class DeliveryError extends Error {
  constructor(readonly reason: DeliveryErrorReason) {
    super(reason);
  }
}

/** POSTs a signed body to a callback URL. Rejects with a `DeliveryError` when no HTTP response arrives. */
export type WebhookPost = (url: string, headers: Record<string, string>, body: string) => Promise<{ status: number; body: string }>;

/** GETs a document from a callback URL's origin. Rejects with a `DeliveryError` when no HTTP response arrives. */
export type WebhookGet = (url: string) => Promise<{ status: number; body: string; cacheControl?: string }>;

const MAX_RESPONSE_BYTES = 64 * 1024;
const POST_TIMEOUT_MS = 10_000;

/** Addresses a callback must not resolve to: the IANA special-purpose ranges. */
const notPublic = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) notPublic.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 127], ["64:ff9b::", 96], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as const) notPublic.addSubnet(net, prefix, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  return family !== 0 && !notPublic.check(address, family === 6 ? "ipv6" : "ipv4");
}

/** DNS lookup that fails when any resolved address is not public. The socket connects to the address checked here. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, options, (err, address, family) => {
    const addresses = Array.isArray(address) ? address.map((a) => a.address) : [address];
    if (!err && !addresses.every(isPublicAddress)) {
      callback(Object.assign(new Error(`${hostname} resolves to a non-public address`), { code: "ECONNREFUSED" }), "", 4);
      return;
    }
    (callback as (...args: unknown[]) => void)(err, address, family);
  });
};

/** Why a request got no HTTP response. */
export function reasonOf(err: unknown): DeliveryErrorReason {
  if (err instanceof DeliveryError) return err.reason;
  const code = String((err as { code?: unknown })?.code ?? "");
  if (code === "ETIMEDOUT" || code === "ESOCKETTIMEDOUT") return "timeout";
  if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) return "tls_error";
  return "connection_refused";
}

type Response = { status: number; body: string; cacheControl?: string };

/** One request to a callback's host: https only, no redirects, addresses checked when the socket connects. */
function send({ insecure, timeoutMs }: { insecure: boolean; timeoutMs: number }, method: "GET" | "POST", url: string, headers: Record<string, string>, body?: string): Promise<Response> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const host = target.hostname.replace(/^\[|\]$/g, "");
    if (!insecure && (target.protocol !== "https:" || (isIP(host) !== 0 && !isPublicAddress(host)))) {
      reject(new DeliveryError("connection_refused"));
      return;
    }
    const request = target.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request(
      target,
      {
        method,
        headers: body === undefined ? headers : { ...headers, "content-length": String(Buffer.byteLength(body)) },
        timeout: timeoutMs,
        ...(insecure ? {} : { lookup: publicLookup }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size <= MAX_RESPONSE_BYTES) return void chunks.push(chunk);
          // A body over the limit is answered as empty, so the rest of it is not read.
          resolve({ status: res.statusCode ?? 0, body: "", cacheControl: res.headers["cache-control"] });
          req.destroy();
        });
        res.on("end", () => {
          const cacheControl = res.headers["cache-control"];
          resolve({ status: res.statusCode ?? 0, body: size > MAX_RESPONSE_BYTES ? "" : Buffer.concat(chunks).toString("utf8"), cacheControl });
        });
        res.on("error", (err) => reject(new DeliveryError(reasonOf(err))));
      },
    );
    req.on("timeout", () => req.destroy(new DeliveryError("timeout")));
    // The socket's timeout starts again with each byte, so an answer that trickles in needs a limit on the whole request.
    const deadline = setTimeout(() => req.destroy(new DeliveryError("timeout")), timeoutMs);
    req.on("close", () => clearTimeout(deadline));
    req.on("error", (err) => reject(new DeliveryError(reasonOf(err))));
    req.end(body);
  });
}

/**
 * The default `WebhookPost`: https only, no redirects, addresses checked when the socket connects.
 * `insecure` also allows http and non-public addresses, for a receiver on the same machine.
 */
export function webhookPost({ insecure = false, timeoutMs = POST_TIMEOUT_MS } = {}): WebhookPost {
  return (url, headers, body) => send({ insecure, timeoutMs }, "POST", url, headers, body);
}

/** The default `WebhookGet`, over the same path as `webhookPost`. */
export function webhookGet({ insecure = false, timeoutMs = POST_TIMEOUT_MS } = {}): WebhookGet {
  return (url) => send({ insecure, timeoutMs }, "GET", url, { accept: "application/json" });
}
