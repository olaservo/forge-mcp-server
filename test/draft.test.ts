import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { Bridge } from "../src/bridge.js";
import { afterPick, draftFor, DraftMemory, manaValue, tally } from "../src/draft.js";
import { EventLog, type EventOccurrence } from "../src/event-log.js";
import { createSeat, eventView } from "../src/seat.js";
import { MoveTracker, pendingMove } from "../src/seat-events.js";
import { burns, burnsAfter, stepsOf, thisPick } from "../src/two-player.js";
import { memoryFor } from "../src/view.js";
import { connect, fakeBridge } from "./helpers.js";

type Json = Record<string, unknown>;
type Card = { name: string; type?: string; text?: string; count?: number; rarity?: string };

/** Recorded by forge-agent-bridge's AgentDraftTest on 0.1.10: pack 3 pick 1 of a two-seat M11 draft, and the pool it ended with. */
const fixture = (file: string) => JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), "utf8")) as Json;
const pack = fixture("draft-GET_draft_pack.json");
const pool = fixture("draft-GET_draft_pool.json");
/** The same ask from the bridge that names its packs: `at` is "3:1". */
const named = fixture("draft-GET_draft_pack_at.json");
const packCards = pack.pack as Json[];
const names = (cards: unknown) => (cards as Card[]).map((c) => c.name);
/** A creature with no abilities has no rules text to send. */
const withText = (cards: Json[]) => [...new Set(cards.filter((c) => c.oracle).map((c) => String(c.name)))].sort();
const PACK_TEXTS = withText(packCards).length;

describe("the pack view", () => {
  it("shows each card without its printing and sends rules text once per card name", () => {
    const drafts = new DraftMemory();
    const view = drafts.pack(pack, { commit: true });
    // An older bridge does not name the pack, so the view does.
    expect(pack).not.toHaveProperty("at");
    expect(view).toMatchObject({ at: "3:1", packNumber: 3, pickNumber: 1, secondsLeft: 120 });
    expect(new DraftMemory().pack({ ...named, at: "3:1b" }, { commit: true }).at).toBe("3:1b");
    expect(names(view.pack)).toEqual(packCards.map((c) => c.name));
    const angel = (view.pack as Json[]).find((c) => c.name === "Serra Angel");
    expect(angel).toEqual({ name: "Serra Angel", manaCost: "{3}{W}{W}", type: "Creature - Angel", pt: "4/4", rarity: "Uncommon" });
    // A land has no cost to show, and a common's rarity is left out.
    expect((view.pack as Json[]).find((c) => c.name === "Plains")).toEqual({ name: "Plains", type: "Basic Land - Plains" });
    expect(Object.keys(view.cardText as Json).sort()).toEqual(withText(packCards));
    expect(PACK_TEXTS).toBe(13);
    expect(view.cardText).not.toHaveProperty("Spined Wurm");
    expect((view.cardText as Json)["Serra Angel"]).toContain("Flying");
    // Forge's scripts write a line break as the characters `\n`.
    expect(JSON.stringify(view.cardText)).not.toContain("\\\\n");
    // The same pack one card shorter, as it comes round the table: nothing is repeated.
    const again = drafts.pack({ ...pack, pickNumber: 3, pack: packCards.slice(2) }, { commit: true });
    expect(again.pack).toHaveLength(13);
    expect(again.cardText).toBeUndefined();
    expect(Object.keys(drafts.pack(pack, { commit: true, allText: true }).cardText as Json)).toHaveLength(PACK_TEXTS);
  });

  it("counts the picks by colour, kind and mana value, and the ones it never saw", () => {
    const drafts = new DraftMemory();
    // Picks from packs this memory was never shown.
    expect(drafts.pack({ ...pack, picks: ["Nether Horror", "Duress"] }, { commit: true }).drafted).toEqual({ count: 2, colors: {}, creatures: 0, other: 0, unknown: 2, curve: {} });
    const picks = ["Serra Angel", "Cancel", "Spined Wurm", "Plains", "Kraken's Eye"];
    const view = new DraftMemory().pack({ ...pack, picks, autoPicks: ["Plains (pack 3 pick 1)"] }, { commit: true });
    expect(view.drafted).toEqual({ count: 5, colors: { W: 1, U: 1, G: 1, colorless: 1 }, creatures: 2, other: 2, lands: 1, curve: { "2": 1, "3": 1, "5": 2 } });
    expect(view.autoPicks).toEqual(["Plains (pack 3 pick 1)"]);
    expect(new DraftMemory().pack({ ...pack, picks: [] }, { commit: true }).drafted).toBeUndefined();
  });

  it("says how many packs wait behind the one shown", () => {
    // In the recording the host seat had already picked from its first pack of the round and passed it on.
    // The seat's own count includes the pack in front of it.
    expect(pack).toMatchObject({ seatIndex: 1, seatQueueDepths: [0, 2] });
    expect(new DraftMemory().pack(pack, { commit: true }).queued).toBe(1);
    expect(new DraftMemory().pack({ ...pack, seatQueueDepths: [0, 0] }, { commit: true })).not.toHaveProperty("queued");
    expect(new DraftMemory().pack({ ...pack, seatQueueDepths: [0, 1] }, { commit: true })).not.toHaveProperty("queued");
    expect(new DraftMemory().pack({ ...pack, seatQueueDepths: [0, 3] }, { commit: true }).queued).toBe(2);
    expect(new DraftMemory().pack({ ...pack, pickPending: false, seatQueueDepths: [0, 3], picks: [] }, { commit: true })).toEqual({ waiting: true });
  });

  it("reads a cost's mana value", () => {
    expect([manaValue("{3}{W}{W}"), manaValue("{X}{R}"), manaValue("{2/W}{W/U}"), manaValue("no cost"), manaValue(null)]).toEqual([5, 1, 3, 0, 0]);
    expect(tally([{ type: "Creature - Wurm", colors: "G", manaCost: "{6}{G}" }]).curve).toEqual({ "6+": 1 });
  });

  it("says when no pack is waiting and when the draft is over, without the old pack", () => {
    const drafts = new DraftMemory();
    expect(drafts.pack({ ...pack, pickPending: false, picks: [] }, { commit: true })).toEqual({ waiting: true });
    expect(drafts.pack({ ...pack, pickPending: false, poolReceived: true, picks: [] }, { commit: true })).toEqual({ poolReceived: true });
  });

  it("keeps an event's text unsent until a pick names its pack", () => {
    const drafts = new DraftMemory();
    // The event may never reach the model, so a tool result sends the text again.
    expect(Object.keys(drafts.pack(pack, { commit: false }).cardText as Json)).toHaveLength(PACK_TEXTS);
    expect(Object.keys(drafts.pack(pack, { commit: true }).cardText as Json)).toHaveLength(PACK_TEXTS);
    expect(Object.keys(new DraftMemory().pack(pack, { commit: false }).cardText as Json)).toHaveLength(PACK_TEXTS);
    const read = new DraftMemory();
    read.pack(pack, { commit: false });
    expect(Object.keys(read.pack({ ...pack, pickNumber: 2, pack: packCards.slice(1) }, { commit: false }).cardText as Json)).toHaveLength(PACK_TEXTS);
    read.saw("pack:3:1");
    expect(read.pack({ ...pack, pickNumber: 2, pack: packCards.slice(1) }, { commit: true }).cardText).toBeUndefined();
  });

  it("starts again for a draft after a sealed event, and for a draft after one that ended without pools", () => {
    const sealed = new DraftMemory();
    const inBoth = withText(packCards).filter((name) => (pool.cards as Json[]).some((c) => c.name === name));
    expect(inBoth.length).toBeGreaterThan(0);
    sealed.pool(pool, { commit: true });
    // A sealed event has no picks, so the first pack of the draft after it shrinks no pick list.
    const first = sealed.pack({ ...pack, packNumber: 1, pickNumber: 1, picks: [] }, { commit: true });
    expect(Object.keys(first.cardText as Json)).toHaveLength(PACK_TEXTS);
    // The next pack of that draft is not another start.
    expect(sealed.pack({ ...pack, packNumber: 1, pickNumber: 2, pack: packCards.slice(1), picks: ["Spined Wurm"] }, { commit: true }).cardText).toBeUndefined();

    const ended = new DraftMemory();
    const picks = pack.picks as string[];
    ended.pack(pack, { commit: true });
    expect(ended.pack({ ...pack, pickNumber: 2, pack: packCards.slice(1) }, { commit: true }).cardText).toBeUndefined();
    // An older bridge keeps the old pick list, so only the pack number says a new draft has begun.
    const again = ended.pack({ ...pack, packNumber: 1, pickNumber: 1, picks }, { commit: true });
    expect(Object.keys(again.cardText as Json)).toHaveLength(PACK_TEXTS);
    // The cards seen before still count: a card's colour and type are the same in any event.
    expect(new DraftMemory().pack({ ...pack, picks: ["Serra Angel"] }, { commit: true }).drafted).toMatchObject({ count: 1, creatures: 1 });
    expect(ended.pack({ ...pack, packNumber: 1, pickNumber: 2, pack: packCards.slice(1), picks: ["Serra Angel"] }, { commit: true }).drafted).toMatchObject({ count: 1, creatures: 1, colors: { W: 1 } });
  });

  it("starts again when the bridge names another draft event", () => {
    const read = new DraftMemory();
    read.pack({ ...pack, packNumber: 1, pickNumber: 1, picks: [], eventId: "a1" }, { commit: true });
    // The seat left before it picked and picks second in the next draft: no pick list shrinks and no pack is earlier.
    const next = read.pack({ ...pack, packNumber: 1, pickNumber: 2, picks: [], eventId: "b2" }, { commit: true });
    expect(Object.keys(next.cardText as Json)).toHaveLength(PACK_TEXTS);
    // A bridge that names no event leaves it at that.
    expect(read.pack({ ...pack, packNumber: 1, pickNumber: 3, picks: [] }, { commit: true }).cardText).toBeUndefined();
  });

  it("gives a card with two faces the text of both, in the pack, the pool and the deck", async () => {
    // As Snapshots.describe gives the card from forge-agent-bridge 0.1.11 on: Forge's own text has the front alone.
    const giant = {
      name: "Bonecrusher Giant",
      set: "CLB",
      collectorNumber: "781",
      rarity: "Rare",
      manaCost: "{2}{R}",
      type: "Creature - Giant",
      colors: "R",
      power: "4",
      toughness: "3",
      oracle: "Whenever Bonecrusher Giant becomes the target of a spell, Bonecrusher Giant deals 2 damage to that spell's controller.\nStomp {1}{R}: Damage can't be prevented this turn. Stomp deals 2 damage to any target.",
    };
    const both = "Whenever Bonecrusher Giant becomes the target of a spell, Bonecrusher Giant deals 2 damage to that spell's controller.\nStomp {1}{R}: Damage can't be prevented this turn. Stomp deals 2 damage to any target.";
    const drafts = new DraftMemory();
    expect((drafts.pack({ ...named, pack: [giant], picks: [] }, { commit: false }).cardText as Json)["Bonecrusher Giant"]).toBe(both);
    const giantPool = { ...pool, eventId: "two-faces", size: 1, cards: [{ ...giant, section: "Sideboard" }] };
    expect((new DraftMemory().pool(giantPool, { commit: true }).cardText as Json)["Bonecrusher Giant"]).toBe(both);
    const { bridge } = fakeBridge({ "POST /draft/deck": fixture("draft-POST_draft_deck.json"), "GET /draft/pool": giantPool, "GET /status": { revision: 9 } });
    const client = await connect(bridge);
    const deck = (await client.callTool({ name: "forge_draft_deck", arguments: { main: ["Bonecrusher Giant"], lands: {} } })).structuredContent as { cards: Card[] };
    expect(deck.cards[0]).toMatchObject({ name: "Bonecrusher Giant", text: both });
    await client.close();
  });

  it("starts again when the pick list does", () => {
    const drafts = new DraftMemory();
    drafts.pack(pack, { commit: true });
    expect(Object.keys(drafts.pack({ ...pack, packNumber: 1, picks: [] }, { commit: true }).cardText as Json)).toHaveLength(PACK_TEXTS);
  });
});

describe("the pool view", () => {
  it("has one entry per card name with counts, sorted by colour and cost", () => {
    const view = new DraftMemory().pool(pool, { commit: true });
    expect(view).toMatchObject({ poolReceived: true, eventId: pool.eventId, landSet: "M11", size: 45 });
    const cards = view.cards as Card[];
    expect(cards).toHaveLength(39);
    expect(cards.reduce((sum, c) => sum + (c.count ?? 0), 0)).toBe(45);
    expect(cards.find((c) => c.name === "Volcanic Strength")?.count).toBe(2);
    // White first, lands last.
    expect(cards[0].type).not.toContain("Land");
    expect(cards.at(-1)).toMatchObject({ name: "Plains", count: 2 });
    const counts = view.counts as { count: number; creatures: number; other: number; lands: number; colors: Record<string, number>; curve: Record<string, number> };
    expect(counts.count).toBe(45);
    expect(counts.creatures + counts.other + counts.lands).toBe(45);
    expect(counts.colors).toMatchObject({ W: 7, U: 10, B: 8, R: 7, G: 8 });
    expect(Object.values(counts.curve).reduce((a, b) => a + b, 0)).toBe(43);
    expect(view).not.toHaveProperty("path");
    expect(new DraftMemory().pool({ poolReceived: false }, { commit: true })).toEqual({ poolReceived: false });
  });

  it("sends text only for names the draft did not send, and all of it to a sealed seat", () => {
    const drafts = new DraftMemory();
    drafts.pack(pack, { commit: true });
    const inPack = new Set(packCards.map((c) => c.name));
    const view = drafts.pool(pool, { commit: true });
    const sent = Object.keys(view.cardText as Json);
    expect(sent.some((name) => inPack.has(name))).toBe(false);
    expect(sent.length).toBeGreaterThan(0);
    expect(drafts.pool(pool, { commit: true }).cardText).toBeUndefined();
    // A pool for another event with no pack in between is a sealed pool: nothing of it was sent.
    expect(Object.keys(drafts.pool({ ...pool, eventId: "sealed1" }, { commit: true }).cardText as Json).sort()).toEqual(withText(pool.cards as Json[]));
  });
});

/** A bridge whose draft moves on with each pick: `after` is the draft block once the pick is made. */
function draftingBridge(after: Json, more: Record<string, unknown> = {}) {
  let picked = false;
  const before = { ...pack, picks: [] };
  const draft = () => (picked ? after : { ...before, pack: undefined });
  return fakeBridge({
    get "POST /draft/pick"() {
      picked = true;
      return { picked: packCards[0], packNumber: 3, pickNumber: 1 };
    },
    get "GET /wait"() {
      return { revision: picked ? 8 : 7, draft: draft() };
    },
    get "GET /draft/pack"() {
      return picked ? after : before;
    },
    ...more,
  });
}

describe("forge_draft_pick", () => {
  const next = { ...pack, pickNumber: 2, secondsLeft: 119, pack: packCards.slice(1), picks: ["Spined Wurm"] };

  it("answers with the next pack when it is already there", async () => {
    const { bridge, calls } = draftingBridge(next);
    const client = await connect(bridge);
    const shown = (await client.callTool({ name: "forge_draft_pack", arguments: {} })).structuredContent as Json;
    expect(Object.keys(shown.cardText as Json)).toHaveLength(PACK_TEXTS);
    const res = await client.callTool({ name: "forge_draft_pick", arguments: { card: "Spined Wurm", at: "3:1" } });
    expect(res.isError).toBeFalsy();
    const answer = res.structuredContent as Json;
    expect(answer.picked).toEqual({ name: "Spined Wurm", packNumber: 3, pickNumber: 1 });
    expect(answer).toMatchObject({ packNumber: 3, pickNumber: 2, secondsLeft: 119, drafted: { count: 1, colors: { G: 1 }, creatures: 1 } });
    expect(names(answer.pack)).toEqual(packCards.slice(1).map((c) => c.name));
    // Every card of it was in the pack just shown.
    expect(answer.cardText).toBeUndefined();
    expect(calls.find((c) => c.path === "/draft/pick")?.body).toEqual({ card: "Spined Wurm" });
    await client.close();
  });

  it("says it is waiting when no pack comes, and does not show the old one", async () => {
    // No view of the pack went through this server, so it cannot count the card.
    const { bridge } = draftingBridge({ ...pack, pickPending: false, secondsLeft: undefined, pack: undefined, picks: ["Spined Wurm"] });
    const client = await connect(bridge);
    const answer = (await client.callTool({ name: "forge_draft_pick", arguments: { card: "0", at: "3:1" } })).structuredContent as Json;
    // The recording is of a bridge that does not check `at`. `revision` is what a client with no events waits from.
    expect(answer).toEqual({
      picked: { name: "Spined Wurm", packNumber: 3, pickNumber: 1 },
      weakCheck: true,
      waiting: true,
      revision: 8,
      drafted: { count: 1, colors: {}, creatures: 0, other: 0, unknown: 1, curve: {} },
    });
    await client.close();
  });

  it("answers the last pick with the pool when it has arrived", async () => {
    const over = { ...pack, pickPending: false, poolReceived: true, pack: undefined, picks: [] };
    const { bridge } = draftingBridge(over, { "GET /draft/pool": pool });
    const client = await connect(bridge);
    const answer = (await client.callTool({ name: "forge_draft_pick", arguments: { card: "0", at: "3:1" } })).structuredContent as Json;
    expect(answer).toMatchObject({ picked: { name: "Spined Wurm" }, poolReceived: true, pool: { size: 45, counts: { count: 45 } } });
    expect(answer.revision).toBeUndefined();
    expect(answer.pack).toBeUndefined();
    await client.close();
  });

  it("still confirms the pick when what comes next cannot be read", async () => {
    const { bridge } = fakeBridge({ "GET /draft/pack": named, "POST /draft/pick": { picked: { name: "Lightning Bolt" }, packNumber: 3, pickNumber: 1 } });
    const client = await connect(bridge);
    const res = await client.callTool({ name: "forge_draft_pick", arguments: { card: "Lightning Bolt", at: "3:1" } });
    expect(res.structuredContent).toEqual({ picked: { name: "Lightning Bolt", packNumber: 3, pickNumber: 1 } });
    await client.close();
  });

  it("stops holding when the bridge's own wait runs out", async () => {
    const idle = { revision: 5, draft: { pickPending: false, poolReceived: false } };
    const { bridge, calls } = fakeBridge({ "GET /wait": idle });
    expect(await afterPick(bridge, 60_000)).toEqual({ draft: idle.draft, revision: 5 });
    expect(calls).toHaveLength(2);
  });
});

describe("a two-player draft", () => {
  const event = (product: string) => ({ event: { eventId: "e1", product } });
  const pancake = event("Two-player draft, Pancake: Best of Innistrad");

  it("knows which picks of a pack are kept and which are burned", () => {
    const kinds = (product: string) => Array.from({ length: 15 }, (_, i) => thisPick(stepsOf(product), i + 1)?.slice(0, 4));
    expect(kinds("Two-player draft, Pancake: A: B")).toEqual(["KEEP", "KEEP", "KEEP", "BURN", "BURN", "KEEP", "KEEP", ...Array<undefined>(8).fill(undefined)]);
    expect(kinds("Two-player draft, 1-2-1: Cube").filter(Boolean)).toEqual(Array(4).fill("KEEP"));
    const turn = ["KEEP", "BURN", "BURN"];
    expect(kinds("Two-player draft, Glimpse: Cube").filter(Boolean)).toEqual([...turn, ...turn, ...turn, ...turn, "KEEP"]);
    // Any other event, also one whose cube is named like a two-player draft.
    for (const other of ["Custom Cube: Two-player draft, Pancake: x", "Two-player draft, Grid: Cube", "Two-player draft, constructor: x", undefined]) expect(stepsOf(other)).toBeUndefined();
    expect(burns(undefined, 4)).toBe(false);
    const steps = stepsOf("Two-player draft, Pancake: Cube");
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => thisPick(steps, n)!.split(". ").slice(-1)[0])).toEqual([
      "Then the pack goes to the other seat.",
      "Your next pick, from the same pack, is a keep.",
      "Your next 2 picks, from the same pack, are burns: name them in `burn` with this pick.",
      "Your next pick, from the same pack, is a burn: name it in `burn` with this pick.",
      "Then the pack goes to the other seat.",
      "Your next pick, from the same pack, is a keep.",
      "It is the last pick from this pack.",
    ]);
  });

  it("says so in the event, the pack and the answer to a pick", async () => {
    const at = (n: number) => ({ ...named, at: `3:${n}`, pickNumber: n, pack: packCards.slice(0, 12 - n) });
    const status = { revision: 7, lobby: pancake, draft: { ...at(4), pack: undefined } };
    const { bridge } = fakeBridge({
      "GET /status": status,
      "GET /draft/pack": at(5),
      "POST /draft/pick": { picked: { name: "Duress" }, packNumber: 3, pickNumber: 4 },
      "GET /wait": { revision: 8, lobby: pancake, draft: { ...at(5), pack: undefined } },
    });
    expect(pendingMove(status as never)?.data.prompt).toBe("Pack 3, pick 4: burn a card, 120 s on the clock");
    const client = await connect(bridge);
    const shown = (await client.callTool({ name: "forge_draft_pack", arguments: {} })).structuredContent as Json;
    expect(shown.thisPick).toMatch(/^BURN: .* Then the pack goes to the other seat\.$/);
    const answer = (await client.callTool({ name: "forge_draft_pick", arguments: { card: "Duress", at: "3:4" } })).structuredContent as Json;
    expect(answer.picked).toEqual({ name: "Duress", packNumber: 3, pickNumber: 4, burned: true });
    expect(answer.thisPick).toMatch(/^BURN: /);
    await client.close();
    const seat = await eventView(bridge, memoryFor(bridge), { ...status, draft: at(5) } as never, { kind: "draft_pick" });
    expect(seat?.thisPick).toMatch(/^BURN: /);
  });

  it("counts the burns a seat makes straight after a pick", () => {
    const counts = (name: string, size: number) => Array.from({ length: size }, (_, i) => burnsAfter(stepsOf(`Two-player draft, ${name}: Cube`), i + 1));
    expect(counts("Glimpse", 14)).toEqual([2, 1, 0, 2, 1, 0, 2, 1, 0, 2, 1, 0, 0, 0]);
    expect(counts("Pancake", 7)).toEqual([0, 0, 2, 1, 0, 0, 0]);
    expect(counts("1-2-1", 4)).toEqual([0, 0, 0, 0]);
    expect(burnsAfter(undefined, 1)).toBe(0);
  });

  /** A Glimpse pack that loses the card of each pick. After `last` picks the next pack does not come. */
  function glimpseBridge(last = 3) {
    const cards = packCards.slice(0, 6);
    const left = [...cards];
    const lobby = event("Two-player draft, Glimpse: Cube");
    const at = () => cards.length - left.length + 1;
    const draft = () => ({ ...named, pickPending: at() <= last, at: `3:${at()}`, pickNumber: at(), pack: at() <= last ? [...left] : undefined });
    const sent: Json[] = [];
    const { bridge } = fakeBridge({
      get "GET /status"() {
        return { revision: at(), lobby, draft: draft() };
      },
      get "GET /wait"() {
        return { revision: at(), lobby, draft: draft() };
      },
      get "GET /draft/pack"() {
        return draft();
      },
    });
    const post = bridge.post.bind(bridge);
    bridge.post = (async (path: string, body: Json) => {
      if (path !== "/draft/pick") return post(path, body);
      if (body.at !== `3:${at()}`) return { stale: true };
      sent.push(body);
      const pickNumber = at();
      const [card] = left.splice(left.findIndex((c) => c.name === body.card), 1);
      return { picked: { name: card.name }, packNumber: 3, pickNumber };
    }) as typeof bridge.post;
    return { bridge, sent, names: cards.map((c) => String(c.name)) };
  }
  const pick = async (bridge: ReturnType<typeof glimpseBridge>["bridge"], args: Json) => {
    const client = await connect(bridge);
    const res = await client.callTool({ name: "forge_draft_pick", arguments: args });
    await client.close();
    return { isError: res.isError === true, text: JSON.stringify(res.content), answer: res.structuredContent as Json };
  };

  it("makes a pick and its burns in one call, each from the pack as it then is", async () => {
    const { bridge, sent, names: n } = glimpseBridge();
    const { answer } = await pick(bridge, { card: n[2], burn: [n[0], n[4]], at: "3:1" });
    expect(sent).toEqual([{ card: n[2], at: "3:1" }, { card: n[0], at: "3:2" }, { card: n[4], at: "3:3" }]);
    expect(answer).toMatchObject({ picked: { name: n[2], packNumber: 3, pickNumber: 1 }, burned: [n[0], n[4]], waiting: true });
    expect(answer.picked).not.toHaveProperty("burned");
    expect(answer).not.toHaveProperty("notBurned");
  });

  it("does not tell the seat of a burn its pick has named, and does of one that was not made", async () => {
    const { bridge, names: n } = glimpseBridge(2);
    const asked: string[] = [];
    const post = bridge.post.bind(bridge);
    const told = () => draftFor(bridge).isAnswered({ draft: { pickPending: true, at: "3:2" } });
    bridge.post = (async (path: string, body: Json) => {
      const answer = await post(path, body);
      asked.push(`${String(body.at)} ${String(told())}`);
      return answer;
    }) as typeof bridge.post;
    expect(told()).toBe(false);
    await pick(bridge, { card: n[0], burn: [n[1], n[2]], at: "3:1" });
    expect(asked).toEqual(["3:1 true", "3:2 true"]);
    expect(draftFor(bridge).isAnswered({ draft: { pickPending: true, at: "3:2" } })).toBe(true);
    expect(draftFor(bridge).isAnswered({ draft: { pickPending: true, at: "3:3" } })).toBe(false);
    expect(draftFor(bridge).isAnswered({ draft: { pickPending: false } })).toBe(false);
    // The same place in another draft.
    expect(draftFor(bridge).isAnswered({ draft: { pickPending: true, at: "3:2" }, lobby: { event: { eventId: "e2" } } })).toBe(false);
  });

  it("says nothing of burns in a pack of another event than the lobby's last", () => {
    const drafts = new DraftMemory();
    drafts.lobby(event("Two-player draft, Glimpse: Cube"));
    expect(drafts.pack({ ...named, eventId: "e1" }, { commit: true })).toHaveProperty("thisPick");
    expect(drafts.pack({ ...named, eventId: "e2" }, { commit: true })).not.toHaveProperty("thisPick");
  });

  it("keeps a burn named while another call that named it ends", () => {
    const drafts = new DraftMemory();
    const status = { draft: { pickPending: true, at: "3:2" } };
    drafts.answering(["3:2"], true);
    drafts.answering(["3:2"], true);
    drafts.answering(["3:2"], false);
    expect(drafts.isAnswered(status)).toBe(true);
    drafts.answering(["3:2"], false);
    expect(drafts.isAnswered(status)).toBe(false);
  });

  it("reads the pack again when the answer to a burn is lost", async () => {
    const lose = (bridge: ReturnType<typeof glimpseBridge>["bridge"], made: boolean) => {
      const post = bridge.post.bind(bridge);
      bridge.post = (async (path: string, body: Json) => {
        if (body.at !== "3:2") return post(path, body);
        if (made) await post(path, body);
        throw new Error("socket hang up");
      }) as typeof bridge.post;
    };
    const was = glimpseBridge();
    lose(was.bridge, true);
    expect((await pick(was.bridge, { card: was.names[0], burn: [was.names[1], was.names[2]], at: "3:1" })).answer).toMatchObject({ notBurned: [was.names[2]], at: "3:3", problem: expect.stringContaining("may have been made") });
    const not = glimpseBridge();
    lose(not.bridge, false);
    const { answer } = await pick(not.bridge, { card: not.names[0], burn: [not.names[1], not.names[2]], at: "3:1" });
    expect(answer).toMatchObject({ notBurned: [not.names[1], not.names[2]], at: "3:2" });
    expect(answer).not.toHaveProperty("burned");
    expect(answer).not.toHaveProperty("problem");

    const gone = glimpseBridge();
    lose(gone.bridge, true);
    const get = gone.bridge.get.bind(gone.bridge);
    gone.bridge.get = (async (path: string, query?: never) => {
      if (path === "/draft/pack" && gone.sent.length === 2) throw new Error("socket hang up");
      return get(path, query);
    }) as typeof gone.bridge.get;
    const unknown = (await pick(gone.bridge, { card: gone.names[0], burn: [gone.names[1], gone.names[2]], at: "3:1" })).answer;
    expect(unknown).toMatchObject({ notBurned: [gone.names[2]] });
    expect(unknown.problem).toContain(`the burn of '${gone.names[1]}', which may have been made`);
  });

  it("asks for the rest when a seat names fewer burns, and says which were not made", async () => {
    const one = glimpseBridge();
    const { answer } = await pick(one.bridge, { card: one.names[0], burn: [one.names[1]], at: "3:1" });
    expect(answer).toMatchObject({ burned: [one.names[1]], at: "3:3" });
    expect(answer.thisPick).toMatch(/^BURN: /);
    const cut = glimpseBridge(2);
    const late = await pick(cut.bridge, { card: cut.names[0], burn: [cut.names[1], cut.names[2]], at: "3:1" });
    expect(late.answer).toMatchObject({ burned: [cut.names[1]], notBurned: [cut.names[2]], waiting: true });
  });

  it("picks nothing when the burns do not fit the draft or the pack", async () => {
    const { bridge, sent, names: n } = glimpseBridge();
    for (const [args, why] of [
      [{ card: n[0], burn: [n[1], n[2], n[3]], at: "3:1" }, "2 of your burns follow this pick, and `burn` names 3."],
      [{ card: n[0], burn: [n[1], "Black Lotus"], at: "3:1" }, "The pack does not have 'Black Lotus'."],
      [{ card: n[0], burn: [n[0]], at: "3:1" }, "that many times"],
    ] as const) {
      const res = await pick(bridge, args as unknown as Json);
      expect(res.isError).toBe(true);
      expect(res.text).toContain(why);
      expect(res.text).toContain("Nothing was picked.");
    }
    expect((await pick(bridge, { card: n[0], burn: [n[1]], at: "3:4" })).answer).toMatchObject({ stale: true, at: "3:1" });
    expect(sent).toEqual([]);
    const { bridge: booster } = fakeBridge({ "GET /status": { lobby: event("Custom Cube: X") }, "GET /draft/pack": { ...named, at: "3:1", pickNumber: 1, pack: packCards } });
    expect((await pick(booster, { card: String(packCards[0].name), burn: [String(packCards[1].name)], at: "3:1" })).text).toContain("leave out `burn`");
  });

  it("says nothing of it in the booster draft that follows, or when the status cannot be read", async () => {
    const drafts = new DraftMemory();
    drafts.lobby(pancake);
    expect(drafts.pack(named, { commit: true }).thisPick).toMatch(/^KEEP: /);
    // A lobby that shows no event, as while a client reconnects, does not change what the draft is.
    drafts.lobby(undefined);
    drafts.lobby({ event: null });
    expect(drafts.pack(named, { commit: true }).thisPick).toBeDefined();
    drafts.lobby(event("Custom Cube: Best of Innistrad"));
    expect(drafts.pack(named, { commit: true })).not.toHaveProperty("thisPick");
    const { bridge } = fakeBridge({ "GET /draft/pack": named });
    const client = await connect(bridge);
    const res = await client.callTool({ name: "forge_draft_pack", arguments: {} });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).not.toHaveProperty("thisPick");
    await client.close();
  });
});

describe("a draft table", () => {
  const card = (name: string, more: Json = {}) => ({ name, set: "ISD", rarity: "Common", manaCost: "{1}{G}", type: "Creature - Wolf", colors: "G", power: "2", toughness: "2", oracle: `${name} text`, ...more });
  const base = { revision: 4, format: "Winston", variant: "winston", cube: "C", rules: "Winston draft. 90 cards.", started: true, over: false, you: "A", opponent: "B" };
  /** The seat at pile 1 of three, with one card drafted and one of the other seat's seen. */
  const turn = {
    ...base,
    at: "3:1",
    yourTurn: true,
    progress: "Turn 3, 80 cards in the stock",
    prompt: "You are at pile 1. Take it or pass it.",
    zones: [{ name: "Pile 1", size: 2, cards: [card("Wolf"), card("Bear", { oracle: "" })] }, { name: "Pile 2", size: 1 }, { name: "Stock", size: 80 }],
    moves: [{ action: "take", does: "Take pile 1: Wolf, Bear" }, { action: "pass", does: "Add a card" }],
    log: [{ round: "Turn 1", you: true, text: "took pile 1: Elk" }, { round: "Turn 2", you: false, text: "took pile 3, 2 cards" }],
    pool: [card("Elk")],
    opponentPool: [],
    opponentCount: 2,
  };
  const waiting = { ...turn, at: null, yourTurn: false, zones: turn.zones.slice(1), moves: [] };
  const summary = (state: Json) => ({ started: true, variant: "winston", over: state.over, progress: state.progress, at: state.at, yourTurn: state.yourTurn, prompt: state.prompt });
  const idle = { pickPending: false, poolReceived: false, packNumber: 0 };

  it("asks the seat to move when it is its turn, once per turn", () => {
    const status = (state: Json) => ({ revision: 9, draft: idle, table: summary(state) }) as never;
    const log = new EventLog();
    const moves = new MoveTracker(log);
    expect(moves.observe(status(turn))?.data).toEqual({ kind: "draft_move", prompt: "Turn 3, 80 cards in the stock. You are at pile 1. Take it or pass it.", revision: 9 });
    expect(moves.observe(status(turn))).toBeUndefined();
    expect(moves.observe(status({ ...turn, at: "3:2" }))).toBeDefined();
    expect(pendingMove(status(waiting))).toBeUndefined();
    // A seat whose ready flag is down is not asked for it while the draft runs, and is before it starts.
    const unready = { mySlot: 0, limitedMode: true, slots: [{ index: 0, name: "A", ready: false }] };
    expect(pendingMove({ revision: 9, draft: idle, lobby: unready, table: summary(waiting) } as never)).toBeUndefined();
    expect(pendingMove({ revision: 9, draft: idle, lobby: unready, table: { started: false } } as never)?.data.kind).toBe("lobby");
  });

  it("shows the table, with text once per name and the record since the last view", () => {
    const drafts = new DraftMemory();
    const view = drafts.table(turn, { commit: true });
    expect(view).toEqual({
      format: "Winston",
      at: "3:1",
      progress: turn.progress,
      prompt: turn.prompt,
      zones: [
        { name: "Pile 1", size: 2, cards: [{ name: "Wolf", manaCost: "{1}{G}", type: "Creature - Wolf", pt: "2/2" }, { name: "Bear", manaCost: "{1}{G}", type: "Creature - Wolf", pt: "2/2" }] },
        { name: "Pile 2", size: 1, faceDown: true },
        { name: "Stock", size: 80, faceDown: true },
      ],
      moves: turn.moves,
      cardText: { Wolf: "Wolf text", Elk: "Elk text" },
      since: ["Turn 1: you took pile 1: Elk", "Turn 2: B took pile 3, 2 cards"],
      drafted: { count: 1, colors: { G: 1 }, creatures: 1, other: 0, curve: { "2": 1 } },
      opponentDrafted: { count: 2, colors: {}, creatures: 0, other: 0, unknown: 2, curve: {} },
    });
    const again = drafts.table(turn, { commit: true });
    expect(again).not.toHaveProperty("cardText");
    expect(again).not.toHaveProperty("since");
    expect(drafts.table(turn, { commit: true, allText: true }).cardText).toEqual({ Wolf: "Wolf text" });
    // Before its first move the seat is sent the rules. A shorter record is another draft, so the text goes again.
    const first = drafts.table({ ...turn, at: "1:1", log: [], pool: [], opponentCount: 0 }, { commit: true });
    expect(first).toMatchObject({ rules: base.rules, cardText: { Wolf: "Wolf text" } });
    expect(first).not.toHaveProperty("drafted");
    expect(new DraftMemory().table({ ...base, started: false, revision: 1 }, { commit: true })).toEqual({ started: false, format: "Winston", rules: base.rules });
  });

  it("sends the text of a card that came to the pool unseen, and starts again in another event", () => {
    const drafts = new DraftMemory();
    const lobby = (eventId: string) => ({ event: { eventId, product: "Two-player draft, Winston: C" } });
    drafts.lobby(lobby("e1"));
    drafts.table(turn, { commit: true });
    const drawn = { ...turn, pool: [...turn.pool, card("Owl")] };
    expect(drafts.table(drawn, { commit: true }).cardText).toEqual({ Owl: "Owl text" });
    drafts.lobby(lobby("e1"));
    expect(drafts.table(drawn, { commit: true })).not.toHaveProperty("cardText");
    // The record of the next draft can be as long as the last one's by the time the seat reads it.
    drafts.lobby(lobby("e2"));
    const next = drafts.table(drawn, { commit: true });
    expect(next.cardText).toEqual({ Wolf: "Wolf text", Elk: "Elk text", Owl: "Owl text" });
    expect(next.since).toHaveLength(2);
  });

  it("names a big zone's cards alone once they were sent, keeps empty places, and lists the pool a move costs", () => {
    const drafts = new DraftMemory();
    const cards = Array.from({ length: 30 }, (_, i) => card(`Card ${i}`));
    const shared = { ...turn, zones: [{ name: "Shared pool", size: 30, cards }], moves: [{ action: "buy", does: "", from: "Shared pool", min: 1, max: 1, give: 3 }] };
    const zone = (view: Json) => (view.zones as Json[])[0];
    expect(zone(drafts.table(shared, { commit: true })).cards).toHaveLength(30);
    const later = drafts.table({ ...shared, zones: [{ name: "Shared pool", size: 29, cards: [...cards.slice(2), card("New")] }] }, { commit: true });
    expect(names(zone(later).cards)).toEqual(["New"]);
    expect(zone(later).sentBefore).toHaveLength(28);
    expect(later.pool).toEqual(["Elk"]);
    expect(zone(drafts.table({ ...turn, zones: [{ name: "Row 1", size: 1, cards: [null, card("Wolf"), null] }] }, { commit: true })).cards).toEqual([null, expect.objectContaining({ name: "Wolf" }), null]);
  });

  it("carries the table in the event, and takes a move as proof the seat read it", async () => {
    const { bridge, calls } = fakeBridge({ "GET /table": turn, "POST /table/act": { ...waiting, stale: true, problem: "It is not your turn." } });
    const status = { revision: 9, draft: idle, table: summary(turn) } as never;
    const seen = await eventView(bridge, memoryFor(bridge), status, { kind: "draft_move" });
    expect(seen).toMatchObject({ at: "3:1", cardText: { Wolf: "Wolf text" } });
    expect(seen).not.toHaveProperty("prompt");
    expect(await eventView(bridge, memoryFor(bridge), { revision: 9, table: summary({ ...turn, at: "2:1" }) } as never, { kind: "draft_move" })).toBeUndefined();
    const client = await connect(bridge);
    const stale = (await client.callTool({ name: "forge_draft_move", arguments: { action: "take", at: "3:1" } })).structuredContent as Json;
    expect(stale).toMatchObject({ stale: true, problem: "It is not your turn.", waiting: true });
    expect(stale).not.toHaveProperty("since");
    expect(calls.find((c) => c.path === "/table/act")?.body).toEqual({ action: "take", at: "3:1" });
    expect((await client.callTool({ name: "forge_draft_table", arguments: {} })).structuredContent).not.toHaveProperty("cardText");
    const full = await client.callTool({ name: "forge_draft_table", arguments: { full: true } });
    expect(full.structuredContent, JSON.stringify(full.content)).toHaveProperty("log");
    await client.close();
  });

  it("refuses the pack tools while a draft is at a table, and says what to call", async () => {
    const none = { ...named, at: null, pickPending: false, pack: undefined, picks: [] };
    const ask = async (table: Json, name: string, args: Json = {}) => {
      const { bridge } = fakeBridge({ "GET /draft/pack": none, "GET /status": { lobby: {} }, "POST /draft/pick": { stale: true, at: null }, "GET /table": table });
      const client = await connect(bridge);
      const res = await client.callTool({ name, arguments: args });
      await client.close();
      return res;
    };
    // Seen in a Rochester draft: told to wait for a pack, the seat ended its turn and the table waited for it.
    for (const args of [{ card: "Wolf", at: "3:1" }, { card: "Wolf" }, { card: "Wolf", at: "3:1", burn: ["Elk"] }]) {
      const mine = await ask(turn, "forge_draft_pick", args);
      expect(mine.isError).toBe(true);
      expect(JSON.stringify(mine.content)).toMatch(/It is your move: make it with forge_draft_move and `at` .*3:1/);
    }
    expect(JSON.stringify((await ask(waiting, "forge_draft_pack")).content)).toContain("The other seat is to move");
    expect((await ask({ ...turn, over: true }, "forge_draft_pack")).structuredContent).toMatchObject({ waiting: true });
    expect((await ask({ ...turn, started: false }, "forge_draft_pack")).structuredContent).toMatchObject({ waiting: true });
  });

  it("answers a move with the seat's next turn, with waiting, or with the pool", async () => {
    const answer = async (next: Json, draft: Json = idle) => {
      const { bridge, calls } = fakeBridge({ "POST /table/act": next, "GET /table": next, "GET /wait": { revision: 12, draft, table: summary(next) }, "GET /draft/pool": pool });
      const client = await connect(bridge);
      const res = await client.callTool({ name: "forge_draft_move", arguments: { action: "split", at: "3:1", cards: ["Wolf"], give: ["Elk"] } });
      await client.close();
      expect(calls[0].body).toEqual({ action: "split", at: "3:1", cards: ["Wolf"], give: ["Elk"] });
      return res.structuredContent as Json;
    };
    const next = await answer({ ...turn, at: "3:2" });
    expect(next.at).toBe("3:2");
    expect(next).not.toHaveProperty("revision");
    expect(await answer(waiting)).toMatchObject({ waiting: true, revision: 12 });
    const { zones: _zones, moves: _moves, prompt: _prompt, progress: _progress, ...rest } = waiting;
    expect(await answer({ ...rest, over: true }, { ...idle, poolReceived: true })).toMatchObject({ over: true, pool: { poolReceived: true, size: 45 } });
  });
});

describe("forge_draft_pick with at", () => {
  const idle = { revision: 5, draft: { pickPending: false, poolReceived: false, at: null, picks: ["Shock"] } };
  const made = { picked: { name: "Shock" }, packNumber: 3, pickNumber: 1 };
  const posted = (calls: { path: string; body?: unknown }[]) => calls.filter((c) => c.path === "/draft/pick").map((c) => c.body);

  it("names the pack to the bridge, and a stale pick answers with the pack waiting now", async () => {
    expect(named.at).toBe("3:1");
    const later = { ...named, at: "3:2", pickNumber: 2 };
    const { bridge, calls } = fakeBridge({ "GET /draft/pack": later, "POST /draft/pick": fixture("draft-POST_draft_pick_stale.json"), "GET /wait": idle });
    const client = await connect(bridge);
    const answer = (await client.callTool({ name: "forge_draft_pick", arguments: { card: "0", at: "3:1" } })).structuredContent as Json;
    expect(posted(calls)).toEqual([{ card: "0", at: "3:1" }]);
    expect(answer).toMatchObject({ stale: true, at: "3:2", pickNumber: 2 });
    expect(answer.pack).toHaveLength(15);
    expect(answer.picked).toBeUndefined();
    // Nothing was picked, so there is no next pack to hold for.
    expect(calls.some((c) => c.path === "/wait")).toBe(false);
    const bad = await client.callTool({ name: "forge_draft_pick", arguments: { card: "0", at: "2.7" } });
    expect(bad.isError).toBe(true);
    await client.close();
  });

  it("takes a pick that names a pack as proof the seat read that pack's event", async () => {
    // The pick is refused, and the pack it named is still the one waiting: its text is not sent again.
    const { bridge } = fakeBridge({ "GET /draft/pack": named, "POST /draft/pick": { stale: true, at: "3:1" } });
    const client = await connect(bridge);
    expect(draftFor(bridge).pack(named, { commit: false }).cardText).toBeDefined();
    const answer = (await client.callTool({ name: "forge_draft_pick", arguments: { card: "0", at: "3:1" } })).structuredContent as Json;
    expect(answer).toMatchObject({ stale: true, at: "3:1" });
    expect(answer.cardText).toBeUndefined();
    await client.close();
  });

  it("sends no pick that names no pack, and answers with the pack waiting now", async () => {
    const { bridge, calls } = fakeBridge({ "GET /draft/pack": named, "POST /draft/pick": made, "GET /wait": idle });
    const client = await connect(bridge);
    const refused = (await client.callTool({ name: "forge_draft_pick", arguments: { card: "0" } })).structuredContent as Json;
    expect(refused).toMatchObject({ stale: true, at: "3:1", problem: expect.stringContaining("named no pack") });
    expect(refused.pack).toHaveLength(15);
    expect(refused.picked).toBeUndefined();
    // Also straight after a tool result showed the pack: the pick may be one sent again after a lost answer.
    await client.callTool({ name: "forge_draft_pack", arguments: {} });
    await client.callTool({ name: "forge_draft_pick", arguments: { card: "Spined Wurm" } });
    expect(posted(calls)).toEqual([]);
    expect(calls.some((c) => c.path === "/wait")).toBe(false);
    await client.callTool({ name: "forge_draft_pick", arguments: { card: "0", at: refused.at } });
    expect(posted(calls)).toEqual([{ card: "0", at: "3:1" }]);
    await client.close();
  });

  it("answers a pick that names no pack with waiting when no pack is there", async () => {
    const { bridge, calls } = fakeBridge({ "GET /draft/pack": { ...named, at: null, pickPending: false, pack: undefined, picks: [] }, "POST /draft/pick": made });
    const client = await connect(bridge);
    const refused = (await client.callTool({ name: "forge_draft_pick", arguments: { card: "0" } })).structuredContent as Json;
    expect(refused).toEqual({ stale: true, waiting: true, problem: expect.stringContaining("named no pack") });
    expect(posted(calls)).toEqual([]);
    await client.close();
  });

  it("compares before the pick with a bridge that does not check, and says so", async () => {
    const { bridge, calls } = fakeBridge({ "GET /draft/pack": pack, "POST /draft/pick": made, "GET /wait": { ...idle, draft: { pickPending: false, picks: [] } } });
    const client = await connect(bridge);
    const stale = (await client.callTool({ name: "forge_draft_pick", arguments: { card: "0", at: "2:15" } })).structuredContent as Json;
    expect(stale).toMatchObject({ stale: true, at: "3:1" });
    expect(posted(calls)).toEqual([]);
    const answer = (await client.callTool({ name: "forge_draft_pick", arguments: { card: "0", at: "3:1" } })).structuredContent as Json;
    expect(answer).toMatchObject({ picked: { name: "Shock" }, weakCheck: true, waiting: true });
    expect(posted(calls)).toEqual([{ card: "0" }]);
    await client.close();
  });
});

describe("forge_draft_pack and forge_draft_pool", () => {
  it("return the bridge's own answer with full", async () => {
    const client = await connect(fakeBridge({ "GET /draft/pack": pack, "GET /draft/pool": pool }).bridge);
    expect((await client.callTool({ name: "forge_draft_pack", arguments: { full: true } })).structuredContent).toEqual(pack);
    expect((await client.callTool({ name: "forge_draft_pool", arguments: { full: true } })).structuredContent).toEqual(pool);
    const compact = (await client.callTool({ name: "forge_draft_pool", arguments: {} })).structuredContent as Json;
    expect(compact.cards).toHaveLength(39);
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(pool).length * 0.6);
    const { cardText: _text, ...again } = (await client.callTool({ name: "forge_draft_pool", arguments: {} })).structuredContent as Json;
    expect(_text).toBeUndefined();
    expect(JSON.stringify(again).length).toBeLessThan(JSON.stringify(pool).length * 0.35);
    await client.close();
  });
});

describe("forge_draft_deck", () => {
  const built = fixture("draft-POST_draft_deck.json");
  const main = ["Serra Angel", "Volcanic Strength", "Volcanic Strength", "Plains"];
  const lobby = (ready: boolean) => ({ mySlot: 1, limitedMode: true, slots: [{ index: 0, name: "Ola", ready: true }, { index: 1, name: "Agent", ready }] });

  it("describes the deck once and says whether the seat is ready", async () => {
    const { bridge } = fakeBridge({ "POST /draft/deck": built, "GET /draft/pool": pool, "GET /status": { revision: 9, lobby: lobby(false) } });
    const client = await connect(bridge);
    const first = (await client.callTool({ name: "forge_draft_deck", arguments: { main, lands: { Plains: 17 } } })).structuredContent as Json;
    expect(first).toMatchObject({ size: 40, lands: 17, problem: null, ready: false });
    const cards = first.cards as Card[];
    expect(cards.map((c) => [c.name, c.count])).toEqual([["Serra Angel", 1], ["Volcanic Strength", 2], ["Plains", 1]]);
    expect(cards[0].text).toContain("Flying");
    expect(first.counts).toMatchObject({ count: 4, creatures: 1, other: 2, lands: 1, colors: { W: 1, R: 2 } });
    // The game leaves out the text of the cards described here.
    const game = { inGame: true, prompt: "Priority", promptCount: 1, priorityPrompt: true, turn: 1, phase: "MAIN1", players: [{ name: "Agent", isMe: true, life: 20, hand: [{ id: 1, name: "Serra Angel", text: "Flying, vigilance" }, { id: 2, name: "Shock", text: "Shock deals 2 damage to any target." }] }] };
    const view = await memoryFor(bridge).view(bridge, game, { commit: true });
    expect(view.cardText).toEqual({ Shock: "Shock deals 2 damage to any target." });
    // A changed deck has text only for the card that is new to it.
    const second = (await client.callTool({ name: "forge_draft_deck", arguments: { main: [...main, "Silence"], lands: {} } })).structuredContent as Json;
    expect((second.cards as Card[]).filter((c) => c.text !== undefined).map((c) => c.name)).toEqual(["Silence"]);
    await client.close();
  });

  it("still answers with the built deck when the status cannot be read", async () => {
    const client = await connect(fakeBridge({ "POST /draft/deck": built }).bridge);
    const res = await client.callTool({ name: "forge_draft_deck", arguments: { main, lands: {} } });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toEqual(built);
    await client.close();
  });
});

describe("forge.your_move for a draft", () => {
  const revision = 4;
  /** A seat whose bridge has a pack waiting at 3:1. */
  function waitingSeat() {
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const fetchImpl: typeof fetch = async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/wait" || path === "/status") {
        await new Promise((r) => setTimeout(r, 20));
        return json({ revision, game: { inGame: false }, draft: { ...named, pack: undefined } });
      }
      return path === "/draft/pack" ? json(named) : json({ error: `unknown route ${path}` }, 400);
    };
    return createSeat(undefined, new Bridge({ baseUrl: "http://bridge.test", fetch: fetchImpl }));
  }

  it("is not emitted for a burn that a pick has named, until that call gives it up", async () => {
    const seat = waitingSeat();
    const kinds: unknown[] = [];
    seat.events.onEmit((event) => kinds.push(event.data.at));
    draftFor(seat.bridge).answering(["3:1"], true);
    seat.start(() => {});
    await new Promise((r) => setTimeout(r, 120));
    expect(kinds).toEqual([]);
    const emitted = new Promise((resolve) => seat.events.onEmit(resolve));
    // The seat's status does not change again, since it is the seat that is to pick.
    draftFor(seat.bridge).answering(["3:1"], false);
    await emitted;
    seat.stop();
    expect(kinds).toEqual(["3:1"]);
  });

  it("is emitted for a burn that was given up while the bridge did not answer", async () => {
    const seat = waitingSeat();
    const drafts = draftFor(seat.bridge);
    drafts.answering(["3:1"], true);
    expect(drafts.isAnswered({ draft: { pickPending: true, at: "3:1" } })).toBe(true);
    const get = seat.bridge.get.bind(seat.bridge);
    let asked = 0;
    seat.bridge.get = (async (path: string, query?: never) => {
      if (path === "/status" && asked++ === 0) throw new Error("connection refused");
      return get(path, query);
    }) as typeof seat.bridge.get;
    const emitted = new Promise<EventOccurrence>((resolve) => seat.events.onEmit(resolve));
    drafts.answering(["3:1"], false);
    expect((await emitted).data).toMatchObject({ kind: "draft_pick", at: "3:1" });
    expect(asked).toBe(2);
    seat.stop();
  });

  it("is asked for once when the burn was given up and what follows the status throws", async () => {
    const seat = waitingSeat();
    const drafts = draftFor(seat.bridge);
    drafts.answering(["3:1"], true);
    expect(drafts.isAnswered({ draft: { pickPending: true, at: "3:1" } })).toBe(true);
    const get = seat.bridge.get.bind(seat.bridge);
    let asked = 0;
    seat.bridge.get = (async (path: string, query?: never) => {
      if (path === "/status") asked++;
      return get(path, query);
    }) as typeof seat.bridge.get;
    seat.events.onEmit(() => {
      throw new Error("listener failed");
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    drafts.answering(["3:1"], false);
    await vi.waitFor(() => expect(logged).toHaveBeenCalled());
    const lines = logged.mock.calls.map((call) => String(call[0]));
    logged.mockRestore();
    seat.stop();
    expect(lines).toEqual(["forge-mcp-server: the status after a burn was given up was not handled: listener failed"]);
    expect(asked).toBe(1);
  });

  it("is emitted by the seat's watcher with the pack", async () => {
    const seat = waitingSeat();
    const emitted = new Promise<EventOccurrence>((resolve) => seat.events.onEmit(resolve));
    seat.start(() => {});
    const { data } = await emitted;
    seat.stop();
    expect(data).toMatchObject({ kind: "draft_pick", at: "3:1", packNumber: 3, pickNumber: 1, drafted: { count: 30 } });
    expect(data.pack).toHaveLength(15);
    expect(Object.keys(data.cardText as Json).length).toBeGreaterThan(0);
  });

  it("carries the pack for a pick and the pool for a deck", async () => {
    const drafts = new DraftMemory();
    const moves = new MoveTracker(new EventLog());
    const picking = { revision: 2, game: { inGame: false }, draft: { packNumber: 3, pickNumber: 1, pickPending: true, secondsLeft: 118 } };
    const pick = await moves.observeWith(picking, async () => drafts.pack(pack, { commit: false }));
    expect(pick?.data).toMatchObject({ kind: "draft_pick", packNumber: 3, pickNumber: 1, secondsLeft: 120, drafted: { count: 30 } });
    expect(pick?.data.pack).toHaveLength(15);
    expect(Object.keys(pick?.data.cardText as Json)).toHaveLength(PACK_TEXTS);
    const seat = { mySlot: 1, limitedMode: true, slots: [{ index: 1, name: "Agent", ready: true }], event: { eventId: "e1", phase: "DRAFTING" } };
    const done = { revision: 3, game: { inGame: false }, lobby: seat, draft: { packNumber: 3, pickNumber: 15, pickPending: false, poolReceived: true, poolEventId: "e1" } };
    const deck = await moves.observeWith(done, async () => ({ pool: drafts.pool(pool, { commit: false }) }));
    expect(deck?.data).toMatchObject({ kind: "deck", pool: { size: 45, counts: { count: 45 } } });
  });

  it("asks an unready seat with its deck built for the ready flag alone", () => {
    const moves = new MoveTracker(new EventLog());
    const lobby = {
      mySlot: 1,
      limitedMode: true,
      slots: [{ index: 1, name: "Agent", ready: false }],
      event: { eventId: "e1", phase: "DRAFTING" },
      myDeck: { name: "Draft", mainSize: 40, sideboardSize: 22 },
    };
    const draft = { packNumber: 3, pickNumber: 15, pickPending: false, poolReceived: true, poolEventId: "e1" };
    expect(moves.observe({ revision: 4, game: { inGame: false }, lobby, draft })?.data).toMatchObject({
      kind: "lobby",
      prompt: "Your deck for the Limited match is set and you are not ready. Ready up with forge_lobby_ready.",
    });
  });
});
