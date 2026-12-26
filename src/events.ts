import { type McpServer, ProtocolError } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { EventLog, EventOccurrence } from "./event-log.js";
import type { ActivityLog } from "./log.js";
import { EVENT_TYPES } from "./seat-events.js";
import { ENCRYPTION_SCHEME, FORBIDDEN, INVALID_PARAMS, NOT_FOUND, UNSUPPORTED, type WebhookHub } from "./webhooks.js";

/**
 * MCP Events (SEP-3415, Final, https://modelcontextprotocol.io/seps/3415-events-extension), poll, push and webhook delivery.
 * The `events/*` methods are registered as custom methods. They were written on SDK 2.4.0, which had no events support.
 * SDK 2.6.0 has an experimental `EventsExtension` in `@modelcontextprotocol/server/ext/events`. This server does not use it.
 */

const PollParams = z.looseObject({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional(),
  cursor: z.string().nullish(),
  maxAgeMs: z.number().optional(),
  maxEvents: z.number().int().positive().optional(),
});

const StreamParams = PollParams.omit({ maxEvents: true }).extend({ heartbeatMs: z.number().optional() });

const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId";
/** The SEP recommends 30 s. The ceiling stays under the 60 s idle timeout of common proxies. */
const HEARTBEAT_MS = { default: 30_000, min: 1_000, max: 55_000 };

const SubscribeParams = z.looseObject({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).nullish(),
  delivery: z.looseObject({
    mode: z.string().optional(),
    url: z.string(),
    secret: z.string().optional(),
    // Not in the SEP. See `ENCRYPTION_SCHEME`.
    encryption: z.looseObject({ scheme: z.string(), publicKey: z.string() }).optional(),
  }),
  ttlMs: z.number().nullish(),
  cursor: z.string().nullish(),
  maxAgeMs: z.number().optional(),
});

export interface WebhookAccess {
  hub: WebhookHub;
  /** The authenticated caller of this request. Webhook subscriptions are refused without one. */
  principal?: string;
}

/** Throws unless the event exists and takes these arguments. No event type has any. */
function checkEvent(types: readonly { name: string }[], name: string, args?: Record<string, unknown> | null): void {
  if (!types.some((e) => e.name === name)) throw new ProtocolError(NOT_FOUND, "NotFound", { kind: "event" });
  if (args && Object.keys(args).length > 0) throw new ProtocolError(INVALID_PARAMS, `${name} takes no arguments`);
}

/** The hub and principal for a webhook request, or the error the SEP gives for a server or caller that has none. */
function webhookCaller(webhooks: WebhookAccess | undefined): { hub: WebhookHub; principal: string } {
  if (!webhooks) throw new ProtocolError(UNSUPPORTED, "Unsupported", { feature: "deliveryMode", value: "webhook" });
  if (!webhooks.principal) throw new ProtocolError(FORBIDDEN, "Forbidden", { reason: "Webhook subscriptions need an authenticated caller" });
  return { hub: webhooks.hub, principal: webhooks.principal };
}

/** `types` are the events of this server: a seat's by default. */
export function registerEvents(
  server: McpServer,
  log: EventLog,
  webhooks?: WebhookAccess,
  activity?: ActivityLog,
  types: readonly { name: string }[] = EVENT_TYPES,
): void {
  const delivery = webhooks ? ["poll", "push", "webhook"] : ["poll", "push"];
  // A client that wants its webhook payloads encrypted checks `encryption` before it subscribes.
  const events = types.map((e) => ({ ...e, delivery, ...(webhooks ? { encryption: [ENCRYPTION_SCHEME] } : {}) }));
  server.server.setRequestHandler("events/list", { params: z.looseObject({}).optional() }, async () => ({ resultType: "complete", events }));
  server.server.setRequestHandler("events/poll", { params: PollParams }, async (params) => {
    checkEvent(types, params.name, params.arguments);
    const result = log.poll(params.name, params.cursor, params.maxEvents, params.maxAgeMs);
    if (result.events.length > 0) activity?.(`poll ${params.name} returned ${result.events.map((e) => e.eventId).join(" ")}`);
    return { resultType: "complete", ...result };
  });
  server.server.setRequestHandler("events/stream", { params: StreamParams }, async (params, ctx) => {
    checkEvent(types, params.name, params.arguments);
    const id = ctx.mcpReq.id;
    const meta = { [SUBSCRIPTION_ID]: id };
    const signal = ctx.mcpReq.signal;
    const heartbeatMs = Math.min(HEARTBEAT_MS.max, Math.max(HEARTBEAT_MS.min, params.heartbeatMs ?? HEARTBEAT_MS.default));
    const send = (method: string, body: Record<string, unknown>) => ctx.mcpReq.notify({ method, params: { ...body, _meta: meta } });

    const start = log.poll(params.name, params.cursor, Number.MAX_SAFE_INTEGER, params.maxAgeMs);
    const pending: EventOccurrence[] = [...start.events];
    let wake: (() => void) | undefined;
    const stop = log.onEmit((event) => {
      if (event.name !== params.name) return;
      pending.push(event);
      wake?.();
    });
    /** Resolves true when an event arrives, false after `heartbeatMs` or on cancel. */
    const idle = () =>
      new Promise<boolean>((resolve) => {
        const done = (woke: boolean) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", cancelled);
          wake = undefined;
          resolve(woke);
        };
        const cancelled = () => done(false);
        const timer = setTimeout(() => done(false), heartbeatMs);
        signal.addEventListener("abort", cancelled);
        wake = () => done(true);
      });

    const ended = log.stream(params.name);
    activity?.(`stream ${params.name} ${id} opened`);
    try {
      // With events to replay, the stream starts at the client's cursor, so one that drops before the replay keeps them.
      // A stream without a cursor starts at the head, after the pending ask it is sent.
      const cursor = start.events.length > 0 && params.cursor != null ? params.cursor : start.cursor;
      await send("notifications/events/active", { cursor, truncated: start.truncated, heartbeatMs });
      while (!signal.aborted) {
        const event = pending.shift();
        if (event) {
          await send("notifications/events/event", { ...event, cursor: log.cursorAfter(event) });
          activity?.(`stream ${params.name} ${id} sent ${event.eventId}`);
        } else if (!(await idle()) && !signal.aborted) {
          await send("notifications/events/heartbeat", { cursor: log.head() });
        }
      }
    } catch {
      // A notification to a client that has gone away fails, and that ends the stream.
    } finally {
      stop();
      ended();
      activity?.(`stream ${params.name} ${id} closed`);
    }
    return { resultType: "complete", _meta: meta };
  });
  server.server.setRequestHandler("events/subscribe", { params: SubscribeParams }, async (params) => {
    const { hub, principal } = webhookCaller(webhooks);
    checkEvent(types, params.name, params.arguments);
    return { resultType: "complete", ...(await hub.subscribe(principal, params)) };
  });
  server.server.setRequestHandler("events/unsubscribe", { params: SubscribeParams }, async (params) => {
    const { hub, principal } = webhookCaller(webhooks);
    hub.unsubscribe(principal, params);
    return { resultType: "complete" };
  });
}
