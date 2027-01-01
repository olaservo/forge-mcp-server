import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Bridge } from "../src/bridge.js";
import { EventLog } from "../src/event-log.js";
import { MoveTracker, type SeatStatus } from "../src/seat-events.js";
import { seatStatus, withoutIdleDraft } from "../src/tools/lobby.js";
import { connect, fakeBridge } from "./helpers.js";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as Record<string, unknown>;

const summary = {
  inGame: true,
  finished: false,
  prompt: "Priority: Me\nTurn: 3 (Me)\nPhase: Main phase, precombat\nStack: Empty",
  promptCount: 12,
  waiting: false,
  priorityPrompt: true,
  buttons: { ok: "OK", okEnabled: true, cancel: "End Turn", cancelEnabled: true },
  incorrectActions: 0,
  messages: [],
  messageCount: 0,
  logCount: 0,
  turn: 3,
  phase: "MAIN1",
  activePlayer: "Me",
  gameOver: false,
  hasPriority: true,
  stops: "default",
};
const game = { ...summary, players: [{ id: 0, name: "Me", life: 20, isMe: true, mana: {}, battlefield: [], graveyard: [], hand: [] }], stack: [] };

describe("prompt guards", () => {
  it("distinguishes a real Waiting prompt from the gap after a wait", async () => {
    const current = { ...game, priorityPrompt: false, prompt: "Waiting for the stack", waiting: false };
    const { bridge, calls } = fakeBridge({ "GET /game": current, "POST /game/act": summary });
    const client = await connect(bridge);
    const ok = async () => client.callTool({ name: "forge_game_act", arguments: { action: "ok", at: 12 } });
    expect((await ok()).isError).toBeFalsy();
    current.prompt = " ";
    expect((await ok()).structuredContent).toMatchObject({ stale: true });
    current.waiting = true;
    current.prompt = "Opponent acting";
    await ok();
    current.waiting = false;
    expect((await ok()).structuredContent).toMatchObject({ stale: true });
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
    await client.close();
  });

  it.each(["ok", "endTurn"])("skips %s while waiting, even with the old prompt count", async (action) => {
    const { bridge, calls } = fakeBridge({ "GET /game": { ...game, waiting: true } });
    const client = await connect(bridge);
    const res = await client.callTool({ name: "forge_game_act", arguments: { at: 12, action } });
    expect(res.structuredContent).toMatchObject({ stale: true, waiting: true });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    await client.close();
  });

  it("passes a live ask with the bridge's prompt guard intact", async () => {
    const { bridge, calls } = fakeBridge({ "GET /game": game, "POST /game/act": { ...summary, stale: true } });
    const client = await connect(bridge);
    const res = await client.callTool({ name: "forge_game_act", arguments: { at: 12, action: "ok" } });
    expect(calls.find((c) => c.path === "/game/act")?.body).toEqual({ action: "ok", at: 12 });
    expect(res.structuredContent).toMatchObject({ stale: true });
    await client.close();
  });

  it("checks the decision id as well as the prompt before posting", async () => {
    const pendingDecision = { id: 4, prompt: "Choose", kind: "choices", min: 1, max: 1, options: ["A", "B"] };
    const { bridge, calls } = fakeBridge({ "GET /game": { ...game, pendingDecision }, "POST /game/decide": summary });
    const client = await connect(bridge);
    for (const [at, id] of [[12, 3], [11, 4]]) {
      const res = await client.callTool({ name: "forge_game_decide", arguments: { id, choices: [0], at } });
      expect(res.structuredContent, JSON.stringify(res.content)).toMatchObject({ stale: true, pendingDecision });
    }
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    const answer = await client.callTool({ name: "forge_game_decide", arguments: { id: 4, choices: [1], at: 12 } });
    expect(answer.isError).toBeFalsy();
    expect(calls.find((c) => c.path === "/game/decide")?.body).toEqual({ id: 4, choices: [1] });
    await client.close();
  });
});

describe("forge_game_act", () => {
  it("sends its arguments to the bridge and returns the view of the game after it", async () => {
    const { bridge, calls } = fakeBridge({ "POST /game/act": summary, "GET /game": game });
    const client = await connect(bridge);
    const res = await client.callTool({ name: "forge_game_act", arguments: { action: "selectCard", id: 4, pay: "auto", pass: true, at: 11 } });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    expect(calls.find((c) => c.path === "/game/act")?.body).toEqual({ action: "selectCard", id: 4, pay: "auto", pass: true, at: 11 });
    expect(res.structuredContent).toMatchObject({ promptCount: 12, buttons: { ok: "OK", cancel: "End Turn" }, life: { Me: 20 } });
    expect(res.structuredContent).not.toHaveProperty("autoPass");

    await client.callTool({ name: "forge_game_act", arguments: { action: "ok", once: true } });
    expect(calls.filter((c) => c.path === "/game/act").at(-1)?.body).toEqual({ action: "ok", once: true });
    await client.callTool({ name: "forge_game_act", arguments: { action: "ok", endTurn: true } });
    expect(calls.filter((c) => c.path === "/game/act").at(-1)?.body).toEqual({ action: "ok", endTurn: true });
    await client.close();
  });

  it("says so when the bridge is too old for an argument", async () => {
    const { stops: _none, ...old } = summary;
    const client = await connect(fakeBridge({ "POST /game/act": old, "GET /game": game }).bridge);
    const plain = await client.callTool({ name: "forge_game_act", arguments: { action: "ok" } });
    expect(plain.isError).toBeFalsy();
    const res = await client.callTool({ name: "forge_game_act", arguments: { action: "ok", once: true } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("forge-agent-bridge 0.1.10");
    await client.close();
  });

  it("does not blame the bridge when the game ended during the action", async () => {
    const gone = { inGame: false, finished: false, prompt: "", promptCount: 70, waiting: false };
    const client = await connect(fakeBridge({ "POST /game/act": gone, "GET /game": gone, "GET /game/log": { log: [] } }).bridge);
    const res = await client.callTool({ name: "forge_game_act", arguments: { action: "selectCard", id: 41, at: 69 } });
    expect(JSON.stringify(res.content)).not.toContain("0.1.10");
    await client.close();
  });

  it("marks an action the bridge did not send", async () => {
    const client = await connect(fakeBridge({ "POST /game/act": { ...summary, stale: true }, "GET /game": game }).bridge);
    const res = await client.callTool({ name: "forge_game_act", arguments: { action: "ok", at: 3 } });
    expect(res.structuredContent).toMatchObject({ stale: true, promptCount: 12 });
    await client.close();
  });

  it("returns the attacker's visible rules on an ignored block and only skips identical replays", async () => {
    const game = fixture("combatSignals-GET_game_plannedBlock.json");
    const battlefield = (game.players as { battlefield: { id: number; text: string; faceDown: boolean }[] }[])
      .flatMap((p) => p.battlefield);
    const attacker = battlefield.find((card) => card.id === 67)!;
    attacker.text = "This creature can't be blocked.";
    const { bridge, calls } = fakeBridge({
      "POST /game/act": { ...summary, promptCount: 41, unchanged: true }, "GET /game": game, "GET /game/log": { log: [] },
    });
    const client = await connect(bridge);
    const select = async (id: number, at?: number) =>
      (await client.callTool({ name: "forge_game_act", arguments: { action: "selectCard", id, at } })).structuredContent;
    const posts = () => calls.filter((c) => c.method === "POST").length;
    expect(await select(4, 41)).toMatchObject({
      unchanged: true, blockAttempt: { cardId: 4, sent: true, attackerId: 67, attackerText: attacker.text },
    });
    expect(await select(4, 41)).toMatchObject({ unchanged: true, blockAttempt: { sent: false } });
    expect(posts()).toBe(1);
    attacker.faceDown = true;
    game.prompt = "Select creatures to block Morph.";
    const changed = await select(4, 41);
    expect(changed).toMatchObject({ blockAttempt: { sent: true } });
    expect(changed).not.toHaveProperty("blockAttempt.attackerText");
    expect(posts()).toBe(2);
    await select(6, 41);
    expect(await select(6)).toMatchObject({ blockAttempt: { sent: true, attackerId: 67 } });
    expect(posts()).toBe(4);
    game.gamesOpened = 2;
    await select(6, 41);
    game.gamesOpened = 3;
    await select(6, 41);
    expect(posts()).toBe(6);
    await client.close();
  });

  it("reports a no-op that advanced the prompt without caching the old click", async () => {
    const game = { ...fixture("combatSignals-GET_game_plannedBlock.json"), promptCount: 42 };
    const { bridge, calls } = fakeBridge({
      "POST /game/act": { ...summary, promptCount: 42, unchanged: true }, "GET /game": game, "GET /game/log": { log: [] },
    });
    const client = await connect(bridge);
    for (const at of [41, 42]) {
      const result = await client.callTool({ name: "forge_game_act", arguments: { action: "selectCard", id: 4, at } });
      expect(result.structuredContent).toMatchObject({ blockAttempt: { sent: true, attackerId: 67 } });
    }
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
    await client.close();
  });

  it("does not suppress clicks after blockers are final or during a priority prompt", async () => {
    const game = fixture("combatSignals-GET_game_blocked.json");
    const { bridge, calls } = fakeBridge({
      "POST /game/act": { ...summary, promptCount: 42, unchanged: true }, "GET /game": game, "GET /game/log": { log: [] },
    });
    const client = await connect(bridge);
    for (let i = 0; i < 2; i++) {
      const result = await client.callTool({ name: "forge_game_act", arguments: { action: "selectCard", id: 4, at: 42 } });
      expect(result.structuredContent).toMatchObject({ unchanged: true });
      expect(result.structuredContent).not.toHaveProperty("blockAttempt");
    }
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
    await client.close();
  });

  it("marks a click that changed nothing, from a recorded answer", async () => {
    const answer = fixture("combatSignals-POST_game_act_unchanged.json");
    expect(answer.unchanged).toBe(true);
    const client = await connect(fakeBridge({ "POST /game/act": answer, "GET /game": game }).bridge);
    const res = await client.callTool({ name: "forge_game_act", arguments: { action: "selectCard", id: 4, at: 12 } });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ unchanged: true, promptCount: 12 });
    expect(res.structuredContent).not.toHaveProperty("refused");

    const { unchanged: _none, ...changed } = answer;
    const other = await connect(fakeBridge({ "POST /game/act": changed, "GET /game": game }).bridge);
    const next = await other.callTool({ name: "forge_game_act", arguments: { action: "selectCard", id: 4 } });
    expect(next.structuredContent).not.toHaveProperty("unchanged");
    await client.close();
    await other.close();
  });

  it("offers a spell on the stack as a target and sends selectStack for it", async () => {
    const entry = { id: 43, source: "Llanowar Elves", by: "Them", text: "Llanowar Elves - Creature 1 / 1" };
    const targeting = {
      ...game,
      prompt: "Select target card",
      priorityPrompt: false,
      buttons: { ok: "OK", okEnabled: false, cancel: "Cancel", cancelEnabled: true },
      activePlayer: "Them",
      stack: [{ ...entry, targets: [] }],
      selection: { min: 0, max: 0, cards: [], players: [], stack: [entry], chosen: [] },
    };
    const { bridge, calls } = fakeBridge({ "POST /game/act": summary, "GET /game": targeting });
    const client = await connect(bridge);
    const cast = await client.callTool({ name: "forge_game_act", arguments: { action: "selectCard", id: 6 } });
    expect(cast.structuredContent).toMatchObject({ prompt: "Select target card", selection: { stack: [entry] } });
    const res = await client.callTool({ name: "forge_game_act", arguments: { action: "selectStack", id: 43, pay: "auto", pass: true } });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    expect(calls.filter((c) => c.path === "/game/act").at(-1)?.body).toEqual({ action: "selectStack", id: 43, pay: "auto", pass: true });
    await client.close();
  });

  it("says so when the bridge is too old to target the stack", async () => {
    const refuses: typeof fetch = async () => new Response(JSON.stringify({ error: "unknown action selectStack" }), { status: 400 });
    const client = await connect(new Bridge({ baseUrl: "http://bridge.test", fetch: refuses }));
    const res = await client.callTool({ name: "forge_game_act", arguments: { action: "selectStack", id: 43 } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("selectStack needs forge-agent-bridge 0.1.10");
    await client.close();
  });

  it("passes on the bridge's refusal of an action sent while nothing is asked", async () => {
    const refusal = "nothing is asked of the seat: ok was not sent. Wait for the next prompt.";
    const refuses: typeof fetch = async () => new Response(JSON.stringify({ error: refusal }), { status: 400 });
    const client = await connect(new Bridge({ baseUrl: "http://bridge.test", fetch: refuses }));
    const res = await client.callTool({ name: "forge_game_act", arguments: { action: "ok" } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain(refusal);
    await client.close();
  });

  it("answers quit with the lobby the seat is back in", async () => {
    const lobby = { mySlot: 0, slots: [{ index: 0, name: "Me", ready: false }] };
    const over = { ...summary, inGame: false, finished: true, gameOver: true };
    const client = await connect(fakeBridge({ "POST /game/act": over, "GET /status": { revision: 9, lobby, game: over } }).bridge);
    const res = await client.callTool({ name: "forge_game_act", arguments: { action: "quit" } });
    expect(res.structuredContent).toEqual({ left: true, lobby });
    await client.close();
  });
});

describe("a status", () => {
  it("has no draft block unless the seat has a draft or a pool", () => {
    const idle = { seatIndex: -1, packNumber: 0, pickPending: false, poolReceived: false, picks: [] };
    expect(withoutIdleDraft({ revision: 1, draft: idle })).toEqual({ revision: 1 });
    for (const draft of [{ ...idle, pickPending: true }, { ...idle, poolReceived: true }, { ...idle, packNumber: 2 }, { ...idle, picks: ["Shock"] }]) {
      expect(withoutIdleDraft({ revision: 1, draft })).toEqual({ revision: 1, draft });
    }
  });

  it("names the bridge's version and Forge build in forge_status only", async () => {
    const build = { bridge: "0.1.12-rc.4", forge: "2.0.17-SNAPSHOT-12.18" };
    const { bridge } = fakeBridge({ "GET /status": { revision: 1, build } });
    const status = await seatStatus(bridge);
    expect(status.bridge).toEqual({ url: "http://bridge.test", startup: "already-running", version: "0.1.12-rc.4", forge: "2.0.17-SNAPSHOT-12.18" });
    expect(status).not.toHaveProperty("build");
    expect(withoutIdleDraft({ revision: 1, build })).toEqual({ revision: 1 });
    const old = await seatStatus(fakeBridge({ "GET /status": { revision: 1 } }).bridge);
    expect((old.bridge as { outdated?: string }).outdated).toContain("needs forge-agent-bridge");
  });
});

describe("the JSON resources", () => {
  it("are sent on one line, as the tools send theirs", async () => {
    const pool = fixture("draft-GET_draft_pool.json");
    const client = await connect(fakeBridge({ "GET /status": { revision: 1 }, "GET /draft/pool": pool }).bridge);
    for (const uri of ["forge://status", "forge://draft/pool"]) {
      const { contents } = await client.readResource({ uri });
      const { text } = contents[0] as { text: string };
      expect(text, uri).toBe(JSON.stringify(JSON.parse(text)));
    }
    const read = await client.readResource({ uri: "forge://draft/pool" });
    expect(JSON.parse((read.contents[0] as { text: string }).text)).toEqual(pool);
    await client.close();
  });
});

describe("forge.your_move with the view", () => {
  const status = { revision: 40, game: summary } as unknown as SeatStatus;

  it("carries what the seat needs beside the summary", async () => {
    const log = new EventLog();
    const moves = new MoveTracker(log);
    const event = await moves.observeWith(status, async () => ({ promptCount: 12, life: { Me: 20 } }));
    expect(event?.data).toMatchObject({ kind: "priority", revision: 40, turn: 3, phase: "MAIN1", promptCount: 12, life: { Me: 20 } });
    expect(moves.current()).toBe(event);
    expect(await moves.observeWith(status, async () => ({}))).toBeUndefined();
  });

  it("is still emitted when the view cannot be read", async () => {
    const moves = new MoveTracker(new EventLog());
    const event = await moves.observeWith(status, async () => {
      throw new Error("bridge down");
    });
    expect(event?.data).toEqual({ kind: "priority", prompt: summary.prompt, revision: 40, turn: 3, phase: "MAIN1" });
  });
});

describe("forge_game_stops", () => {
  const stops = { stops: "default", own: ["MAIN1", "COMBAT_DECLARE_BLOCKERS", "MAIN2"], opponent: ["COMBAT_BEGIN", "COMBAT_DECLARE_ATTACKERS", "COMBAT_DECLARE_BLOCKERS", "END_OF_TURN"] };
  const custom = { stops: "custom", own: stops.own, opponent: ["END_OF_TURN"] };

  it("returns the stops and changes nothing without arguments", async () => {
    const { bridge, calls } = fakeBridge({ "GET /game/stops": stops, "POST /game/stops": custom, "GET /game": game });
    const client = await connect(bridge);
    const res = await client.callTool({ name: "forge_game_stops", arguments: {} });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    expect(res.structuredContent).toEqual(stops);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /game/stops"]);
    await client.close();
  });

  it("sends the lists it was given and returns what the seat is asked afterwards", async () => {
    const { bridge, calls } = fakeBridge({ "GET /game/stops": stops, "POST /game/stops": custom, "GET /game": game, "GET /game/log": { log: [] } });
    const client = await connect(bridge);
    const res = await client.callTool({ name: "forge_game_stops", arguments: { opponent: ["END_OF_TURN"] } });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    expect(calls.find((c) => c.path === "/game/stops")?.body).toEqual({ opponent: ["END_OF_TURN"] });
    expect(res.structuredContent).toMatchObject({ stops: "custom", opponent: ["END_OF_TURN"], game: { promptCount: 12, phase: "MAIN1" } });
    await client.close();
  });

  it("returns the stops alone outside a game, and refuses a name that is no step", async () => {
    const { bridge } = fakeBridge({ "POST /game/stops": custom, "GET /game": { inGame: false, prompt: "" } });
    const client = await connect(bridge);
    const res = await client.callTool({ name: "forge_game_stops", arguments: { opponent: ["END_OF_TURN"] } });
    expect(res.structuredContent).toEqual(custom);
    const bad = await client.callTool({ name: "forge_game_stops", arguments: { own: ["UNTAP"] } });
    expect(bad.isError).toBe(true);
    await client.close();
  });

  it("says so when the bridge is too old", async () => {
    const client = await connect(fakeBridge({}).bridge);
    const res = await client.callTool({ name: "forge_game_stops", arguments: {} });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("forge-agent-bridge 0.1.10");
    await client.close();
  });
});
