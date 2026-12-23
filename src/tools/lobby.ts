import { z } from "zod";
import { avatarGiven, avatarOnJoin, avatarPage, avatarSheetPath, AVATARS_PER_PAGE } from "../avatars.js";
import type { Bridge } from "../bridge.js";
import { isOwnHost, WATCHES_ONLY } from "../copilot.js";
import { parseDck } from "../decks/decklist.js";
import type { DeckLibrary } from "../decks/library.js";
import { atLeast, MIN_BRIDGE, type LobbyHost } from "../host.js";
import * as out from "../schemas.js";
import { waitForAsk, type SeatStatus } from "../seat-events.js";
import { memoryFor } from "../view.js";
import { acting, failure, readOnly, run, type RegisterTool, type ToolConfig } from "./common.js";

/**
 * A lobby change. The bridge answers before the host has applied it, so this waits for the
 * host's next update and returns the lobby as it then stands.
 */
async function lobbyChange(bridge: Bridge, path: string, body: unknown): Promise<unknown> {
  const before = (await bridge.get<{ revision?: number }>("/status")).revision ?? -1;
  const answer = await bridge.post(path, body);
  await bridge.get("/wait", { since: before, timeout: 2 });
  return (await bridge.get<{ lobby?: unknown }>("/status")).lobby ?? answer;
}

/** What forge_wait answers a client that is sent forge.your_move as it fires. */
export const WAIT_WITH_STREAM =
  "A forge.your_move event stream is open, and the next event starts a turn when the seat is asked something. End your turn. forge_wait is for a client with no event subscription.";

/** Where this process's events are read: the prefix of its event ids, and its HTTP endpoint when it serves one. */
export type EventsInfo = () => { source: string; http: boolean; url?: string; registry?: string };

/**
 * A status without the draft block when the seat has no draft and no pool, as in a constructed lobby, and without
 * the bridge's `build`, which only forge_status reports.
 */
export function withoutIdleDraft<T extends object>(whole: T): T {
  const { build: _build, ...status } = whole as T & { build?: unknown };
  const draft = (status as { draft?: { packNumber?: number | null; pickPending?: boolean | null; poolReceived?: boolean | null; picks?: unknown[] | null } | null }).draft;
  if (!draft || draft.pickPending || draft.poolReceived || (draft.packNumber ?? 0) > 0 || (draft.picks?.length ?? 0) > 0) return status as unknown as T;
  const { draft: _idle, ...rest } = status as { draft?: unknown };
  return rest as T;
}

/** What forge_status and the forge://status resource return. Starts the bridge when it is down. */
export async function seatStatus(bridge: Bridge, events?: EventsInfo): Promise<Record<string, unknown>> {
  const started = await bridge.ensureStarted().catch((e: Error) => `error: ${e.message}`);
  const whole = await bridge.get<Record<string, unknown>>("/status");
  // A bridge from 0.1.12-rc.4 names its version and the Forge build it runs.
  const build = whole.build as { bridge?: string; forge?: string } | undefined;
  const outdated = atLeast(build?.bridge, MIN_BRIDGE) ? undefined : `This server needs forge-agent-bridge ${MIN_BRIDGE} or later, and the bridge is ${build?.bridge ?? "older"}. Some tools will fail or answer with less.`;
  const avatarSet = avatarGiven(bridge, whole.lobby);
  return { bridge: { url: bridge.url, startup: started, version: build?.bridge, forge: build?.forge, outdated }, events: events?.(), ...(avatarSet !== undefined && { avatarSet }), ...withoutIdleDraft(whole) };
}

/** Built once for the process. Over HTTP a server is made for each request, and each one registers every tool. */
const configs = {
  forge_status: {
    title: "Forge status",
    description:
      "Everything about this seat in one call: bridge connection to the Forge host, lobby slots and event, " +
      "draft progress (whether a pick is pending), game summary (prompt, buttons, pending decision) and recent chat. " +
      "`bridge` has the bridge's `version` and the Forge build it runs as `forge`, which every player in the lobby has to run too. " +
      "`events` has the prefix of this process's event ids (`source`) and whether it serves them over HTTP (`http`) and at which address (`url`). " +
      "`avatarSet` is the index of the lobby picture the server gave the seat as it joined, when `FORGE_AVATAR` is set and the slot still shows it. " +
      "Call this first, and after forge_wait.",
    inputSchema: z.object({}),
    outputSchema: out.StatusWithBridge,
    annotations: readOnly,
  },
  forge_connect: {
    title: "Join a Forge host",
    description:
      "Connect this seat to a Forge host's online lobby (the host clicks Host in Forge's Online Multiplayer screen; " +
      "default port 36743). Takes an open lobby slot under the given display name. " +
      "With `FORGE_AVATAR` set on the server the seat is given its lobby picture as it joins, and the answer has its index as `avatarSet`.",
    inputSchema: z.object({
      host: z.string().default("127.0.0.1").describe("Hostname or IP of the Forge host"),
      port: z.number().int().default(36743),
      name: z.string().default("Agent").describe("Display name shown to the other players"),
    }),
    outputSchema: out.Joined,
    annotations: acting,
  },
  forge_disconnect: {
    title: "Leave the Forge host",
    description: "Drop the connection to the host. The seat is lost; the host may replace it with an AI.",
    inputSchema: z.object({}),
    outputSchema: out.Status,
    annotations: acting,
  },
  forge_lobby_ready: {
    title: "Set lobby ready",
    description:
      "Toggle the Ready flag on our lobby slot. Before a draft or sealed event starts, ready up with no deck. For the match after it, build the deck with forge_draft_deck first: its answer says whether you are ready.",
    inputSchema: z.object({ ready: z.boolean().default(true) }),
    outputSchema: out.Lobby,
    annotations: acting,
  },
  forge_lobby_name: {
    title: "Set lobby name",
    description:
      "Rename our seat in the lobby. Use it when the seat was taken for you under a placeholder name (auto-join) " +
      "and you want the other players to see your own. Works in the lobby, before the game starts.",
    inputSchema: z.object({ name: z.string().trim().min(1).max(40) }),
    outputSchema: out.Lobby,
    annotations: acting,
  },
  forge_lobby_avatars: {
    title: "Show lobby avatars",
    description:
      `A picture of the avatars a seat can use, ${AVATARS_PER_PAGE} per page, each with its index underneath. ` +
      "Look before choosing one with forge_lobby_avatar. Read from Forge's default skin on this machine.",
    inputSchema: z.object({ page: z.number().int().min(0).default(0) }),
    outputSchema: out.Avatars,
    annotations: readOnly,
  },
  forge_lobby_avatar: {
    title: "Set lobby avatar",
    description:
      "Choose the avatar picture for our lobby slot by its index. forge_lobby_avatars shows the pictures and their indices. " +
      "Without this the seat uses the avatar from the Forge preferences on the bridge's machine, which matches the host's when both run there, or the one `FORGE_AVATAR` set when it joined.",
    inputSchema: z.object({ index: z.number().int().min(0) }),
    outputSchema: out.Lobby,
    annotations: acting,
  },
  forge_lobby_deck: {
    title: "Set lobby deck",
    description:
      "Choose the deck for our lobby slot. After a draft or sealed event, build the deck with forge_draft_deck instead. " +
      "`id` picks any deck listed by forge_decks. `name` picks a deck by its name when one deck has it; " +
      "`dck` submits deck-file text ([metadata]/[Main]/[Sideboard] sections). " +
      "The answer describes the deck once: `cards` has each card of the main deck with its count, cost, type, power and toughness and rules text. " +
      "Read it before you ready, since the game does not send these cards' text again.",
    inputSchema: z.object({
      id: z.string().optional().describe("A deck id from forge_decks"),
      name: z.string().optional(),
      dck: z.string().optional(),
    }),
    outputSchema: out.DeckSet,
    annotations: acting,
  },
  forge_chat: {
    title: "Send lobby chat",
    description: "Say something in the lobby/game chat. Use it to greet, to explain a play when coaching, or to concede politely.",
    inputSchema: z.object({ text: z.string().min(1) }),
    outputSchema: out.OkResult,
    annotations: acting,
  },
  forge_wait: {
    title: "Wait for a change",
    description:
      "Block until the seat is asked something (a pick, a prompt, a decision, the lobby before it is ready, the end of a game), another player chats, or `timeout` seconds pass, " +
      "then return the same payload as forge_status. A change that asks nothing of the seat, such as the opponent holding priority, does not return. " +
      "Pass the `revision` from the last status so only newer changes wake it. " +
      "For a client with no event subscription. A seat woken by forge.your_move events ends its turn, and this is refused while a client has a stream of them open.",
    inputSchema: z.object({
      since: z.number().int().default(-1).describe("Last seen revision; -1 returns immediately"),
      timeout: z.number().int().min(1).max(120).default(30),
    }),
    outputSchema: out.Status,
    annotations: readOnly,
  },
} satisfies Record<string, ToolConfig<z.ZodType>>;

/** The seat's status, its connection to a host and its lobby slot. */
export function registerLobbyTools(tool: RegisterTool, bridge: Bridge, host: LobbyHost, decks: DeckLibrary, events?: EventsInfo): void {
  tool(
    "forge_status",
    configs.forge_status,
    async () => run(() => seatStatus(bridge, events)),
  );

  tool(
    "forge_connect",
    configs.forge_connect,
    async ({ host: address, port, name }) =>
      run(async () => {
        const watched = host.copilot()?.seat;
        if (watched !== undefined && (await isOwnHost(host, address, port))) {
          throw new Error(`This server's host watches ${watched} for a copilot. ${WATCHES_ONLY} Another session takes the seat, or host again without \`copilot\`.`);
        }
        await bridge.ensureStarted();
        const joined = await bridge.post<Record<string, unknown>>("/connect", { host: address, port, name });
        // The seat is joined whether or not its picture could be set.
        const lobby = await avatarOnJoin(bridge).catch(() => undefined);
        const avatarSet = avatarGiven(bridge, lobby);
        return withoutIdleDraft(lobby === undefined ? joined : { ...joined, lobby, ...(avatarSet !== undefined && { avatarSet }) });
      }),
  );

  tool(
    "forge_disconnect",
    configs.forge_disconnect,
    async () => run(async () => withoutIdleDraft(await bridge.post<Record<string, unknown>>("/disconnect"))),
  );

  tool(
    "forge_lobby_ready",
    configs.forge_lobby_ready,
    async ({ ready }) => run(() => lobbyChange(bridge, "/lobby/ready", { ready })),
  );

  tool(
    "forge_lobby_name",
    configs.forge_lobby_name,
    async ({ name }) => run(() => lobbyChange(bridge, "/lobby/name", { name })),
  );

  tool(
    "forge_lobby_avatars",
    configs.forge_lobby_avatars,
    async ({ page }) => {
      try {
        const path = avatarSheetPath();
        if (!path) throw new Error("Set FORGE_HOME (the forge-gui folder) or FORGE_AVATARS (the sprite_avatars.png file).");
        const { png, ...info } = await avatarPage(path, page);
        return {
          content: [
            { type: "image", data: png.toString("base64"), mimeType: "image/png" },
            { type: "text", text: JSON.stringify(info) },
          ],
          structuredContent: info,
        };
      } catch (e) {
        return failure(e);
      }
    },
  );

  tool(
    "forge_lobby_avatar",
    configs.forge_lobby_avatar,
    async ({ index }) => run(() => lobbyChange(bridge, "/lobby/avatar", { index })),
  );

  tool(
    "forge_lobby_deck",
    configs.forge_lobby_deck,
    async ({ id, name, dck }) =>
      run(async () => {
        // A deck id passed as `name`, as a seat did on 2026-11-22.
        let deckId = id ?? (name?.includes("/") && !dck ? name : undefined);
        if (!deckId && name && !dck) {
          // A bare name, as a seat gave for a precon on 2026-11-24. The bridge knows only two folders by name.
          const wanted = name.trim().toLowerCase();
          // Every match is read: a page of them could leave out the deck with exactly this name, or a second one.
          const named = (await decks.list({ query: name, limit: Number.MAX_SAFE_INTEGER, offset: 0 })).decks.filter((d) => d.name.toLowerCase() === wanted);
          if (named.length === 1) deckId = named[0].id;
        }
        const chosen = deckId ? decks.read(deckId) : undefined;
        const answer = await bridge.post<Record<string, unknown>>("/lobby/deck", chosen ? { dck: chosen.dck } : { name, dck });
        const main = chosen?.cards.Main ?? (dck ? (parseDck(dck).sections.Main ?? []).map((e) => ({ count: e.count, name: e.name })) : undefined);
        if (!main) return answer;
        const cards = decks.describe(main);
        memoryFor(bridge).brief(cards.filter((c) => c.text !== undefined).map((c) => c.name));
        return { ...answer, ...(chosen?.description && { description: chosen.description }), cards };
      }),
  );
}

export function registerChatTool(tool: RegisterTool, bridge: Bridge): void {
  tool(
    "forge_chat",
    configs.forge_chat,
    async ({ text }) => run(() => bridge.post("/chat", { text })),
  );
}

/** `isStreaming` says whether a client has a forge.your_move stream open. */
export function registerWaitTool(tool: RegisterTool, bridge: Bridge, isStreaming?: () => boolean): void {
  tool(
    "forge_wait",
    configs.forge_wait,
    async ({ since, timeout }) =>
      run(async () => {
        // The stream starts the client's next turn, and a wait would hold this one open through it.
        if (isStreaming?.()) throw new Error(WAIT_WITH_STREAM);
        return withoutIdleDraft(await waitForAsk((s, t) => bridge.get<SeatStatus>("/wait", { since: s, timeout: t }), since, timeout));
      }),
  );
}
