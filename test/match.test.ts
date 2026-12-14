import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Bridge } from "../src/bridge.js";
import { EventLog } from "../src/event-log.js";
import { eventView } from "../src/seat.js";
import { MoveTracker, type SeatStatus } from "../src/seat-events.js";
import { SeatMemory } from "../src/view.js";
import { connect, fakeBridge } from "./helpers.js";

/** Recorded by forge-agent-bridge's AgentBestOfThreeTest from the first seat of a best-of-three it lost 1-2. */
const fixture = <T = Record<string, unknown>>(name: string) => JSON.parse(readFileSync(new URL(`./fixtures/bo3-${name}.json`, import.meta.url), "utf8")) as T;
const afterGameOne = fixture<SeatStatus>("GET_status_gameOver");
const afterGameThree = fixture<SeatStatus>("GET_status_matchOver");

describe("a match of more than one game", () => {
  it("says in game_over whether the match is over, and the score", () => {
    const moves = new MoveTracker(new EventLog());
    expect(moves.observe(afterGameOne)?.data).toMatchObject({ kind: "game_over", matchOver: false, score: { FirstBot: 0, SecondBot: 1 } });
    expect(moves.observe(afterGameOne)).toBeUndefined();
    // Games one and three ended on the same turn with the same winner.
    expect(moves.observe(afterGameThree)?.data).toMatchObject({ kind: "game_over", matchOver: true, score: { FirstBot: 1, SecondBot: 2 } });
  });

  it("leaves both out for a bridge that does not say", () => {
    const moves = new MoveTracker(new EventLog());
    const data = moves.observe({ revision: 9, game: { inGame: false, finished: true, gameOver: true, winner: "Agent", turn: 14 } })?.data;
    expect(data).toMatchObject({ kind: "game_over" });
    expect(data).not.toHaveProperty("matchOver");
    expect(data).not.toHaveProperty("score");
  });

  it("continue answers with the next game once it has started", async () => {
    const { bridge, calls } = fakeBridge({ "POST /game/act": fixture("POST_game_act_continue"), "GET /game": fixture("GET_game_secondGame"), "GET /game/log": { log: [] } });
    const client = await connect(bridge);
    const res = await client.callTool({ name: "forge_game_act", arguments: { action: "continue" } });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    expect(calls.find((c) => c.path === "/game/act")?.body).toEqual({ action: "continue" });
    expect(res.structuredContent).toMatchObject({ prompt: expect.stringContaining("keep your hand") });
    expect(res.structuredContent).not.toHaveProperty("gameOver");
    await client.close();
  });

  it("a finished game's view has where the match stands", async () => {
    const over = fixture("GET_game_matchOver");
    const client = await connect(fakeBridge({ "POST /game/act": over, "GET /game": over, "GET /game/log": { log: [] } }).bridge);
    const res = await client.callTool({ name: "forge_game_act", arguments: { action: "ok" } });
    expect(res.structuredContent).toMatchObject({ gameOver: true, winner: "SecondBot", match: { gamesPerMatch: 3, game: 3, wins: { FirstBot: 1, SecondBot: 2 }, over: true } });
    const state = await client.callTool({ name: "forge_game_state", arguments: {} });
    expect(state.structuredContent).toMatchObject({ match: { over: true } });
    await client.close();
  });

  it("forge_host refuses games on a bridge jar that ignores them", async () => {
    // The fake host answers as MatchHost did before 0.1.11.
    const client = await connect(fakeBridge({}).bridge);
    const res = await client.callTool({ name: "forge_host", arguments: { port: 36750, games: 3 } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("forge-agent-bridge 0.1.11");
    const bad = await client.callTool({ name: "forge_host", arguments: { port: 36750, games: 2 } });
    expect(bad.isError).toBe(true);
    await client.close();
  });

  it("forge_host refuses an AI seat on a bridge jar that ignores it, and a deck id it does not know", async () => {
    const client = await connect(fakeBridge({}).bridge);
    const res = await client.callTool({ name: "forge_host", arguments: { port: 36750, ai: 1 } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("forge_host with ai 1 needs forge-agent-bridge 0.1.11");
    const unknown = await client.callTool({ name: "forge_host", arguments: { port: 36750, ai: 1, aiDecks: ["precons/No Such Deck"] } });
    expect(unknown.isError).toBe(true);
    expect(JSON.stringify(unknown.content)).toContain("No deck 'precons/No Such Deck'");
    await client.close();
  });
});

type Json = Record<string, unknown>;
const firstGame = fixture("GET_game_firstGame");
const gameOver = fixture("GET_game_gameOver");
const secondGame = fixture("GET_game_secondGame");
/** The seat's game log as it stood in game two. Forge 2.0.16's client keeps one log through the match. */
const { log } = fixture<{ log: string[] }>("GET_game_log_secondGame");
const logStart = Number(secondGame.logStart);
const isResult = (line: string) => /^(Game Outcome|Match Result):/.test(line);
const isNoise = (line: string) => /^(Phase|Mana|Player Control):/.test(line);

/** The recorded games end before the first turn. This is one of them with the seat in its main phase on turn 1. */
const mainPhase = (game: Json): Json => ({ ...game, turn: 1, phase: "MAIN1", activePlayer: game.me, priorityPrompt: true, waiting: false, prompt: "Priority: FirstBot" });

/** The recorded deck is Mountain and Goblin Piker, which has no rules text. This gives the Pikers in hand one, to show when text is sent. */
function withText(game: Json): Json {
  const copy = structuredClone(game);
  const me = (copy.players as { isMe: boolean; hand: { name: string; text: string }[] }[]).find((p) => p.isMe);
  for (const card of me?.hand ?? []) if (card.name === "Goblin Piker") card.text = "Sample rules text";
  return copy;
}

/** A seat's memory over a bridge that answers `/game/log` with a recorded log, up to the `logCount` of the game last viewed. */
function seat(lines = log) {
  let count = 0;
  const fetchImpl: typeof fetch = async (input) => {
    const since = Number(new URL(String(input)).searchParams.get("since") ?? 0);
    return new Response(JSON.stringify({ log: lines.slice(since, count) }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const bridge = new Bridge({ baseUrl: "http://bridge.test", fetch: fetchImpl });
  const memory = new SeatMemory();
  return async (game: Json) => {
    count = Number(game.logCount);
    return (await memory.view(bridge, withText(game), { commit: true })) as Json & { since?: { log?: string[]; newInHand?: string[] } };
  };
}

describe("the next game of a match", () => {
  it("is in the recordings: game two opens on the same turn as game one, with game one's lines in its log", () => {
    expect(secondGame).toMatchObject({ turn: firstGame.turn, match: { game: 2 } });
    expect(logStart).toBe(gameOver.logCount);
    expect(log.slice(0, logStart).some((l) => !isResult(l) && !isNoise(l))).toBe(true);
  });

  it("starts fresh: the opening hand, the card text, the board and only its own log lines", async () => {
    const view = seat();
    const opening = await view(firstGame);
    expect(opening.hand).toHaveLength(7);
    expect(opening.cardText).toEqual({ "Goblin Piker": "Sample rules text" });
    expect((await view(mainPhase(firstGame))).board).toBeDefined();
    expect((await view(mainPhase(firstGame))).board).toBeUndefined();
    const over = await view(gameOver);
    expect(over.since?.log?.filter(isResult).length).toBeGreaterThan(0);

    const next = await view(secondGame);
    expect(next.hand).toHaveLength(7);
    expect(next.cardText).toEqual(opening.cardText);
    expect(next.since?.newInHand).toBeUndefined();
    // Game two has no log lines yet, and the seat has read game one's.
    expect(log.slice(logStart, Number(secondGame.logCount))).toEqual([]);
    expect(next.since?.log).toBeUndefined();
    expect((await view(mainPhase(secondGame))).board).toBeDefined();
  });

  it("tells the last game's result once to a seat that did not read its end", async () => {
    const view = seat();
    await view(firstGame);
    const next = await view(secondGame);
    const earlier = log.slice(Number(firstGame.logCount), logStart);
    expect(next.since?.log).toEqual([...earlier.filter(isResult), ...log.slice(logStart, Number(secondGame.logCount)).filter((l) => !isNoise(l))].map((l) => l.trim()));
    expect((await view(mainPhase(secondGame))).since?.log).toBeUndefined();
  });

  it("tells the whole of its log when each game has its own, as from Forge 2.0.17", async () => {
    const lines = Array.from({ length: Number(gameOver.logCount) + 4 }, (_, i) => `Line ${i + 1} of game two`);
    const view = seat(lines);
    await view(firstGame);
    await view(gameOver);
    const next = await view({ ...secondGame, logStart: 0, logCount: lines.length });
    expect(next.since?.log).toEqual(lines);
    expect((await view({ ...mainPhase(secondGame), logStart: 0, logCount: lines.length })).since?.log).toBeUndefined();
  });

  it("does not repeat a refusal from the last game when the new game's own log is shorter", async () => {
    const view = seat(["Line 1 of game two"]);
    await view(firstGame);
    expect((await view({ ...gameOver, incorrectActions: 1 })).refused).toBe(true);
    const next = { ...secondGame, logStart: 0, logCount: 1, incorrectActions: 1 };
    expect((await view(next)).refused).toBeUndefined();
    expect((await view({ ...next, incorrectActions: 2 })).refused).toBe(true);
  });

  it("has its first ask emitted", () => {
    const moves = new MoveTracker(new EventLog());
    const before = fixture<SeatStatus>("GET_status_firstGame");
    const after = fixture<SeatStatus>("GET_status_secondGame");
    moves.observe(before);
    expect(moves.observe(afterGameOne)?.data).toMatchObject({ kind: "game_over" });
    // The same turn and phase as the first game's opening.
    expect(after.game).toMatchObject({ turn: before.game?.turn, phase: before.game?.phase });
    expect(moves.observe(after)?.data).toMatchObject({ kind: "priority", turn: after.game?.turn });
    expect(moves.observe(after)).toBeUndefined();
  });
});

/** Recorded by the bridge's AgentHostedMatchTest from the first seat of two one-game matches in one lobby. */
const rematch = <T = Json>(name: string) => JSON.parse(readFileSync(new URL(`./fixtures/rematch-${name}.json`, import.meta.url), "utf8")) as T;
const firstMatch = rematch("GET_game_firstMatch");
const firstMatchOver = rematch("GET_game_firstMatchOver");
const betweenMatches = rematch("GET_game_betweenMatches");
const secondMatch = rematch("GET_game_secondMatch");

describe("a second match in the same lobby", () => {
  it("is in the recordings: the same game number and turn, a log that goes on, and another count of games opened", () => {
    expect(firstMatch).toMatchObject({ match: { game: 1 }, turn: 0 });
    expect(betweenMatches).toMatchObject({ inGame: false, gameOver: true, logCount: firstMatchOver.logCount });
    expect(secondMatch).toMatchObject({ match: { game: 1 }, turn: 0, logCount: firstMatchOver.logCount, logStart: firstMatchOver.logCount, messageCount: firstMatchOver.messageCount });
    expect(secondMatch.gamesOpened).toBeGreaterThan(Number(firstMatch.gamesOpened));
  });

  it("starts fresh", async () => {
    const view = seat(rematch<{ log: string[] }>("GET_game_log_secondMatch").log);
    const opening = await view(mainPhase(firstMatch));
    expect(opening).toMatchObject({ cardText: { "Goblin Piker": "Sample rules text" } });
    expect(opening.board).toBeDefined();
    expect((await view(firstMatchOver)).since?.log?.filter(isResult).length).toBeGreaterThan(0);
    await view(betweenMatches);

    // The seat waits on the other player at this opening, so the view has no hand of its own.
    const next = await view(secondMatch);
    expect(next.since?.newInHand).toBeUndefined();
    expect(next.since?.log).toBeUndefined();
    const main = await view(mainPhase(secondMatch));
    expect(main.hand).toHaveLength(7);
    expect(main.board).toBeDefined();
    expect(main.cardText).toEqual(opening.cardText);
    expect(main.since?.newInHand).toBeUndefined();
  });
});

/** Recorded by the bridge's AgentSideboardTest from the first seat after game one of a best of three, with one card in its sideboard. */
const sideboardFixture = <T = Json>(name: string) => JSON.parse(readFileSync(new URL(`./fixtures/sideboard-${name}.json`, import.meta.url), "utf8")) as T;
const decks = sideboardFixture("GET_game_sideboard_open");
const sideboarding = sideboardFixture("GET_game_sideboarding");
const HASTE = "Haste (This creature can attack and {T} as soon as it comes under your control.)";
const sideboardingBridge = () => fakeBridge({ "GET /game": sideboarding, "GET /game/sideboard": decks, "POST /game/act": sideboardFixture("POST_game_act_swap"), "GET /game/log": { log: [] } });

describe("sideboarding between games", () => {
  it("is in the recordings: one Raging Goblin in the sideboard after a game that did not end the match", () => {
    expect(sideboarding).toMatchObject({ gameOver: true, match: { over: false, sideboarding: true } });
    expect(decks).toMatchObject({ open: true, minMain: 40, sideboard: [{ count: 1, name: "Raging Goblin", text: HASTE }] });
  });

  it("game_over says sideboarding is open and gives the sideboard, with card text once", async () => {
    const status = sideboardFixture<SeatStatus>("GET_status_sideboarding");
    const { bridge } = sideboardingBridge();
    const memory = new SeatMemory();
    const moves = new MoveTracker(new EventLog());
    const event = await moves.observeWith(status, (data) => eventView(bridge, memory, status, data));
    expect(event?.data).toMatchObject({ kind: "game_over", matchOver: false, sideboarding: true, sideboard: [{ count: 1, name: "Raging Goblin" }], cardText: { "Raging Goblin": HASTE } });
    expect((event?.data.sideboard as Json[])[0]).not.toHaveProperty("text");
    // The seat reads the game's end with a tool: the list again, and the text only once.
    expect(await memory.view(bridge, structuredClone(sideboarding), { commit: true })).toMatchObject({ sideboarding: true, cardText: { "Raging Goblin": HASTE } });
    const again = await memory.view(bridge, structuredClone(sideboarding), { commit: true });
    expect(again).toMatchObject({ sideboarding: true, sideboard: [{ count: 1, name: "Raging Goblin" }] });
    expect(again).not.toHaveProperty("cardText");
  });

  it("game_over of a match's last game has neither", async () => {
    const { bridge } = sideboardingBridge();
    const moves = new MoveTracker(new EventLog());
    const event = await moves.observeWith(afterGameThree, (data) => eventView(bridge, new SeatMemory(), afterGameThree, data));
    expect(event?.data).toMatchObject({ kind: "game_over", matchOver: true });
    expect(event?.data).not.toHaveProperty("sideboarding");
    expect(event?.data).not.toHaveProperty("sideboard");
  });

  it("continue sends the cards to move", async () => {
    const { bridge, calls } = sideboardingBridge();
    const client = await connect(bridge);
    const res = await client.callTool({ name: "forge_game_act", arguments: { action: "continue", in: ["Raging Goblin"], out: ["Hill Giant"] } });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    expect(calls.find((c) => c.path === "/game/act")?.body).toEqual({ action: "continue", in: ["Raging Goblin"], out: ["Hill Giant"] });
    await client.callTool({ name: "forge_game_act", arguments: { action: "continue" } });
    expect(calls.filter((c) => c.path === "/game/act").at(-1)?.body).toEqual({ action: "continue" });
    await client.close();
  });

  it("refuses the cards with another action, and with a bridge that would ignore them", async () => {
    const { bridge, calls } = sideboardingBridge();
    const client = await connect(bridge);
    const other = await client.callTool({ name: "forge_game_act", arguments: { action: "ok", in: ["Raging Goblin"] } });
    expect(other.isError).toBe(true);
    expect(JSON.stringify(other.content)).toContain("go with continue");
    expect(calls.filter((c) => c.path === "/game/act")).toEqual([]);
    await client.close();

    // A bridge before sideboarding says nothing of it in `match`.
    const { sideboarding: _none, ...matchBefore } = gameOver.match as Json;
    const before = { ...gameOver, match: matchBefore };
    const old = fakeBridge({ "GET /game": before, "POST /game/act": before, "GET /game/log": { log: [] } });
    const oldClient = await connect(old.bridge);
    const res = await oldClient.callTool({ name: "forge_game_act", arguments: { action: "continue", out: ["Mountain"] } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("forge-agent-bridge 0.1.11");
    expect(old.calls.filter((c) => c.path === "/game/act")).toEqual([]);
    await oldClient.close();
  });
});

describe("an answer to a game's end while a game is running", () => {
  /** A bridge that refuses the action as forge-agent-bridge 0.1.11 does, with its text. */
  const refusing = (error: string) => {
    const posts: unknown[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      if (init?.method !== "POST") return new Response(JSON.stringify(firstGame), { status: 200, headers: { "content-type": "application/json" } });
      posts.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ error }), { status: 400, headers: { "content-type": "application/json" } });
    };
    return { bridge: new Bridge({ baseUrl: "http://bridge.test", fetch: fetchImpl }), posts };
  };

  it("is an error with the bridge's text", async () => {
    const text = "no game has ended: quit answers the end of a game. Nothing was sent. Concede first, or disconnect.";
    const { bridge, posts } = refusing(text);
    const client = await connect(bridge);
    const res = await client.callTool({ name: "forge_game_act", arguments: { action: "quit" } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain(text);
    expect(res.structuredContent).toBeUndefined();
    expect(posts).toEqual([{ action: "quit" }]);
    await client.close();
  });

  it("is an error for a second continue", async () => {
    const text = "you have already answered the end of this game with continue. The next game starts when every player has answered. Nothing was sent.";
    const client = await connect(refusing(text).bridge);
    const res = await client.callTool({ name: "forge_game_act", arguments: { action: "continue" } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain(text);
    await client.close();
  });
});
