import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { ProtocolError } from "@modelcontextprotocol/server";
import type { EventLog, EventOccurrence } from "./event-log.js";
import { sealSeq, setupS } from "./hpke.js";
import type { ActivityLog } from "./log.js";
import { type DeliveryErrorReason, type WebhookGet, type WebhookPost, reasonOf, webhookGet, webhookPost } from "./webhook-send.js";

/**
 * Webhook delivery for MCP Events (SEP-3415, "Webhook-Based Delivery"), written against what the
 * ChatGPT client accepts (developers.openai.com/plugins/build/mcp-events, read 2026-11-11). Two choices follow
 * ChatGPT where it differs from the SEP: `webhook-id` is the event's `eventId`, and `events/unsubscribe` of an
 * unknown subscription succeeds. `gap` and `terminated` envelopes are never sent; ChatGPT does not accept them.
 */
export const INVALID_PARAMS = -32602;
export const NOT_FOUND = -32023;
export const FORBIDDEN = -32024;
export const RESOURCE_EXHAUSTED = -32025;
export const UNSUPPORTED = -32026;
export const CALLBACK_ENDPOINT_ERROR = -32027;

/**
 * The one scheme `delivery.encryption` takes: RFC 9180 base mode with DHKEM(X25519, HKDF-SHA256), HKDF-SHA256 and
 * AES-128-GCM. SEP-3415 does not define payload encryption. This is the experiment in issue 9.
 */
export const ENCRYPTION_SCHEME = "hpke-x25519-sha256-aes128gcm";
const AES_128_GCM = 1;

const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const MIN_TTL_MS = 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const VERIFIED_FOR_MS = 24 * 60 * 60 * 1000;
/** Where a receiver's origin lists the path prefixes that take MCP webhook deliveries (SEP-3415, "Endpoint verification"). */
const RECEIVER_DOCUMENT = "/.well-known/mcp-webhook-receiver.json";
/** How long an origin's receiver document, or its absence, is kept: this without `max-age`, and at most the second. */
const RECEIVERS_FOR_MS = 5 * 60 * 1000;
const MAX_RECEIVERS_FOR_MS = 60 * 60 * 1000;
const ROTATION_GRACE_MS = 5 * 60 * 1000;
const MAX_SUBSCRIPTIONS = 100;
/** Subscription ids whose abandoned deliveries are remembered for a later subscribe. */
const MAX_UNREPORTED = 1000;
/** POSTs under way to one subscription at a time. A replay can hold every retained event. */
const MAX_POSTS = 4;

/** The path prefixes in a receiver document's body, or none when it is not one. */
function receiversIn(body: string): string[] {
  try {
    const { receivers } = JSON.parse(body) as { receivers?: unknown };
    return Array.isArray(receivers) ? receivers.filter((prefix): prefix is string => typeof prefix === "string" && prefix.startsWith("/")) : [];
  } catch {
    return [];
  }
}

/** A prefix covers the paths under it, whole segments only. */
const covers = (prefix: string, path: string) => path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);

/** A callback path for the log, with each segment of 16 characters or more cut to its first 4, since a mailbox hook token is a path segment. */
export const loggedPath = (path: string) => path.split("/").map((segment) => (segment.length >= 16 ? `${segment.slice(0, 4)}…` : segment)).join("/");

function maxAgeMs(cacheControl: string | undefined): number | undefined {
  if (cacheControl === undefined) return undefined;
  if (/(^|,)\s*no-(store|cache)\s*(,|$)/i.test(cacheControl)) return 0;
  const seconds = /(^|,)\s*max-age=(\d+)/i.exec(cacheControl)?.[2];
  return seconds === undefined ? undefined : Number(seconds) * 1000;
}

/** A Standard Webhooks symmetric secret: `whsec_` and the base64 of 24 to 64 bytes. */
export function isSigningSecret(secret: unknown): secret is string {
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) return false;
  const encoded = secret.slice(6);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
  const size = Buffer.from(encoded, "base64").length;
  return size >= 24 && size <= 64;
}

/** The base64url of a 32-byte X25519 public key that a payload can be sealed to. */
function isPublicKey(key: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) return false;
  try {
    setupS(AES_128_GCM, Buffer.from(key, "base64url"), Buffer.alloc(0));
    return true;
  } catch {
    return false;
  }
}

/** Standard Webhooks `v1` signature over `<id>.<timestamp>.<body>`. */
export function sign(secret: string, id: string, timestamp: number, body: string): string {
  const key = Buffer.from(secret.slice(6), "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${canonical(record[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Deterministic over the subscription key `(principal, url, name, arguments)`. */
export function subscriptionId(principal: string, url: string, name: string, args: Record<string, unknown>): string {
  return `sub_${createHash("sha256").update(canonical([principal, url, name, args])).digest("hex").slice(0, 16)}`;
}

interface Subscription {
  id: string;
  principal: string;
  url: string;
  name: string;
  arguments: Record<string, unknown>;
  secret: string;
  /** The secret replaced by a refresh, still signed with until `until`. */
  previous?: { secret: string; until: number };
  /** The client's public key, in base64url. With it, `data` is sealed to the key in every delivery. */
  encryption?: Encryption;
  /** Epoch ms, or null for no expiry. */
  expiresAt: number | null;
  lastDeliveryAt?: string;
  lastError?: DeliveryErrorReason | null;
  failedSince?: string;
  /** Deliveries given up on since the last refresh. */
  abandoned?: number;
  /** A delivery has succeeded since the last failure, with `abandoned` still to report. */
  recovered?: boolean;
}

interface Encryption {
  scheme: string;
  publicKey: string;
}

export interface SubscribeParams {
  name: string;
  arguments?: Record<string, unknown> | null;
  delivery: { mode?: string; url: string; secret?: string; encryption?: Encryption };
  /** Absent asks for the default lifetime, null for no expiry. */
  ttlMs?: number | null;
  /** The client's last persisted position. A new or lapsed subscription replays from it. */
  cursor?: string | null;
  maxAgeMs?: number;
}

export interface SubscribeResult {
  id: string;
  refreshBefore: string | null;
  cursor: string;
  truncated: boolean;
  /** The encryption in effect after the call. Absent when deliveries are sent in the clear. */
  delivery?: { encryption: { scheme: string } };
  deliveryStatus?: { active: true; lastDeliveryAt: string | null; lastError: DeliveryErrorReason | null; failedSince?: string; abandoned?: number };
}

/** The position of an event in the log. */
const seqOf = (event: EventOccurrence) => Number(event.eventId.slice(event.eventId.lastIndexOf("-") + 1));

/** Reads `FORGE_MCP_WEBHOOK_RETRY_MS`: the waits before the second and later attempts, in ms, separated by commas. */
export function retryDelays(value: string | undefined): number[] | undefined {
  if (!value?.trim()) return undefined;
  const waits = value.split(",").map((part) => Number(part.trim()));
  if (waits.every((wait) => Number.isFinite(wait) && wait >= 0)) return waits;
  console.error(`[forge-mcp-server] FORGE_MCP_WEBHOOK_RETRY_MS is not a list of waits in ms: ${value}`);
  return undefined;
}

export interface WebhookOptions {
  post?: WebhookPost;
  /** Reads an origin's receiver document. With `post` given and this left out, no document is read. */
  get?: WebhookGet;
  /** JSON file that keeps subscriptions across restarts. It holds the signing secrets. Without it, no-expiry requests get a finite grant. */
  file?: string;
  /** Allow http and non-public callback addresses. */
  insecure?: boolean;
  /** Waits before the second and later attempts of a delivery. */
  retryDelaysMs?: number[];
  now?: () => number;
  /** Receives one line per subscribe, unsubscribe and delivery attempt. Nothing is logged without it. */
  log?: ActivityLog;
}

/**
 * Holds webhook subscriptions and POSTs each emitted event to the ones that match.
 * Cursors are the event log's. The one in a payload or a subscribe result is the SEP's watermark: every event
 * at or before it has been delivered to this subscription or given up on. A new or lapsed subscription that
 * names a cursor gets the retained events after it, and a new one gets the event of the pending ask. A refresh is `truncated` when a delivery was abandoned
 * since the last one, or when its cursor is from before a restart.
 */
export class WebhookHub {
  private readonly subs = new Map<string, Subscription>();
  /** `(principal, url)` pairs that passed the verification handshake, with the time the result lapses. */
  private readonly verified = new Map<string, number>();
  /** Subscription ids with a verification request under way, which count towards the limit. */
  private readonly verifying = new Map<string, number>();
  private readonly inFlight = new Set<Promise<void>>();
  /** Per subscription, the deliveries that have failed and are still being retried. */
  private readonly retrying = new Map<string, number>();
  /** Per subscription, the events not yet delivered or given up on. */
  private readonly pending = new Map<string, Set<EventOccurrence>>();
  /** Per subscription, the POSTs under way and the deliveries waiting for a turn, longest wait first. */
  private readonly posting = new Map<string, { under: number; waiting: (() => void)[] }>();
  /**
   * Per subscription id, the position of the oldest abandoned event that no subscribe result has reported.
   * It outlives the subscription, so a client that resubscribes after a lapse still learns of the gap.
   */
  private readonly unreported = new Map<string, number>();
  private readonly events: EventLog;
  private readonly post: WebhookPost;
  private readonly get: WebhookGet | undefined;
  /** Per origin, the prefixes its receiver document lists and when to read it again. */
  private readonly receivers = new Map<string, { prefixes: string[]; until: number }>();
  private readonly insecure: boolean;
  private readonly file: string | undefined;
  private readonly retryDelaysMs: number[];
  private readonly now: () => number;
  private readonly log: ActivityLog;

  constructor(source: EventLog, opts: WebhookOptions = {}) {
    this.events = source;
    this.insecure = opts.insecure ?? false;
    this.post = opts.post ?? webhookPost({ insecure: this.insecure });
    this.get = opts.get ?? (opts.post ? undefined : webhookGet({ insecure: this.insecure }));
    this.file = opts.file;
    this.retryDelaysMs = opts.retryDelaysMs ?? [1000, 5000, 25_000];
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
    this.load();
    source.onEmit((event) => this.dispatch(event));
  }

  get size(): number {
    return this.subs.size;
  }

  /** Resolves when every delivery started so far has finished or been given up on. */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all(this.inFlight);
  }

  async subscribe(principal: string, params: SubscribeParams): Promise<SubscribeResult> {
    const { url, secret, encryption } = this.checked(params.delivery);
    const args = params.arguments ?? {};
    const id = subscriptionId(principal, url, params.name, args);
    const now = this.now();
    this.dropExpired(now);
    this.checkLimit(id);
    await this.verifyCallback(principal, id, url, secret, now);
    // Read after the handshake, during which the subscription can be removed or deliveries can fail.
    const existing = this.subs.get(id);
    // A refresh cannot turn encryption off. The client unsubscribes first.
    if (existing?.encryption && !encryption) {
      throw new ProtocolError(INVALID_PARAMS, "The subscription is encrypted, so a refresh must carry delivery.encryption");
    }

    const lifetime = this.lifetimeMs(params.ttlMs);
    const expiresAt = lifetime === null ? null : now + lifetime;
    const rotated = existing && existing.secret !== secret ? { secret: existing.secret, until: now + ROTATION_GRACE_MS } : existing?.previous;
    // A refresh with another key replaces the key.
    const key = encryption && { scheme: encryption.scheme, publicKey: encryption.publicKey };
    const sub: Subscription = { ...existing, id, principal, url, name: params.name, arguments: args, secret, previous: rotated, encryption: key, expiresAt };
    const status = existing ? this.report(sub) : undefined;
    this.subs.set(id, sub);
    this.save();
    const cursor = params.cursor ?? null;
    const truncated = this.replay(sub, existing !== undefined, cursor, params.maxAgeMs);
    if (!existing) this.sendPendingAsk(sub, cursor);
    this.log(`webhook ${existing ? "refresh" : "subscribe"} ${id} ${params.name} principal=${principal} expires=${expiresAt === null ? "never" : new Date(expiresAt).toISOString()}${key ? ` encryption=${key.scheme}` : ""}`);

    return {
      id,
      refreshBefore: expiresAt === null ? null : new Date(expiresAt).toISOString(),
      cursor: this.watermark(id),
      truncated,
      ...(key ? { delivery: { encryption: { scheme: key.scheme } } } : {}),
      ...(status ? { deliveryStatus: status } : {}),
    };
  }

  /** The callback, secret and key of a subscribe request, or the error that refuses them. */
  private checked(delivery: SubscribeParams["delivery"]): { url: string; secret: string; encryption?: Encryption } {
    const { url, secret, mode, encryption } = delivery;
    if (mode !== undefined && mode !== "webhook") {
      throw new ProtocolError(UNSUPPORTED, "Unsupported", { feature: "deliveryMode", value: mode });
    }
    if (encryption && encryption.scheme !== ENCRYPTION_SCHEME) {
      throw new ProtocolError(UNSUPPORTED, "Unsupported", { feature: "encryption", value: encryption.scheme });
    }
    if (encryption && !isPublicKey(encryption.publicKey)) {
      throw new ProtocolError(INVALID_PARAMS, "delivery.encryption.publicKey must be the base64url of a 32-byte X25519 public key");
    }
    if (!URL.canParse(url) || (new URL(url).protocol !== "https:" && !this.insecure)) {
      throw new ProtocolError(INVALID_PARAMS, "delivery.url must be an https URL");
    }
    if (!isSigningSecret(secret)) {
      throw new ProtocolError(INVALID_PARAMS, "delivery.secret must be whsec_ followed by the base64 of 24 to 64 bytes");
    }
    return { url, secret, encryption };
  }

  /** Refuses a subscription past the limit. One whose callback is being verified counts towards it. */
  private checkLimit(id: string): void {
    const claimed = this.subs.size + [...this.verifying.keys()].filter((key) => !this.subs.has(key)).length;
    if (!this.subs.has(id) && !this.verifying.has(id) && claimed >= MAX_SUBSCRIPTIONS) {
      throw new ProtocolError(RESOURCE_EXHAUSTED, "ResourceExhausted", { limit: "subscriptions", max: MAX_SUBSCRIPTIONS });
    }
  }

  /** Verifies the callback for the principal, by its receiver document or the handshake, unless an earlier result still holds. */
  private async verifyCallback(principal: string, id: string, url: string, secret: string, now: number): Promise<void> {
    const pair = `${principal}\n${url}`;
    if ((this.verified.get(pair) ?? 0) > now) return;
    this.verifying.set(id, (this.verifying.get(id) ?? 0) + 1);
    try {
      if (!(await this.published(url))) await this.verify(id, url, secret);
    } finally {
      const left = this.verifying.get(id)! - 1;
      if (left > 0) this.verifying.set(id, left);
      else this.verifying.delete(id);
    }
    this.verified.set(pair, now + VERIFIED_FOR_MS);
  }

  /** What a refresh says of the deliveries since the last one. */
  private report(sub: Subscription): NonNullable<SubscribeResult["deliveryStatus"]> {
    const status = { active: true as const, lastDeliveryAt: sub.lastDeliveryAt ?? null, lastError: sub.lastError ?? null, ...(sub.failedSince ? { failedSince: sub.failedSince } : {}), ...(sub.abandoned ? { abandoned: sub.abandoned } : {}) };
    // This refresh reports the abandoned deliveries, so the next one starts clean if delivery has worked since.
    if (sub.recovered && !this.retrying.get(sub.id)) {
      sub.lastError = null;
      delete sub.failedSince;
    }
    delete sub.recovered;
    delete sub.abandoned;
    return status;
  }

  /** Starts the retained events after the cursor for a new subscription. Returns whether events before it were lost. */
  private replay(sub: Subscription, refresh: boolean, cursor: string | null, maxAgeMs: number | undefined): boolean {
    const lost = this.unreported.get(sub.id);
    this.unreported.delete(sub.id);
    if (refresh) return lost !== undefined || (cursor !== null && !this.events.issued(cursor));
    if (cursor === null) return false;
    const replay = this.events.poll(sub.name, cursor, Number.MAX_SAFE_INTEGER, maxAgeMs);
    for (const event of replay.events) this.start(sub, event);
    // An abandoned event at or before the cursor is not in the replay.
    return replay.truncated || (lost !== undefined && Number(cursor.split(":")[1]) >= lost);
  }

  /**
   * Sends a new subscription the ask that is still pending, unless its cursor is past it. A subscription
   * read from the file is not new. The event keeps its eventId, so a receiver that has it already can drop it.
   */
  private sendPendingAsk(sub: Subscription, cursor: string | null): void {
    const ask = this.events.pending(sub.name);
    if (ask && !(cursor !== null && this.events.issued(cursor) && Number(cursor.split(":")[1]) >= seqOf(ask))) this.start(sub, ask);
  }

  /** Removes the subscription with this key. Returns whether one existed. */
  unsubscribe(principal: string, params: { name: string; arguments?: Record<string, unknown> | null; delivery: { url: string } }): boolean {
    const removed = this.subs.delete(subscriptionId(principal, params.delivery.url, params.name, params.arguments ?? {}));
    if (removed) this.save();
    this.log(`webhook unsubscribe ${params.name} principal=${principal} ${removed ? "removed" : "unknown"}`);
    return removed;
  }

  /** Null is no expiry, which is granted only when subscriptions are kept in a file. */
  private lifetimeMs(ttlMs: number | null | undefined): number | null {
    if (ttlMs === null) return this.file === undefined ? MAX_TTL_MS : null;
    return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, ttlMs ?? DEFAULT_TTL_MS));
  }

  /** Whether the callback's origin lists its path in a receiver document, which verifies it with no challenge. */
  private async published(url: string): Promise<boolean> {
    if (!this.get) return false;
    const { origin, pathname } = new URL(url);
    const now = this.now();
    let known = this.receivers.get(origin);
    if (!known || known.until <= now) {
      let prefixes: string[] = [];
      let keptMs = RECEIVERS_FOR_MS;
      try {
        const response = await this.get(origin + RECEIVER_DOCUMENT);
        if (response.status === 200) {
          prefixes = receiversIn(response.body);
          keptMs = Math.min(maxAgeMs(response.cacheControl) ?? RECEIVERS_FOR_MS, MAX_RECEIVERS_FOR_MS);
        }
      } catch {
        // No document: the handshake decides.
      }
      known = { prefixes, until: now + keptMs };
      this.receivers.set(origin, known);
    }
    const covered = known.prefixes.some((prefix) => covers(prefix, pathname));
    if (covered) this.log(`webhook receiver document at ${origin} covers ${loggedPath(pathname)}`);
    return covered;
  }

  private async verify(id: string, url: string, secret: string): Promise<void> {
    const challenge = randomBytes(24).toString("base64url");
    const fail = (reason: DeliveryErrorReason) => new ProtocolError(CALLBACK_ENDPOINT_ERROR, "CallbackEndpointError", { reason });
    let response: { status: number; body: string };
    try {
      const body = JSON.stringify({ type: "verification", challenge });
      response = await this.post(url, this.headers(id, `msg_verification_${randomBytes(12).toString("base64url")}`, [secret], body), body);
    } catch (err) {
      throw fail(reasonOf(err));
    }
    if (response.status >= 500) throw fail("http_5xx");
    if (response.status < 200 || response.status >= 300) throw fail("http_4xx");
    let echoed: unknown;
    try {
      echoed = (JSON.parse(response.body) as { challenge?: unknown }).challenge;
    } catch {
      echoed = undefined;
    }
    const expected = Buffer.from(challenge);
    const given = Buffer.from(typeof echoed === "string" ? echoed : "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw fail("challenge_failed");
  }

  private headers(subscription: string, id: string, secrets: string[], body: string): Record<string, string> {
    const timestamp = Math.floor(this.now() / 1000);
    return {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": secrets.map((s) => sign(s, id, timestamp, body)).join(" "),
      "x-mcp-subscription-id": subscription,
    };
  }

  private dispatch(event: EventOccurrence): void {
    this.dropExpired(this.now());
    for (const sub of this.subs.values()) {
      if (sub.name === event.name) this.start(sub, event);
    }
  }

  /** The body of a delivery. With a key, `data` is sealed to it and the other fields stay in the clear. */
  private body(sub: Subscription, event: EventOccurrence, cursor: string): string {
    if (!sub.encryption) return JSON.stringify({ ...event, cursor });
    const { data, ...clear } = event;
    // The subscription id header is not signed. With the id in `info`, a delivery moved to another subscription does not open.
    const context = setupS(AES_128_GCM, Buffer.from(sub.encryption.publicKey, "base64url"), Buffer.from(`mcp-events v1 ${sub.id}`));
    const aad = Buffer.from(`${event.eventId}\n${event.name}\n${event.timestamp}`);
    const ct = sealSeq(AES_128_GCM, context, 0, aad, Buffer.from(JSON.stringify(data)));
    return JSON.stringify({ ...clear, cursor, encrypted: { enc: context.enc.toString("base64url"), ct: ct.toString("base64url") } });
  }

  /** Starts the delivery of `event` to `sub`, unless one is already under way. */
  private start(sub: Subscription, event: EventOccurrence): void {
    const pending = this.pending.get(sub.id) ?? new Set();
    if (pending.has(event)) return;
    this.pending.set(sub.id, pending.add(event));
    const delivery = this.deliver(sub, event).finally(() => {
      pending.delete(event);
      if (pending.size === 0 && this.pending.get(sub.id) === pending) this.pending.delete(sub.id);
      this.inFlight.delete(delivery);
    });
    this.inFlight.add(delivery);
  }

  private abandon(sub: Subscription, event: EventOccurrence): void {
    sub.abandoned = (sub.abandoned ?? 0) + 1;
    this.unreported.set(sub.id, Math.min(this.unreported.get(sub.id) ?? Infinity, seqOf(event)));
    if (this.unreported.size <= MAX_UNREPORTED) return;
    // Past the limit, the oldest record of a subscription that no longer exists is dropped.
    for (const id of this.unreported.keys()) {
      if (this.subs.has(id)) continue;
      this.unreported.delete(id);
      return;
    }
  }

  /** The position at or before which every event has been delivered to this subscription or given up on. */
  private watermark(id: string, sending?: EventOccurrence): string {
    let oldest: EventOccurrence | undefined;
    // A replay can add events older than one already under way, so the set is not in log order.
    for (const event of this.pending.get(id) ?? []) if (!oldest || seqOf(event) < seqOf(oldest)) oldest = event;
    if (oldest && oldest !== sending) return this.events.cursorBefore(oldest);
    return sending ? this.events.cursorAfter(sending) : this.events.head();
  }

  /** Takes one of the subscription's `MAX_POSTS` turns to POST. Answers a promise to wait for when none is free. */
  private turn(id: string): Promise<void> | undefined {
    const posts = this.posting.get(id) ?? { under: 0, waiting: [] };
    this.posting.set(id, posts);
    if (posts.under < MAX_POSTS) {
      posts.under++;
      return undefined;
    }
    return new Promise((resolve) => posts.waiting.push(resolve));
  }

  /** Gives a turn back. It goes to the delivery that has waited longest. */
  private turnOver(id: string): void {
    const posts = this.posting.get(id);
    if (!posts) return;
    const next = posts.waiting.shift();
    if (next) next();
    else if (--posts.under === 0) this.posting.delete(id);
  }

  /**
   * One event to one subscription. Each attempt is signed again, and sealed again when the subscription has a key.
   * 410, 413 and a body over 256 KiB are not retried. A delivery given up on is counted in `abandoned`.
   * A 410 refuses the one delivery, and the subscription stays as it was (SEP-3415, "Webhook event delivery").
   */
  private async deliver(sub: Subscription, event: EventOccurrence): Promise<void> {
    const id = sub.id;
    let failed = false;
    const retried = (by: number) => this.retrying.set(id, (this.retrying.get(id) ?? 0) + by);
    try {
      for (let attempt = 0; ; attempt++) {
        // With a turn free the POST starts in the call that started the delivery. The wait before a retry holds no turn.
        const turn = this.turn(id);
        if (turn) await turn;
        let status: number | undefined;
        let error: DeliveryErrorReason;
        try {
          // A refresh replaces the stored object, so read it again before and after each attempt.
          const current = this.subs.get(id);
          if (!current || (current.expiresAt !== null && current.expiresAt <= this.now())) return;
          const secrets = [current.secret, ...(current.previous && current.previous.until > this.now() ? [current.previous.secret] : [])];
          const body = this.sendable(current, event);
          if (body === undefined) return;
          ({ status, error } = await this.attempt(current, event, secrets, body, attempt));
        } finally {
          this.turnOver(id);
        }
        const latest = this.subs.get(id);
        if (!latest) return;
        if (status !== undefined && status >= 200 && status < 300) {
          if (failed) retried(-1);
          failed = false;
          this.delivered(latest);
          return;
        }
        if (!failed) retried(1);
        failed = true;
        latest.lastError = error;
        delete latest.recovered;
        latest.failedSince ??= new Date(this.now()).toISOString();
        const wait = this.retryDelaysMs[attempt];
        if (status === 410 || status === 413 || wait === undefined) {
          this.abandon(latest, event);
          console.error(`[forge-mcp-server] webhook delivery of ${event.eventId} to ${id} failed: ${error}`);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, wait).unref());
      }
    } finally {
      if (failed) retried(-1);
      if (!this.retrying.get(id)) this.retrying.delete(id);
    }
  }

  /** The body to send, or undefined after giving up on an event that cannot be sealed or is too large. */
  private sendable(sub: Subscription, event: EventOccurrence): string | undefined {
    let body: string | undefined;
    try {
      body = this.body(sub, event, this.watermark(sub.id, event));
    } catch {
      // A key read from the file that cannot be sealed to. The event is not sent in the clear.
    }
    // Measured on the body as sent. A sealed one is about a third larger than its `data`.
    if (body !== undefined && Buffer.byteLength(body) <= MAX_BODY_BYTES) return body;
    this.abandon(sub, event);
    console.error(`[forge-mcp-server] ${event.name} ${event.eventId} ${body === undefined ? "could not be sealed for" : "is over 256 KiB as sent to"} ${sub.id} and was not delivered`);
    return undefined;
  }

  /** One POST of the event. Answers the status, when there was one, and what to record if it is not a success. */
  private async attempt(sub: Subscription, event: EventOccurrence, secrets: string[], body: string, attempt: number): Promise<{ status?: number; error: DeliveryErrorReason }> {
    const { name, eventId } = event;
    const started = Date.now();
    const note = (result: string | number) => this.log(`webhook delivery ${name} ${eventId} to ${sub.id} attempt ${attempt + 1}: ${result} in ${Date.now() - started} ms`);
    try {
      const { status } = await this.post(sub.url, this.headers(sub.id, eventId, secrets, body), body);
      note(status);
      return { status, error: status >= 500 ? "http_5xx" : "http_4xx" };
    } catch (err) {
      const error = reasonOf(err);
      note(error);
      return { error };
    }
  }

  /** Records a delivery that the callback accepted. */
  private delivered(sub: Subscription): void {
    sub.lastDeliveryAt = new Date(this.now()).toISOString();
    // An earlier event may still be failing, or lost and not yet reported by a refresh.
    if (this.retrying.get(sub.id)) return;
    if (sub.abandoned) {
      sub.recovered = true;
    } else {
      sub.lastError = null;
      delete sub.failedSince;
    }
  }

  private dropExpired(now: number): void {
    let dropped = false;
    for (const [id, sub] of this.subs) {
      if (sub.expiresAt !== null && sub.expiresAt <= now) dropped = this.subs.delete(id) || dropped;
    }
    if (dropped) this.save();
  }

  private load(): void {
    if (!this.file || !existsSync(this.file)) return;
    try {
      const stored = JSON.parse(readFileSync(this.file, "utf8")) as { subscriptions?: Subscription[]; verified?: [string, number][] };
      for (const sub of stored.subscriptions ?? []) this.subs.set(sub.id, sub);
      for (const [pair, until] of stored.verified ?? []) this.verified.set(pair, until);
    } catch (err) {
      console.error(`[forge-mcp-server] could not read ${this.file}: ${(err as Error).message}`);
    }
  }

  private save(): void {
    if (!this.file) return;
    const temp = `${this.file}.tmp`;
    // A write that fails must not fail the subscribe or the emit it runs in. The subscriptions stay in memory.
    try {
      writeFileSync(temp, JSON.stringify({ subscriptions: [...this.subs.values()], verified: [...this.verified] }, null, 2), { mode: 0o600 });
      renameSync(temp, this.file);
    } catch (err) {
      console.error(`[forge-mcp-server] could not write ${this.file}: ${(err as Error).message}`);
    }
  }
}
