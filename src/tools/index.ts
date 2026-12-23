import { setTimeout as sleep } from "node:timers/promises";
import type { CallToolResult, McpServer, ToolCallback } from "@modelcontextprotocol/server";
import { z } from "zod";
import { avatarPage, avatarSetting, avatarSheetPath, AVATARS_PER_PAGE } from "../avatars.js";
import { Bridge } from "../bridge.js";
import { parseDck } from "../decks/decklist.js";
import { sharedLibrary, type DeckLibrary } from "../decks/library.js";
import type { SearchIo } from "../decks/search.js";
import type { ActivityLog } from "../log.js";
import { isOwnHost, WATCHES_ONLY } from "../copilot.js";
import { atLeast, MIN_BRIDGE, sharedHost, type LobbyHost } from "../host.js";
import type { GetText } from "../names.js";
import * as out from "../schemas.js";
import { afterMove, afterPick, draftFor, packAt } from "../draft.js";
import { waitForAsk, type SeatStatus } from "../seat-events.js";
import { memoryFor } from "../view.js";
import { acting, failure, readOnly, run, type RegisterTool, type ToolConfig } from "./common.js";
import { registerDeckTools } from "./decks.js";
import { registerHostTools } from "./host.js";
import { registerNameTools } from "./names.js";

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

/**
 * Gives the seat the picture `FORGE_AVATAR` asks for, with no tool call. The bridge answers a join before the lobby
 * has arrived, so this waits up to 3 seconds for the seat's slot, and then up to 2 for the host to show the picture.
 * Returns the lobby with it, or undefined when nothing was set.
 */
async function avatarOnJoin(bridge: Bridge): Promise<unknown> {
  if (!process.env.FORGE_AVATAR?.trim()) return undefined;
  type Lobby = { mySlot?: number | null; slots?: { index?: number | null; avatar?: number | null }[] | null };
  const read = async () => (await bridge.get<{ lobby?: Lobby | null }>("/status")).lobby ?? undefined;
  const mine = (lobby: Lobby | undefined) => lobby?.slots?.find((slot) => slot.index === lobby.mySlot);
  let lobby = await read();
  for (let i = 0; i < 30 && !mine(lobby); i++) {
    await sleep(100);
    lobby = await read();
  }
  if (!mine(lobby)) return undefined;
  const index = await avatarSetting((lobby?.slots ?? []).flatMap((slot) => (typeof slot.avatar === "number" ? [slot.avatar] : [])));
  if (index === undefined) return undefined;
  await bridge.post("/lobby/avatar", { index });
  for (let i = 0; i < 20 && mine(lobby)?.avatar !== index; i++) {
    await sleep(100);
    lobby = await read();
  }
  return lobby;
}

/** What forge_draft_pick answers a pick that names no pack. */
export const PICK_WITHOUT_AT = "The pick named no pack, so nothing was picked. Pass `at`, the `at` of the pack you pick from.";

/** What forge_draft_pick says of a burn whose answer did not come. */
const burnLost = (name: string) => `The bridge did not answer the burn of '${name}', which may have been made. Read forge_draft_pack before you pick again.`;

/** The pack tools in a draft played at a table, where no pack ever comes. Without this they would say to wait for one. */
async function notAtTable(bridge: Bridge, draft: Record<string, unknown>): Promise<void> {
  if (draft.pickPending === true) return;
  const table = await bridge.get<Record<string, unknown>>("/table").catch(() => undefined);
  if (table?.started !== true || table.over === true) return;
  throw new Error(
    "This draft is played at a table and has no packs to pick from. " +
      (typeof table.at === "string"
        ? `It is your move: make it with forge_draft_move and \`at\` "${table.at}". forge_draft_table has the moves.`
        : "The other seat is to move, and you are told when it is your turn. Move then with forge_draft_move."),
  );
}

/** What forge_wait answers a client that is sent forge.your_move as it fires. */
export const WAIT_WITH_STREAM =
  "A forge.your_move event stream is open, and the next event starts a turn when the seat is asked something. End your turn. forge_wait is for a client with no event subscription.";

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
export async function seatStatus(bridge: Bridge, events?: () => { source: string; http: boolean; url?: string; registry?: string }): Promise<Record<string, unknown>> {
  const started = await bridge.ensureStarted().catch((e: Error) => `error: ${e.message}`);
  const whole = await bridge.get<Record<string, unknown>>("/status");
  // A bridge from 0.1.12-rc.4 names its version and the Forge build it runs.
  const build = whole.build as { bridge?: string; forge?: string } | undefined;
  const outdated = atLeast(build?.bridge, MIN_BRIDGE) ? undefined : `This server needs forge-agent-bridge ${MIN_BRIDGE} or later, and the bridge is ${build?.bridge ?? "older"}. Some tools will fail or answer with less.`;
  return { bridge: { url: bridge.url, startup: started, version: build?.bridge, forge: build?.forge, outdated }, events: events?.(), ...withoutIdleDraft(whole) };
}

export function registerTools(
  server: McpServer,
  bridge: Bridge,
  log?: ActivityLog,
  decks: DeckLibrary = sharedLibrary(),
  names?: GetText,
  deckSearch?: SearchIo,
  host: LobbyHost = sharedHost(),
  events?: () => { source: string; http: boolean; url?: string; registry?: string },
  /** Whether a client has a forge.your_move stream open. */
  isStreaming?: () => boolean,
): void {
  /** Registers a tool and logs each call. */
  const tool: RegisterTool = <In extends z.ZodType>(name: string, config: ToolConfig<In>, handler: (args: z.output<In>) => Promise<CallToolResult>) => {
    const timed = async (args: z.output<In>) => {
      const started = Date.now();
      try {
        return await handler(args);
      } finally {
        log?.(`tool ${name} started ${new Date(started).toISOString()} took ${Date.now() - started} ms`);
      }
    };
    server.registerTool(name, config, timed as ToolCallback<In>);
  };

  tool(
    "forge_status",
    {
      title: "Forge status",
      description:
        "Everything about this seat in one call: bridge connection to the Forge host, lobby slots and event, " +
        "draft progress (whether a pick is pending), game summary (prompt, buttons, pending decision) and recent chat. " +
        "`bridge` has the bridge's `version` and the Forge build it runs as `forge`, which every player in the lobby has to run too. " +
        "`events` has the prefix of this process's event ids (`source`) and whether it serves them over HTTP (`http`) and at which address (`url`). " +
        "Call this first, and after forge_wait.",
      inputSchema: z.object({}),
      outputSchema: out.StatusWithBridge,
      annotations: readOnly,
    },
    async () => run(() => seatStatus(bridge, events)),
  );

  tool(
    "forge_connect",
    {
      title: "Join a Forge host",
      description:
        "Connect this seat to a Forge host's online lobby (the host clicks Host in Forge's Online Multiplayer screen; " +
        "default port 36743). Takes an open lobby slot under the given display name.",
      inputSchema: z.object({
        host: z.string().default("127.0.0.1").describe("Hostname or IP of the Forge host"),
        port: z.number().int().default(36743),
        name: z.string().default("Agent").describe("Display name shown to the other players"),
      }),
      outputSchema: out.Status,
      annotations: acting,
    },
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
        return withoutIdleDraft(lobby === undefined ? joined : { ...joined, lobby });
      }),
  );

  tool(
    "forge_disconnect",
    {
      title: "Leave the Forge host",
      description: "Drop the connection to the host. The seat is lost; the host may replace it with an AI.",
      inputSchema: z.object({}),
      outputSchema: out.Status,
      annotations: acting,
    },
    async () => run(async () => withoutIdleDraft(await bridge.post<Record<string, unknown>>("/disconnect"))),
  );

  tool(
    "forge_lobby_ready",
    {
      title: "Set lobby ready",
      description:
        "Toggle the Ready flag on our lobby slot. Before a draft or sealed event starts, ready up with no deck. For the match after it, build the deck with forge_draft_deck first: its answer says whether you are ready.",
      inputSchema: z.object({ ready: z.boolean().default(true) }),
      outputSchema: out.Lobby,
      annotations: acting,
    },
    async ({ ready }) => run(() => lobbyChange(bridge, "/lobby/ready", { ready })),
  );

  tool(
    "forge_lobby_name",
    {
      title: "Set lobby name",
      description:
        "Rename our seat in the lobby. Use it when the seat was taken for you under a placeholder name (auto-join) " +
        "and you want the other players to see your own. Works in the lobby, before the game starts.",
      inputSchema: z.object({ name: z.string().trim().min(1).max(40) }),
      outputSchema: out.Lobby,
      annotations: acting,
    },
    async ({ name }) => run(() => lobbyChange(bridge, "/lobby/name", { name })),
  );

  tool(
    "forge_lobby_avatars",
    {
      title: "Show lobby avatars",
      description:
        `A picture of the avatars a seat can use, ${AVATARS_PER_PAGE} per page, each with its index underneath. ` +
        "Look before choosing one with forge_lobby_avatar. Read from Forge's default skin on this machine.",
      inputSchema: z.object({ page: z.number().int().min(0).default(0) }),
      outputSchema: out.Avatars,
      annotations: readOnly,
    },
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
    {
      title: "Set lobby avatar",
      description:
        "Choose the avatar picture for our lobby slot by its index. forge_lobby_avatars shows the pictures and their indices. " +
        "Without this the seat uses the avatar from the Forge preferences on the bridge's machine, which matches the host's when both run there, or the one `FORGE_AVATAR` set when it joined.",
      inputSchema: z.object({ index: z.number().int().min(0) }),
      outputSchema: out.Lobby,
      annotations: acting,
    },
    async ({ index }) => run(() => lobbyChange(bridge, "/lobby/avatar", { index })),
  );

  tool(
    "forge_lobby_deck",
    {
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

  registerDeckTools(tool, decks, deckSearch);
  registerNameTools(tool, names);
  registerHostTools(tool, host, decks, bridge);

  tool(
    "forge_chat",
    {
      title: "Send lobby chat",
      description: "Say something in the lobby/game chat. Use it to greet, to explain a play when coaching, or to concede politely.",
      inputSchema: z.object({ text: z.string().min(1) }),
      outputSchema: out.OkResult,
      annotations: acting,
    },
    async ({ text }) => run(() => bridge.post("/chat", { text })),
  );

  tool(
    "forge_draft_pack",
    {
      title: "Current draft pack",
      description:
        "The pack in front of us. A forge.your_move event of kind draft_pick and a forge_draft_pick answer carry the same, so call this only when you have neither. " +
        "`packNumber` and `pickNumber` count from 1, and `at` names the pack: pass it to forge_draft_pick. `secondsLeft` is the pick clock when the host set one. `queued` is the host's last count of packs waiting for you behind this one, when there are any: other seats are waiting on your picks. It can be a pack off. `thisPick` is there in a two-player draft and says whether the card you pick now is kept or burned, and whose the next pick is. `pack` has each card's name, mana cost, type, `pt` and its `rarity` unless Common. " +
        "Rules text is in `cardText` under the card's name, and only for names this draft has not sent you yet: a pack that comes round again does not repeat it. `allText: true` sends every name's text again. " +
        "`drafted` counts your picks so far: by colour, creatures and other spells, lands, and the mana values of the spells in `curve`. `autoPicks` lists picks the host made for you when the clock ran out. " +
        "`waiting: true` means you have picked and the next pack has not arrived. `poolReceived: true` means the draft is over. `full: true` returns the bridge's own answer, with every card's printing and your pick list by name.",
      inputSchema: z.object({
        full: z.boolean().default(false).describe("The bridge's own answer, every field with the text on each card"),
        allText: z.boolean().default(false).describe("Rules text for every card in the pack, also the ones sent before"),
      }),
      outputSchema: out.PackView,
      annotations: readOnly,
    },
    async ({ full, allText }) =>
      run(async () => {
        const draft = await bridge.get<Record<string, unknown>>("/draft/pack");
        if (full) return draft;
        await notAtTable(bridge, draft);
        const drafts = draftFor(bridge);
        // Which draft it is stands in the lobby. Without it the pack is shown all the same.
        drafts.lobby((await bridge.get<{ lobby?: unknown }>("/status").catch(() => undefined))?.lobby);
        return drafts.pack(draft, { commit: true, allText });
      }),
  );

  tool(
    "forge_draft_pick",
    {
      title: "Draft pick",
      description:
        "Pick a card from the current pack by exact name (or its 0-based index in the pack). `picked` confirms the card, with `burned: true` when it went to nobody, as some picks of a two-player draft do. " +
        "When `thisPick` says your next picks from the pack are burns, name those cards in `burn`, and the pick and the burns are made in one call. `burned` lists them. Nothing is picked when the pack does not have all the cards or the draft has no such burns. `notBurned` lists burns that were not made, and you are asked for those as picks. " +
        "`at` is the `at` of the pack you chose from, and it is needed: a pick that names no pack is not sent. " +
        "If the pack you name is no longer the one waiting, because the clock ran out and the host picked for you, nothing is sent either. " +
        "Both answer `stale: true` with no `picked` and what is waiting now: the pack with its `at`, or `waiting: true` when the next pack has not come, in which case you are told when it arrives. " +
        "`weakCheck: true` means the bridge is older than 0.1.11 and does not check `at` with the pick: the server compared it just before sending. " +
        "The answer then has what you are asked next, as forge_draft_pack returns it: the next pack when it arrives within about 2 seconds, so pick again from it in the same turn. " +
        "`waiting: true` means the next pack has not come yet: another seat is still picking, and you are told when it arrives. It comes with `revision`, which a client with no events passes to forge_wait as `since`. " +
        "After the last pick, `poolReceived: true` comes with `pool`, what forge_draft_pool returns, when the pool has arrived.",
      inputSchema: z.object({
        card: z.string().min(1),
        at: z.string().regex(/^\d+:\d+$/).optional().describe("The `at` of the pack this pick is from, such as \"2:7\". Without it nothing is picked"),
        burn: z.array(z.string().min(1)).optional().describe("In a two-player draft, the cards to burn straight after this pick, by exact name, one entry per copy"),
      }),
      outputSchema: out.PickAnswer,
      annotations: acting,
    },
    async ({ card, at, burn = [] }) =>
      run(async () => {
        const drafts = draftFor(bridge);
        const stale = async (now: Record<string, unknown>) => {
          await notAtTable(bridge, now);
          return { stale: true, ...drafts.pack(now, { commit: true }) };
        };
        // The server cannot tell which pack a pick without `at` was chosen from: the clock may have run out since
        // the seat read its pack, and a pick sent again after a lost answer would land on the pack after it.
        if (at === undefined) return { ...(await stale(await bridge.get<Record<string, unknown>>("/draft/pack"))), problem: PICK_WITHOUT_AT };
        // A seat that names a pack has read the event or the answer that showed it, whatever becomes of the pick.
        drafts.saw(`pack:${at}`);
        if (burn.length) {
          drafts.lobby((await bridge.get<{ lobby?: unknown }>("/status")).lobby);
          const now = await bridge.get<Record<string, unknown>>("/draft/pack");
          if (packAt(now) !== at) return stale(now);
          const problem = drafts.cannotBurn((now.pack ?? []) as Record<string, unknown>[], now.pickNumber, card, burn);
          if (problem) throw new Error(`${problem} Nothing was picked.`);
        }
        let weak = false;
        if (drafts.bridgeChecks !== true) {
          const now = await bridge.get<Record<string, unknown>>("/draft/pack");
          if ("at" in now) {
            drafts.bridgeChecks = true;
          } else {
            // A bridge that does not take `at`: the pack can still change between this read and the pick.
            if (packAt(now) !== at) return stale(now);
            weak = true;
          }
        }
        const send = (name: string, from: string) =>
          bridge.post<{ picked?: { name?: string }; packNumber?: number; pickNumber?: number; stale?: boolean }>("/draft/pick", weak ? { card: name } : { card: name, at: from });
        const [packNumber, pickNumber] = at.split(":").map(Number);
        const places = burn.map((_, i) => `${packNumber}:${pickNumber + i + 1}`);
        drafts.answering(places, true);
        const answer = await send(card, at).catch((e: unknown) => {
          drafts.answering(places, false);
          throw e;
        });
        if (answer.stale === true) drafts.answering(places, false);
        if (answer.stale === true) return stale(await bridge.get<Record<string, unknown>>("/draft/pack"));
        const picked: Record<string, unknown> = { name: answer.picked?.name, packNumber: answer.packNumber, pickNumber: answer.pickNumber };
        // The seat picked from this pack, so it has read the event or the answer that showed it.
        drafts.saw(`pack:${answer.packNumber}:${answer.pickNumber}`);
        // Each burn is a pick of its own for the host, from the same pack once it is back. The first that cannot be made ends it.
        const burned: string[] = [];
        let lost: string | undefined;
        for (const name of burn) {
          const from = places[burned.length];
          let sent = false;
          try {
            if (packAt((await afterPick(bridge)).draft) !== from) break;
            sent = true;
            if ((await send(name, from)).stale === true) break;
          } catch {
            if (!sent) break;
            // The answer can be lost after the burn was made. A pack that still waits says it was not. One that does
            // not wait has had a pick made from it, which can be another call's.
            const now = await bridge.get<Record<string, unknown>>("/draft/pack").catch(() => undefined);
            if (now === undefined || packAt(now) !== from) lost = name;
            break;
          }
          burned.push(name);
        }
        const notBurned = burn.slice(burned.length + (lost === undefined ? 0 : 1));
        drafts.answering(places.slice(burned.length), false);
        const made = { picked, ...(burned.length > 0 && { burned }), ...(notBurned.length > 0 && { notBurned }), ...(lost !== undefined && { problem: burnLost(lost) }), ...(weak && { weakCheck: true }) };
        // The pick is made. What comes next is read on top of it, and a failed read does not fail the pick.
        try {
          const { draft: next, revision, lobby } = await afterPick(bridge);
          drafts.lobby(lobby);
          if (drafts.burned(answer.pickNumber)) picked.burned = true;
          if (next.poolReceived === true) {
            return { ...made, ...drafts.pack(next, { commit: true }), pool: drafts.pool(await bridge.get<Record<string, unknown>>("/draft/pool"), { commit: true }) };
          }
          const pack = next.pickPending === true ? await bridge.get<Record<string, unknown>>("/draft/pack") : next;
          const view = drafts.pack(pack, { commit: true });
          return { ...made, ...view, ...(view.waiting === true && typeof revision === "number" && { revision }) };
        } catch {
          if (drafts.burned(answer.pickNumber)) picked.burned = true;
          return made;
        }
      }),
  );

  tool(
    "forge_draft_table",
    {
      title: "Draft table",
      description:
        "The table of a two-player draft that is played at a table: Rochester, Double Rochester, Grid, Winston, Winchester, Solomon, Backdraft, Glide, Twisted or Shared Sealed. " +
        "A forge.your_move event of kind draft_move and a forge_draft_move answer carry the same, so call this only when you have neither. " +
        "`zones` is what lies on the table, with each card's name, mana cost, type and `pt`. A zone with `faceDown: true` has a size and no cards, and a null is a place a card has left. " +
        "In a zone of more than 20 cards, `sentBefore` has the names of the cards you were already sent. `moves` is what you may do now, and `at` names the turn: pass both to forge_draft_move. " +
        "`since` is what has happened since the last view. Rules text is in `cardText` under the card's name, and only for names this draft has not sent you yet. `allText: true` sends every name's text again. " +
        "`drafted` counts your cards and `opponentDrafted` the other seat's, with `unknown` for the ones you have not seen. " +
        "`waiting: true` means the other seat is to move. `over: true` means the draft is over and the pool comes next. `full: true` returns the bridge's own answer, with both pools card by card.",
      inputSchema: z.object({
        full: z.boolean().default(false).describe("The bridge's own answer, every field with the text on each card and the whole record"),
        allText: z.boolean().default(false).describe("Rules text for every card on the table, also the ones sent before"),
      }),
      outputSchema: out.Table,
      annotations: readOnly,
    },
    async ({ full, allText }) =>
      run(async () => {
        const state = await bridge.get<Record<string, unknown>>("/table");
        if (full) return state;
        const drafts = draftFor(bridge);
        drafts.lobby((await bridge.get<{ lobby?: unknown }>("/status").catch(() => undefined))?.lobby);
        return drafts.table(state, { commit: true, allText });
      }),
  );

  tool(
    "forge_draft_move",
    {
      title: "Move at the draft table",
      description:
        "Make one of the `moves` that forge_draft_table or the draft_move event lists. `action` is the move's, such as \"take\" or \"row 2\". " +
        "A move with `from` selects cards: name `min` to `max` cards of that zone in `cards`, by exact name. A move with `give` also costs that many cards of your pool: name them in `give`. " +
        "`at` is the `at` of the view you chose from. If the table has moved on, nothing is done and the answer has `stale: true` with `problem` and the table as it is now. A move the rules do not allow is an error, and nothing has changed. " +
        "The answer has what you are asked next, as forge_draft_table returns it, when your next turn comes within about 2 seconds, so move again from it in the same turn. " +
        "`waiting: true` means the other seat is to move, and you are told when it is your turn. It comes with `revision`, which a client with no events passes to forge_wait as `since`. " +
        "After the last move, `over: true` comes with `pool`, what forge_draft_pool returns, when the pool has arrived.",
      inputSchema: z.object({
        action: z.string().min(1),
        at: z.string().min(1).describe("The `at` of the view this move was chosen from, such as \"3:1\""),
        cards: z.array(z.string()).optional().describe("The cards a move with `from` selects, one entry per copy"),
        give: z.array(z.string()).optional().describe("The cards of your pool a move with `give` costs"),
      }),
      outputSchema: out.MoveAnswer,
      annotations: acting,
    },
    async ({ action, at, cards, give }) =>
      run(async () => {
        const drafts = draftFor(bridge);
        // A seat that names a turn has read the event or the answer that showed it, whatever becomes of the move.
        drafts.saw(`table:${at}`);
        const answer = await bridge.post<Record<string, unknown>>("/table/act", { action, at, ...(cards && { cards }), ...(give && { give }) });
        if (answer.stale === true) return { stale: true, problem: answer.problem, ...drafts.table(answer, { commit: true }) };
        // The move is made. What comes next is read on top of it, and a failed read does not fail the move.
        try {
          const { pool, revision, lobby } = await afterMove(bridge);
          drafts.lobby(lobby);
          const view = drafts.table(await bridge.get<Record<string, unknown>>("/table"), { commit: true });
          if (pool) return { ...view, pool: drafts.pool(await bridge.get<Record<string, unknown>>("/draft/pool"), { commit: true }) };
          return { ...view, ...(view.at === undefined && typeof revision === "number" && { revision }) };
        } catch {
          return drafts.table(answer, { commit: true });
        }
      }),
  );

  tool(
    "forge_draft_pool",
    {
      title: "Drafted pool",
      description:
        "The card pool delivered when the draft ended or the sealed event started. A forge.your_move event of kind deck carries the same, so call this only when you do not have it. " +
        "`cards` has one entry per card name with its `count`, mana cost, type, `pt` and its `rarity` unless Common, sorted by colour and then cost. " +
        "`counts` counts the pool by colour, creatures and other spells, lands, and the mana values of the spells in `curve`. " +
        "Rules text is in `cardText`, and only for names not sent you during the draft. `allText: true` sends every name's text. " +
        "`full: true` returns the bridge's own answer: one entry per copy with its printing and text, the event tags, and the .dck path the pool was saved to.",
      inputSchema: z.object({
        full: z.boolean().default(false).describe("The bridge's own answer, one entry per copy with its text"),
        allText: z.boolean().default(false).describe("Rules text for every card name, also the ones sent before"),
      }),
      outputSchema: out.PoolView,
      annotations: readOnly,
    },
    async ({ full, allText }) =>
      run(async () => {
        const pool = await bridge.get<Record<string, unknown>>("/draft/pool");
        return full ? pool : draftFor(bridge).pool(pool, { commit: true, allText });
      }),
  );

  tool(
    "forge_draft_deck",
    {
      title: "Build the deck from the pool",
      description:
        "Build the deck for the Limited match from the delivered pool and set it on our lobby slot. `main` names the pool cards to play, one entry per copy. " +
        "`lands` adds basic lands, which are free in Limited. The rest of the pool becomes the sideboard, and the deck keeps the pool's name and event tags. " +
        "A card that is not in the pool is an error, and no deck is set. `problem` is null when the deck is legal, which needs at least 40 cards in `size`. " +
        "With a `problem` the deck is still set on the slot: call this again with a legal deck before the match. Call it again also to change the deck. " +
        "`ready` is your seat's ready flag: when it is false, call forge_lobby_ready. When it is true, nothing more is needed from you before the match. " +
        "The answer describes the deck once: `cards` has each pool card of the main deck with its count, cost, type, `pt` and rules text, and `counts` its colours, creatures and curve. " +
        "Read it before the match, since the game does not send these cards' text again. A later answer has text only for cards new to the deck.",
      inputSchema: z.object({
        main: z.array(z.string().min(1)).describe("Pool card names, repeated for each copy played"),
        lands: z.record(z.string(), z.number().int().min(0)).default({}).describe('Basic lands to add, for example {"Swamp": 9, "Mountain": 8}'),
        landSet: z.string().optional().describe("Set code for the basic lands. Default: the set most of the pool comes from"),
      }),
      outputSchema: out.DraftDeck,
      annotations: acting,
    },
    async ({ main, lands, landSet }) =>
      run(async () => {
        const answer = await bridge.post<Record<string, unknown>>("/draft/deck", { main, lands, landSet });
        // The deck is set. The rest is read on top of it, and a failed read does not fail the build.
        try {
          const status = await bridge.get<SeatStatus>("/status");
          const mySlot = status.lobby?.mySlot ?? -1;
          const seat = status.lobby?.slots?.find((s, i) => (s.index ?? i) === mySlot);
          const { cards, counts, briefed } = draftFor(bridge).deck(await bridge.get<Record<string, unknown>>("/draft/pool"), main);
          memoryFor(bridge).brief(briefed);
          return { ...answer, ...(typeof seat?.ready === "boolean" && { ready: seat.ready }), counts, cards };
        } catch {
          return answer;
        }
      }),
  );

  tool(
    "forge_game_state",
    {
      title: "Game state",
      description:
        "Full view of the current game: turn, phase, active player, each player's life and zones (our hand, both battlefields, graveyards), " +
        "the stack, combat, the current prompt text, the OK/Cancel buttons, and any pending decision that must be answered with forge_game_decide. " +
        "`selection` lists the cards and `players` the prompt offers, including cards in a zone the state does not show, such as the library during a search, and what is `chosen` so far. " +
        "`actionable`, when the bridge reports it, lists the cards the host marks as able to act now: playable cards with priority, creatures that can attack or block while declaring, mana sources while paying. It is a hint, so a card missing from it may still be usable. " +
        "A battlefield card with `phasedOut: true` is phased out and is treated as though it does not exist until it phases in. " +
        "An Aura, Equipment or Fortification has `attachedTo`, the card or player it is attached to. " +
        "Card fields at their default (untapped, no damage, not attacking, and so on) are left out. Rules text is in `cardText` under the card's name, " +
        "and only for names this game has not sent you yet: the cards of the deck you set and cards from an earlier answer are not repeated. `allText: true` sends every name's text again. " +
        "A card keeps its own `text` when it differs from its name's entry, and `[inactive]` marks text that does not apply now. " +
        "`since` has what is new since your last game tool result: `log` lines of the game log, cards `newInHand`, and `messages`. " +
        "Each player has `mana`, the mana floating in its pool. `full: true` returns the bridge's own answer, every field with the text on each card.",
      inputSchema: z.object({
        full: z.boolean().default(false).describe("Every card field, with the rules text on each card"),
        allText: z.boolean().default(false).describe("Rules text for every card name, also the ones sent before"),
      }),
      outputSchema: out.GameState,
      annotations: readOnly,
    },
    async ({ full, allText }) => run(async () => {
      const game = await bridge.get<Record<string, unknown>>("/game");
      return full ? game : memoryFor(bridge).state(bridge, game, allText);
    }),
  );

  tool(
    "forge_game_log",
    {
      title: "Game log",
      description: "Game log lines starting at index `since` (0 for all).",
      inputSchema: z.object({ since: z.number().int().min(0).default(0) }),
      outputSchema: out.LogResult,
      annotations: readOnly,
    },
    async ({ since }) => run(() => bridge.get("/game/log", { since })),
  );

  tool(
    "forge_game_act",
    {
      title: "Game action",
      description:
        "One click in the match UI. `ok` and `cancel` press the two prompt buttons (OK passes priority or confirms; Cancel declines). " +
        "`selectCard` with a card `id` plays, activates, taps or targets that card, as the prompt allows. `pay: \"auto\"` lets Forge pay the cost, " +
        "and `pass: true` then passes priority so the spell resolves: `{action: \"selectCard\", id, pay: \"auto\", pass: true}` casts a spell that needs no target in one call. " +
        "`ok` with your own spell or ability on top of the stack, and nothing of an opponent's under it, passes until the stack is empty, so your own spells and triggers resolve without a prompt between them. `once: true` passes one time, and you are asked again before the next item resolves. " +
        "`endTurn` passes until the end of the turn, whatever the Cancel button reads: no attack, nothing more in either main phase. With a cast, `endTurn: true` resolves the spell and ends the turn. " +
        "With `ok` on the attack, `endTurn: true` attacks and skips your prompts after blockers are declared and in your second main phase, so leave it out when you hold a combat trick or a spell for after combat. " +
        "None of these skips a response to an opponent: when an opponent adds to the stack or attacks you, the passing ends and you are asked before anything resolves. After `endTurn` that is when you have something you could play. With an opponent's spell or ability under your own on the stack, `ok`, `pass` and `endTurn: true` on a cast pass one time: yours resolves, and theirs is then on top and asked like any other item of theirs. `pass` and `endTurn: true` on a click do nothing when the click put nothing of yours on the stack. " +
        "The Cancel button can read \"Undo\", which takes back your last spell or land, so do not press `cancel` to end a turn. " +
        "`selectPlayer` targets a player by `id`. `selectStack` targets a spell or ability on the stack, as a counterspell does, by the `id` that `selection.stack` gives it: a card id does not answer that prompt. `useMana` pays with a floating mana color (color: 1=W 2=U 4=B 8=R 16=G 32=C). " +
        "`alphaStrike` attacks with everything, `undo` takes back the last action, `concede` ends the game. " +
        "Once `gameOver` is true, `match.over` says whether the match is decided. While it is not, `continue` plays the next game, which starts when every player has continued. " +
        "When it is, send `quit` once: it leaves the match and returns everyone to the lobby. `newMatch` restarts the match. " +
        "The three are refused while a game is running, and a second `continue` after the same game is refused too: to leave a running game, `concede` first or use forge_disconnect. " +
        "With `sideboarding: true` you may change your deck for the next game as you continue: `in` names cards from `sideboard` to bring into your main deck and `out` names main deck cards to take out, one entry per copy. " +
        "A change that names a card you do not have, or leaves the deck outside its size limits, is an error and nothing is sent. `continue` without them keeps the deck. " +
        "`at` is the `promptCount` you are answering: if the prompt has changed, nothing is sent and the answer has `stale: true`. Pass it when you act on an event. " +
        "`unchanged: true` after `selectCard`, `selectPlayer` or `selectStack` means the click changed nothing in the game: Forge ignores a click it cannot use and does not say so. Do not send the same click again. " +
        "Returns what you are asked next, after the host has reacted: `prompt`, the enabled `buttons`, `life`, your `hand` when you have priority, the `stack` from the top down, floating `mana`, `selection` and `actionable` when the prompt offers cards, players or stack entries, " +
        "`board` the first time it returns your main phase in a turn, `cardText` for card names not sent before, and `since` with what happened since your last result. `waiting: true` means nothing is asked of you: send no action until you are asked. An `ok`, `endTurn`, `alphaStrike`, `useMana` or select sent then is refused with an error and not sent. So is `cancel`, unless the prompt says you are yielding, where it ends the yield. Send one action at a time.",
      inputSchema: z.object({
        action: z.enum(["ok", "cancel", "selectCard", "selectPlayer", "selectStack", "useMana", "alphaStrike", "endTurn", "undo", "concede", "quit", "continue", "newMatch"]),
        id: z.number().int().optional().describe("Card, player or stack entry id for selectCard / selectPlayer / selectStack"),
        color: z.number().int().optional().describe("Mana color bits for useMana"),
        pay: z.enum(["auto"]).optional().describe("Press Auto if the action leads to the prompt that pays a cost"),
        pass: z.boolean().optional().describe("Afterwards, pass priority if the action put your own spell or ability on top of the stack"),
        once: z.boolean().optional().describe("With ok: pass priority one time only"),
        endTurn: z.boolean().optional().describe("With ok or a cast: also pass until the end of the turn"),
        at: z.number().int().optional().describe("The promptCount this action answers"),
        in: z.array(z.string()).optional().describe("With continue: sideboard cards to bring into the main deck, by name, one entry per copy"),
        out: z.array(z.string()).optional().describe("With continue: main deck cards to move to the sideboard, by name, one entry per copy"),
      }),
      outputSchema: out.View,
      annotations: acting,
    },
    async ({ action, id, color, pay, pass, once, endTurn, at, in: cardsIn, out: cardsOut }) =>
      run(async () => {
        const memory = memoryFor(bridge);
        memory.saw(at);
        const extras = { ...(pay && { pay }), ...(pass && { pass }), ...(once && { once }), ...(endTurn && { endTurn }), ...(at !== undefined && { at }) };
        const swap = { ...(cardsIn?.length && { in: cardsIn }), ...(cardsOut?.length && { out: cardsOut }) };
        if (Object.keys(swap).length > 0) {
          if (action !== "continue") throw new Error("in and out go with continue.");
          // An older bridge ignores them and would continue with the deck unchanged.
          const { match } = await bridge.get<{ match?: { sideboarding?: boolean } | null }>("/game");
          if (match?.sideboarding === undefined) throw new Error("in and out need forge-agent-bridge 0.1.11 or later. Nothing was sent.");
        }
        let answer: Record<string, unknown>;
        try {
          answer = await bridge.post<Record<string, unknown>>("/game/act", { action, id, color, ...extras, ...swap });
        } catch (e) {
          if (action === "selectStack" && e instanceof Error && e.message.startsWith("unknown action")) {
            throw new Error("selectStack needs forge-agent-bridge 0.1.10 or later. With an older bridge a spell on the stack cannot be chosen as a target.", { cause: e });
          }
          throw e;
        }
        // A summary with no game has no `stops` on any bridge: the host may have ended the game during the action.
        if (Object.keys(extras).length > 0 && answer.inGame === true && answer.stops === undefined) {
          throw new Error("pay, pass, once, endTurn and at need forge-agent-bridge 0.1.10 or later. The action was sent without them.");
        }
        if (action === "quit") {
          // The host returns the seats to the lobby, and the game summary stays as it was at game over.
          const status = await bridge.get<{ lobby?: unknown; game?: { inGame?: boolean } }>("/status");
          if (!status.game?.inGame) return { left: true, lobby: status.lobby };
        }
        return memory.view(bridge, await bridge.get<Record<string, unknown>>("/game"), { commit: true, stale: answer.stale === true, unchanged: answer.unchanged === true });
      }),
  );

  tool(
    "forge_game_decide",
    {
      title: "Answer a decision",
      description:
        "Answer the `pendingDecision` (a choice dialog: which cards to discard, a mode, yes/no, an ordering, a number or text). " +
        "`choices` are 0-based indices into the decision's options, between its min and max in count; for `order` kinds give all indices in the desired order, or, when `min` is below the number of options (scry, surveil), only the cards the prompt asks for. " +
        "`text` answers text or number prompts. A number can also come as kind `choices` with the numbers as options and \"Other...\", which leads to a number prompt. " +
        "For kind `assign`, which splits combat damage or a divided amount, give one number per option in `amounts`, adding up to the decision's `amount`. Returns what forge_game_act returns.",
      inputSchema: z.object({
        id: z.number().int().describe("The pendingDecision.id"),
        choices: z.array(z.number().int().min(0)).default([]),
        text: z.string().optional(),
        amounts: z.array(z.number().int().min(0)).optional().describe("For kind assign: the amount for each option, in option order"),
      }),
      outputSchema: out.View,
      annotations: acting,
    },
    async ({ id, choices, text, amounts }) =>
      run(async () => {
        await bridge.post("/game/decide", { id, choices, text, amounts });
        return memoryFor(bridge).view(bridge, await bridge.get<Record<string, unknown>>("/game"), { commit: true });
      }),
  );

  tool(
    "forge_game_stops",
    {
      title: "Where the seat is asked",
      description:
        "The steps where the host asks this seat while the stack is empty: `own` on its own turn, `opponent` on an opponent's. A player sets these on Forge's desktop by clicking a phase. " +
        "Without arguments it returns them and changes nothing. A list replaces the whole set for that turn, so start from the lists it returns. " +
        "The defaults are Forge's: own MAIN1, COMBAT_DECLARE_BLOCKERS, MAIN2, and opponent COMBAT_BEGIN, COMBAT_DECLARE_ATTACKERS, COMBAT_DECLARE_BLOCKERS, END_OF_TURN. Leave them unless your deck gives you a reason. " +
        "Add a step when a card of yours has to be used there, such as your own UPKEEP or END_OF_TURN. " +
        "Remove a step only when you will never act there: it gives up your chance to act in that step on an empty stack. " +
        "Whatever the stops, you are asked when an opponent puts something on the stack, when you can block, and for every choice. " +
        "On an opponent's turn a stop asks you only while you have something you could play. " +
        "`own` must include MAIN1. If you are being asked right now, with an empty stack, in a step you remove, that prompt is passed, and `game` in the answer has what you are asked next. " +
        "The stops stay for later games until you set them again.",
      inputSchema: z.object({
        own: z.array(z.enum(out.PHASES)).optional().describe("Every step of your own turn where you are asked on an empty stack"),
        opponent: z.array(z.enum(out.PHASES)).optional().describe("Every step of an opponent's turn where you are asked on an empty stack"),
      }),
      outputSchema: out.Stops.extend({ game: out.View.nullish() }),
      annotations: acting,
    },
    async ({ own, opponent }) =>
      run(async () => {
        const isChange = own !== undefined || opponent !== undefined;
        let stops: z.infer<typeof out.Stops>;
        try {
          stops = isChange
            ? await bridge.post<z.infer<typeof out.Stops>>("/game/stops", { ...(own && { own }), ...(opponent && { opponent }) })
            : await bridge.get<z.infer<typeof out.Stops>>("/game/stops");
        } catch (e) {
          if (e instanceof Error && e.message.startsWith("unknown route")) throw new Error("forge_game_stops needs forge-agent-bridge 0.1.10 or later.", { cause: e });
          throw e;
        }
        if (!isChange) return stops;
        // The host may have passed a prompt in a step that is no longer a stop.
        const game = await bridge.get<Record<string, unknown>>("/game");
        return game.inGame === true ? { ...stops, game: await memoryFor(bridge).view(bridge, game, { commit: true }) } : stops;
      }),
  );

  tool(
    "forge_wait",
    {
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
    async ({ since, timeout }) =>
      run(async () => {
        // The stream starts the client's next turn, and a wait would hold this one open through it.
        if (isStreaming?.()) throw new Error(WAIT_WITH_STREAM);
        return withoutIdleDraft(await waitForAsk((s, t) => bridge.get<SeatStatus>("/wait", { since: s, timeout: t }), since, timeout));
      }),
  );
}
