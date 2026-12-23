import type { Bridge } from "./bridge.js";
import { burns, burnsAfter, stepsOf, thisPick } from "./two-player.js";
import { plainText } from "./view.js";

type Json = Record<string, unknown>;

/** How long forge_draft_pick holds its answer for the next pack or the pool. The bridge waits in whole seconds, so it can be up to a second more. */
const PICK_HOLD_MS = 2000;
/** How many event views are kept for a pick or a deck to name. */
const PEEKS = 4;
/** In a zone with more cards than this, the ones sent before are listed by name alone. */
const BIG_ZONE = 20;
const COLOR_ORDER = ["W", "U", "B", "R", "G"];

const list = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : []);
const key = (name: unknown): string => String(name ?? "").trim().toLowerCase();

/** The mana value of a cost as the bridge writes it, such as `{2}{W}{W}`. A land's "no cost" is 0. */
export function manaValue(cost: unknown): number {
  let total = 0;
  for (const [, symbol] of String(cost ?? "").matchAll(/\{([^}]+)\}/g)) {
    if (/^\d+/.test(symbol)) total += Number.parseInt(symbol, 10);
    else if (!/^[XYZ]$/.test(symbol)) total += 1;
  }
  return total;
}

const isLand = (card: Json): boolean => /\bLand\b/.test(String(card.type ?? ""));
const colorsOf = (card: Json): string[] => String(card.colors ?? "").match(/[WUBRG]/g) ?? [];

/** Counts of a list of cards: by colour, creatures and other spells, lands, and the mana values of the spells. */
export function tally(cards: Json[], unknown = 0): Json {
  const colors: Record<string, number> = {};
  const curve: Record<string, number> = {};
  let creatures = 0;
  let other = 0;
  let lands = 0;
  for (const card of cards) {
    if (isLand(card)) {
      lands++;
      continue;
    }
    if (/\bCreature\b/.test(String(card.type ?? ""))) creatures++;
    else other++;
    const mine = colorsOf(card);
    for (const color of mine.length ? mine : ["colorless"]) colors[color] = (colors[color] ?? 0) + 1;
    const value = manaValue(card.manaCost);
    const slot = value >= 6 ? "6+" : String(value);
    curve[slot] = (curve[slot] ?? 0) + 1;
  }
  const sorted = Object.fromEntries(Object.entries(curve).sort(([a], [b]) => Number.parseInt(a, 10) - Number.parseInt(b, 10)));
  return { count: cards.length + unknown, colors, creatures, other, ...(lands > 0 ? { lands } : {}), ...(unknown > 0 ? { unknown } : {}), curve: sorted };
}

/** What names the pack waiting for a pick, as `pack:pick`, or undefined when none is. A bridge before 0.1.11 does not send it. */
export function packAt(draft: Json): string | undefined {
  if (draft.pickPending !== true) return undefined;
  return typeof draft.at === "string" ? draft.at : `${String(draft.packNumber)}:${String(draft.pickNumber)}`;
}

/** A pack or pool card without its text, its printing, and the fields that say nothing. */
function shown(card: Json): Json {
  const out: Json = { name: card.name };
  if (card.manaCost && card.manaCost !== "no cost") out.manaCost = card.manaCost;
  if (card.type) out.type = card.type;
  if (card.power != null && card.toughness != null) out.pt = `${String(card.power)}/${String(card.toughness)}`;
  if (card.rarity && card.rarity !== "Common" && card.rarity !== "BasicLand") out.rarity = card.rarity;
  return out;
}

/** Forge's card scripts write a line break inside rules text as the two characters `\n`. */
const oracle = (card: Json): string => plainText(String(card.oracle ?? "").replaceAll("\\n", "\n"));

/** Where a card sorts in a pool: by colour, then many colours, colourless, lands. */
function group(card: Json): number {
  if (isLand(card)) return 8;
  const mine = colorsOf(card);
  if (mine.length === 0) return 7;
  return mine.length > 1 ? 6 : COLOR_ORDER.indexOf(mine[0]);
}

/**
 * Builds what the draft tools return and what `forge.your_move` carries for a pick or a pool: the cards without
 * their printing, rules text once per card name, and counts of what the seat has drafted. One per bridge.
 */
export class DraftMemory {
  /** Card names whose rules text the seat has been sent in this event. */
  private told = new Set<string>();
  /** How many lines of a draft table's record the seat has been sent. */
  private lines = 0;
  /** What the seat would have been told had it read an event's view, by the ask the view was for. */
  private peeks = new Map<string, { told: Set<string>; lines: number }>();
  /** Every card seen in a pack or the pool, by name, for counting the picks. */
  private known = new Map<string, Json>();
  /** Deck cards whose text a forge_draft_deck answer carried. */
  private deckTold = new Set<string>();
  private pickCount = 0;
  private poolEvent: string | undefined;
  /** The draft event the bridge named last. Bridge 0.1.12-rc.1. */
  private draftEvent: string | undefined;
  /** The order of picks when the lobby's event is a two-player draft. */
  private steps: string | undefined;
  /** The packs, as `pack:pick`, whose pick is a burn that a forge_draft_pick call has already named, with how many calls have. */
  private answered = new Map<string, number>();
  /** Whether the seat was not told of such a pick. */
  private withheld = false;
  /** Called when a call gives up a burn that the seat was not told of. The seat has to be told of it now. */
  onGivenUp: (() => void) | undefined;
  /** The id of the lobby's event. Two drafts can have a pack and pick of the same number. */
  private lobbyEvent: string | undefined;
  /** The latest pack seen waiting, as pack number times 100 plus pick number. */
  private lastPack = 0;
  /** Whether the bridge checks a pick's `at` with the pick, known once a draft answer of its has been read. Bridge 0.1.11. */
  bridgeChecks: boolean | undefined;

  /** A new event: nothing of it has been sent. `known` stays, since a card's cost and type are the same in any event. */
  private reset(): void {
    this.told.clear();
    this.lines = 0;
    this.peeks.clear();
    this.deckTold.clear();
    this.poolEvent = undefined;
    this.lastPack = 0;
    this.pickCount = 0;
  }

  /** Takes from a status's lobby which draft this is. A draft answer does not say. A lobby that shows no event changes nothing. */
  lobby(lobby: unknown): void {
    const event = (lobby as { event?: { product?: unknown; eventId?: unknown } | null } | null | undefined)?.event;
    if (!event) return;
    this.steps = stepsOf(event.product);
    const id = String(event.eventId ?? "");
    if (id === this.lobbyEvent) return;
    // Another event than the one before: nothing of it has been sent.
    if (this.lobbyEvent !== undefined) this.reset();
    this.answered.clear();
    this.lobbyEvent = id;
  }

  /** Whether the card picked at that place in a pack was burned. */
  burned(pickNumber: unknown): boolean {
    return burns(this.steps, pickNumber);
  }

  /** A call has named the burns at these places, so the seat is not to be told of them, or it is again when they were not made. */
  answering(places: string[], on: boolean): void {
    for (const place of places) {
      const calls = (this.answered.get(place) ?? 0) + (on ? 1 : -1);
      if (calls > 0) this.answered.set(place, calls);
      else this.answered.delete(place);
    }
    if (on || !places.length || !this.withheld) return;
    this.withheld = false;
    this.onGivenUp?.();
  }

  /** Whether the pick this status asks for is a burn that a call in progress or done has named. */
  isAnswered(status: { draft?: unknown; lobby?: { event?: { eventId?: unknown } | null } | null }): boolean {
    const event = status.lobby?.event;
    if (event && String(event.eventId ?? "") !== this.lobbyEvent) return false;
    const at = packAt((status.draft ?? {}) as Json);
    const named = at !== undefined && this.answered.has(at);
    if (named) this.withheld = true;
    return named;
  }

  /**
   * Why a pick at `pickNumber` cannot be sent with these burns, or undefined when it can: the draft has no such burns
   * after it, or the pack does not have every card. The pick is a name or a place in the pack, and the burns are names.
   */
  cannotBurn(pack: Json[], pickNumber: unknown, card: string, burn: string[]): string | undefined {
    const allowed = burnsAfter(this.steps, pickNumber);
    if (burn.length > allowed) {
      return allowed === 0 ? "No burn of yours follows this pick, so leave out `burn`." : `${allowed} of your burns follow${allowed === 1 ? "s" : ""} this pick, and \`burn\` names ${burn.length}.`;
    }
    const left = pack.map((c) => key(c.name));
    const pick = /^\d+$/.test(card.trim()) ? (left[Number(card)] ?? card) : card;
    for (const name of [pick, ...burn]) {
      const at = left.indexOf(key(name));
      if (at < 0) return `The pack does not have '${name}'${key(pick) === key(name) || burn.filter((b) => key(b) === key(name)).length > 1 ? " that many times" : ""}.`;
      left.splice(at, 1);
    }
    return undefined;
  }

  /** Rules text for the names not sent before, or for every name with `all`. Adds them to `told`. */
  private texts(cards: Json[], told: Set<string>, all = false): Record<string, string> {
    const text: Record<string, string> = {};
    for (const card of cards) {
      const name = String(card.name ?? "");
      const words = oracle(card);
      if (!name || !words) continue;
      if (all || !told.has(name)) text[name] = words;
      told.add(name);
    }
    return text;
  }

  private keep(told: Set<string>, ask: string, commit: boolean, lines = this.lines): void {
    if (commit) {
      this.told = told;
      this.lines = lines;
      return;
    }
    this.peeks.set(ask, { told, lines });
    for (const old of [...this.peeks.keys()].slice(0, -PEEKS)) this.peeks.delete(old);
  }

  /** The seat answered this ask, so it has read the event that reported it. */
  saw(ask: string): void {
    const peek = this.peeks.get(ask);
    for (const name of peek?.told ?? []) this.told.add(name);
    this.lines = Math.max(this.lines, peek?.lines ?? 0);
  }

  /**
   * The view of a `GET /table` answer: what lies on the table, the moves open to the seat, what has happened since
   * the last view, rules text for names not sent before, and counts of both pools. `commit` is as for a pack.
   */
  table(state: Json, opts: { commit: boolean; allText?: boolean }): Json {
    if (state.started !== true) return { started: false, format: state.format, rules: state.rules };
    const log = list(state.log);
    // A new draft: its record is shorter than what was sent of the last one, or a pool has come since.
    if (log.length < this.lines || (this.poolEvent !== undefined && state.over !== true)) this.reset();
    const view: Json = { format: state.format };
    const mine = list(state.pool);
    const theirs = list(state.opponentPool);
    const told = new Set(this.told);
    for (const card of [...mine, ...theirs]) this.known.set(key(card.name), card);
    if (state.over === true) {
      view.over = true;
    } else {
      if (typeof state.at === "string") view.at = state.at;
      else view.waiting = true;
      view.progress = state.progress;
      view.prompt = state.prompt;
      // Until the seat has moved it may not know the draft.
      if (!log.some((line) => line.you === true)) view.rules = state.rules;
      const zones = list(state.zones);
      view.zones = zones.map((zone) => {
        if (!Array.isArray(zone.cards)) return { name: zone.name, size: zone.size, faceDown: true };
        const cards = zone.cards as (Json | null)[];
        const brief = cards.length > BIG_ZONE && !opts.allText ? cards.filter((card) => card && told.has(String(card.name))) : [];
        return {
          name: zone.name,
          size: zone.size,
          cards: cards.filter((card) => !brief.includes(card)).map((card) => card && shown(card)),
          ...(brief.length > 0 && { sentBefore: brief.map((card) => card!.name) }),
        };
      });
      const moves = list(state.moves);
      if (moves.length) view.moves = moves;
      // A move that costs cards of the pool names them.
      if (moves.some((move) => move.give != null)) view.pool = mine.map((card) => card.name);
      const open = zones.flatMap((zone) => list(zone.cards)).filter(Boolean);
      for (const card of open) this.known.set(key(card.name), card);
      // A pool can hold a card the seat never saw on the table, as the one drawn after Winston's last pile.
      const text = { ...this.texts(open, told, opts.allText), ...this.texts(mine, told) };
      // A card with no rules text has been sent too.
      for (const card of open) told.add(String(card.name));
      if (Object.keys(text).length) view.cardText = text;
    }
    const since = log.slice(this.lines).map((line) => `${String(line.round)}: ${line.you === true ? "you" : String(state.opponent)} ${String(line.text)}`);
    if (since.length) view.since = since;
    if (mine.length) view.drafted = tally(mine);
    const count = Number(state.opponentCount ?? theirs.length);
    if (count > 0) view.opponentDrafted = tally(theirs, count - theirs.length);
    this.keep(told, `table:${String(state.at)}`, opts.commit, log.length);
    return view;
  }

  /**
   * The view of a `GET /draft/pack` answer. With `commit` the seat is taken to have read it, as it has a tool
   * result. Without, as for an event that may never reach the model, it is kept until a pick names that pack.
   */
  pack(draft: Json, opts: { commit: boolean; allText?: boolean }): Json {
    const picks = Array.isArray(draft.picks) ? (draft.picks as string[]) : [];
    const pending = draft.pickPending === true;
    const order = pending ? Number(draft.packNumber) * 100 + Number(draft.pickNumber) : 0;
    // A new draft: the bridge has cleared the pick list, or a pack waits though the last thing seen was a pool, as
    // after a sealed event, or a pack waits that comes before the last one seen, as when a draft ended without pools.
    // Or the bridge names another event: a seat that left a draft before its first pick and picks second in the next
    // one has no smaller pick list and no earlier pack.
    const event = typeof draft.eventId === "string" ? draft.eventId : undefined;
    const another = event !== undefined && this.draftEvent !== undefined && event !== this.draftEvent;
    if (another || picks.length < this.pickCount || (pending && (this.poolEvent !== undefined || order < this.lastPack))) this.reset();
    if (event !== undefined) this.draftEvent = event;
    // The order of picks is the lobby's event's. This pack is another's when the status could not be read since.
    if (event !== undefined && this.lobbyEvent !== undefined && event !== this.lobbyEvent) this.steps = undefined;
    this.pickCount = picks.length;
    if (pending) this.lastPack = order;
    const cards = list(draft.pack);
    for (const card of cards) this.known.set(key(card.name), card);
    const view: Json = {};
    this.bridgeChecks = "at" in draft;
    if (pending) {
      view.at = packAt(draft)!;
      view.packNumber = draft.packNumber;
      view.pickNumber = draft.pickNumber;
      const what = thisPick(this.steps, draft.pickNumber);
      if (what !== undefined) view.thisPick = what;
      if (typeof draft.secondsLeft === "number") view.secondsLeft = draft.secondsLeft;
      // The host counts the packs at each seat when any seat picks. The seat's own count includes the pack shown.
      // Two picks close together can deliver their counts out of order, so this can be a pack off either way.
      const depths = Array.isArray(draft.seatQueueDepths) ? (draft.seatQueueDepths as number[]) : [];
      const behind = (depths[Number(draft.seatIndex)] ?? 0) - 1;
      if (behind > 0) view.queued = behind;
      view.pack = cards.map(shown);
      const told = new Set(this.told);
      const text = this.texts(cards, told, opts.allText);
      if (Object.keys(text).length) view.cardText = text;
      this.keep(told, `pack:${String(draft.packNumber)}:${String(draft.pickNumber)}`, opts.commit);
    } else if (draft.poolReceived === true) {
      view.poolReceived = true;
    } else {
      view.waiting = true;
    }
    const mine = picks.map((name) => this.known.get(key(name)));
    const seen = mine.filter((card): card is Json => card !== undefined);
    if (picks.length) view.drafted = tally(seen, mine.length - seen.length);
    if (Array.isArray(draft.autoPicks) && draft.autoPicks.length) view.autoPicks = draft.autoPicks;
    return view;
  }

  /** The view of a `GET /draft/pool` answer: one entry per card name, sorted by colour and cost, with counts. */
  pool(pool: Json, opts: { commit: boolean; allText?: boolean }): Json {
    if (pool.poolReceived !== true) return { poolReceived: false };
    const event = String(pool.eventId ?? "");
    // A second pool with no pack in between is a sealed event after an earlier event.
    if (this.poolEvent !== undefined && this.poolEvent !== event) this.reset();
    this.poolEvent = event;
    const cards = list(pool.cards);
    const byName = new Map<string, { card: Json; count: number }>();
    for (const card of cards) {
      this.known.set(key(card.name), card);
      const entry = byName.get(String(card.name));
      if (entry) entry.count++;
      else byName.set(String(card.name), { card, count: 1 });
    }
    const sorted = [...byName.values()].sort(
      (a, b) => group(a.card) - group(b.card) || manaValue(a.card.manaCost) - manaValue(b.card.manaCost) || String(a.card.name).localeCompare(String(b.card.name)),
    );
    const told = new Set(this.told);
    const text = this.texts(cards, told, opts.allText);
    this.keep(told, `pool:${event}`, opts.commit);
    return {
      poolReceived: true,
      eventId: pool.eventId,
      name: pool.name,
      landSet: pool.landSet,
      size: pool.size,
      counts: tally(cards),
      cards: sorted.map(({ card, count }) => ({ count, ...shown(card) })),
      ...(Object.keys(text).length > 0 ? { cardText: text } : {}),
    };
  }

  /**
   * The deck the seat built, from the pool it came from: each main-deck card with its count and, the first time a
   * deck answer names it, its rules text. `briefed` has the names the game need not send text for again.
   */
  deck(pool: Json, main: string[]): { cards: Json[]; counts: Json; briefed: string[] } {
    this.saw(`pool:${String(pool.eventId ?? "")}`);
    const byName = new Map(list(pool.cards).map((card) => [key(card.name), card]));
    const entries = new Map<string, { card: Json; count: number }>();
    for (const name of main) {
      const card = byName.get(key(name));
      if (!card) continue;
      const entry = entries.get(key(name));
      if (entry) entry.count++;
      else entries.set(key(name), { card, count: 1 });
    }
    const chosen = [...entries.values()];
    const cards = chosen.map(({ card, count }) => {
      const name = String(card.name);
      const text = oracle(card);
      const out: Json = { count, ...shown(card) };
      if (text && !this.deckTold.has(name)) out.text = text;
      this.deckTold.add(name);
      return out;
    });
    return {
      cards,
      counts: tally(chosen.flatMap(({ card, count }) => Array.from({ length: count }, () => card))),
      briefed: chosen.map(({ card }) => String(card.name)),
    };
  }
}

const memories = new WeakMap<Bridge, DraftMemory>();

/** One memory per bridge, shared by every server instance of the process. */
export function draftFor(bridge: Bridge): DraftMemory {
  let memory = memories.get(bridge);
  if (!memory) memories.set(bridge, (memory = new DraftMemory()));
  return memory;
}

type TableStatus = { revision?: number; draft?: Json; table?: { at?: unknown; over?: unknown } | null; lobby?: unknown };

/** Waits on the bridge until `done` holds for its status or `ms` have passed. Answers the last status read and whether `done` held for it. */
async function waitUntil<S extends { revision?: number }>(bridge: Bridge, done: (status: S) => boolean, ms: number): Promise<{ status: S; done: boolean }> {
  const deadline = Date.now() + ms;
  // The status now, which answers at once.
  let status = await bridge.get<S>("/wait", { since: -1, timeout: 1 });
  for (;;) {
    if (done(status)) return { status, done: true };
    const left = Math.ceil((deadline - Date.now()) / 1000);
    if (left <= 0) return { status, done: false };
    const since = status.revision ?? -1;
    status = await bridge.get<S>("/wait", { since, timeout: left });
    // The bridge answers with an unchanged revision when its own timeout ran out.
    if ((status.revision ?? since) <= since) return { status, done: false };
  }
}

/**
 * After a move at a draft table: waits up to `holdMs` for the seat's next turn or, when the draft is over, for the
 * pool. Answers whether the pool has arrived, with the revision to wait from.
 */
export async function afterMove(bridge: Bridge, holdMs = PICK_HOLD_MS): Promise<{ pool: boolean; revision?: number; lobby?: unknown }> {
  const pool = (status: TableStatus) => status.draft?.poolReceived === true && status.table?.over === true;
  const { status, done } = await waitUntil<TableStatus>(bridge, (now) => pool(now) || typeof now.table?.at === "string" || !now.table, holdMs);
  return { pool: done && pool(status), revision: status.revision, lobby: status.lobby };
}

/**
 * After a pick: the draft as it stands once the next pack or the pool has arrived, or after `holdMs` with neither.
 * A pack that was queued for the seat arrives at once, so most picks are answered with the next pack.
 */
export async function afterPick(bridge: Bridge, holdMs = PICK_HOLD_MS): Promise<{ draft: Json; revision?: number; lobby?: unknown }> {
  // The pick cleared `pickPending`, so a pending pick is the next pack.
  const arrived = (status: { revision?: number; draft?: Json; lobby?: unknown }) => status.draft?.pickPending === true || status.draft?.poolReceived === true;
  const { status } = await waitUntil(bridge, arrived, holdMs);
  return { draft: status.draft ?? {}, revision: status.revision, lobby: status.lobby };
}
