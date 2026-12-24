import { z } from "zod";
import type { Bridge } from "../bridge.js";
import { afterMove, afterPick, draftFor, packAt, type DraftMemory } from "../draft.js";
import * as out from "../schemas.js";
import type { SeatStatus } from "../seat-events.js";
import { memoryFor } from "../view.js";
import { acting, readOnly, run, type RegisterTool, type ToolConfig } from "./common.js";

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

/** Sends one pick to the bridge: the card, and the pack it is from when the bridge checks that. */
type SendPick = (name: string, from: string) => Promise<{ picked?: { name?: string }; packNumber?: number; pickNumber?: number; stale?: boolean }>;

/**
 * Before a pick with burns: the pack now waiting when it is another than the pick names, or undefined when it is
 * that pack and the burns can be made from it. Burns that the draft or the pack does not allow are an error.
 */
async function otherPackForBurns(bridge: Bridge, drafts: DraftMemory, at: string, card: string, burn: string[]): Promise<Record<string, unknown> | undefined> {
  drafts.lobby((await bridge.get<{ lobby?: unknown }>("/status")).lobby);
  const now = await bridge.get<Record<string, unknown>>("/draft/pack");
  if (packAt(now) !== at) return now;
  const problem = drafts.cannotBurn((now.pack ?? []) as Record<string, unknown>[], now.pickNumber, card, burn);
  if (problem) throw new Error(`${problem} Nothing was picked.`);
  return undefined;
}

/**
 * How a pick's `at` is checked. A bridge from 0.1.11 checks it with the pick. For an older one `weak` is true and the
 * pack is compared here: `moved` is the pack now waiting when it is another than the pick names.
 */
async function atCheck(bridge: Bridge, drafts: DraftMemory, at: string): Promise<{ weak: boolean; moved?: Record<string, unknown> }> {
  if (drafts.bridgeChecks === true) return { weak: false };
  const now = await bridge.get<Record<string, unknown>>("/draft/pack");
  if ("at" in now) {
    drafts.bridgeChecks = true;
    return { weak: false };
  }
  // A bridge that does not take `at`: the pack can still change between this read and the pick.
  return packAt(now) === at ? { weak: true } : { weak: true, moved: now };
}

/**
 * Makes the burns named with a pick, each from its place in `places`. Each burn is a pick of its own for the host,
 * from the same pack once it is back. The first that cannot be made ends it. `lost` is a burn whose answer did not come.
 */
async function makeBurns(bridge: Bridge, send: SendPick, burn: string[], places: string[]): Promise<{ burned: string[]; lost?: string }> {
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
  return { burned, lost };
}

/** A pick's answer with what the seat is asked next: the next pack, `waiting` with the revision to wait from, or the pool. */
async function withNext(bridge: Bridge, drafts: DraftMemory, made: { picked: Record<string, unknown> }, pickNumber: number | undefined): Promise<Record<string, unknown>> {
  const { picked } = made;
  // The pick is made. What comes next is read on top of it, and a failed read does not fail the pick.
  try {
    const { draft: next, revision, lobby } = await afterPick(bridge);
    drafts.lobby(lobby);
    if (drafts.burned(pickNumber)) picked.burned = true;
    if (next.poolReceived === true) {
      return { ...made, ...drafts.pack(next, { commit: true }), pool: drafts.pool(await bridge.get<Record<string, unknown>>("/draft/pool"), { commit: true }) };
    }
    const pack = next.pickPending === true ? await bridge.get<Record<string, unknown>>("/draft/pack") : next;
    const view = drafts.pack(pack, { commit: true });
    return { ...made, ...view, ...(view.waiting === true && typeof revision === "number" && { revision }) };
  } catch {
    if (drafts.burned(pickNumber)) picked.burned = true;
    return made;
  }
}

/** Built once for the process. Over HTTP a server is made for each request, and each one registers every tool. */
const configs = {
  forge_draft_pack: {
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
  forge_draft_pick: {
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
  forge_draft_table: {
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
  forge_draft_move: {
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
  forge_draft_pool: {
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
  forge_draft_deck: {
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
} satisfies Record<string, ToolConfig<z.ZodType>>;

export function registerDraftTools(tool: RegisterTool, bridge: Bridge): void {
  tool(
    "forge_draft_pack",
    configs.forge_draft_pack,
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
    configs.forge_draft_pick,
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
        const other = burn.length ? await otherPackForBurns(bridge, drafts, at, card, burn) : undefined;
        if (other) return stale(other);
        const { weak, moved } = await atCheck(bridge, drafts, at);
        if (moved) return stale(moved);
        const send: SendPick = (name, from) => bridge.post("/draft/pick", weak ? { card: name } : { card: name, at: from });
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
        const { burned, lost } = await makeBurns(bridge, send, burn, places);
        const notBurned = burn.slice(burned.length + (lost === undefined ? 0 : 1));
        drafts.answering(places.slice(burned.length), false);
        const made = { picked, ...(burned.length > 0 && { burned }), ...(notBurned.length > 0 && { notBurned }), ...(lost !== undefined && { problem: burnLost(lost) }), ...(weak && { weakCheck: true }) };
        return withNext(bridge, drafts, made, answer.pickNumber);
      }),
  );

  tool(
    "forge_draft_table",
    configs.forge_draft_table,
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
    configs.forge_draft_move,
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
    configs.forge_draft_pool,
    async ({ full, allText }) =>
      run(async () => {
        const pool = await bridge.get<Record<string, unknown>>("/draft/pool");
        return full ? pool : draftFor(bridge).pool(pool, { commit: true, allText });
      }),
  );

  tool(
    "forge_draft_deck",
    configs.forge_draft_deck,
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
}
