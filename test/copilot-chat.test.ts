import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CopilotChat, copilotGuide, describe as describeView, questionView, type Ask } from "../src/copilot-chat.js";

type Json = Record<string, unknown>;

/** An adviser that records what it was sent and answers in turn. */
function adviser(answers: string[]) {
  const sent: { system: string; messages: { role: string; content: unknown }[] }[] = [];
  const ask: Ask = async (system, messages) => {
    sent.push({ system, messages: messages as { role: string; content: unknown }[] });
    return answers[sent.length - 1] ?? "ok";
  };
  return { ask, sent };
}

const draft: Json = { seat: "Ola", stage: "draft", pack: [{ name: "Brimstone Volley" }, { name: "Fiend Hunter" }], picks: { "Doomed Traveler": 1 } };

describe("CopilotChat", () => {
  it("drops earlier answers across hosts and seats, even when a token is reused", async () => {
    const session = { url: "http://127.0.0.1:41234/copilot", token: "session-token", seat: "Ola" };
    const { ask, sent } = adviser(["private answer", "another answer"]);
    const read = questionView(() => session, async () => Response.json({ ...draft, seat: session.seat }));
    const chat = new CopilotChat(read, ask);
    await chat.answer("first player question");
    session.seat = "Johnny";
    await chat.answer("second player question");
    session.token = "second-session-token";
    await chat.answer("new game");
    expect(sent.map((item) => item.messages.length)).toEqual([1, 1, 1]);
    expect(JSON.stringify(sent)).not.toContain("session-token");
    expect(JSON.stringify(sent[1])).not.toContain("private answer");
  });

  it("withholds a reply that arrives after a switch and never asks on a mismatched view", async () => {
    const session = { url: "http://127.0.0.1:41234/copilot", token: "one", seat: "Ola" };
    const read = questionView(() => session, async () => Response.json(draft));
    let calls = 0;
    const chat = new CopilotChat(read, async () => {
      calls++;
      session.seat = "Johnny";
      return "private answer";
    });
    expect(await chat.answer("/pick")).toContain("session changed");
    expect(await chat.answer("/pick")).toContain("nothing was asked");
    expect(calls).toBe(1);
  });

  it("distinguishes burns from takes and uses no model for a wait or unavailable Sealed pool", async () => {
    const { ask, sent } = adviser(["Burn the second card.", "Take the first."]);
    let view: Json = { ...draft, format: "Glimpse", action: "burn", packNumber: 2, pickNumber: 3 };
    const chat = new CopilotChat(async () => view, ask);
    expect(await chat.answer("/view")).toContain("Glimpse, pack 2, pick 3. Burn a card.");
    await chat.answer("/pick");
    expect(sent[0].messages[0].content).toContain("Which card should I burn");
    view = { ...draft, format: "1-2-1", action: "take" };
    expect(await chat.answer("/view")).toContain("Take a card");
    await chat.answer("/pick");
    view = { ...draft, format: "Pancake", action: "wait", pack: [] };
    expect(await chat.answer("/pick")).toContain("Wait for the next pack");
    view = { ...draft, pack: [] };
    expect(await chat.answer("/pick")).toContain("Wait for the next pack");
    view = { stage: "deck", ready: false };
    expect(await chat.answer("/build")).toContain("cannot see a pool");
    expect(sent).toHaveLength(2);
  });

  it("forgets history even if the same seat returns immediately after a late reply", async () => {
    const session = { url: "http://127.0.0.1:41234/copilot", token: "one", seat: "Ola" };
    const read = questionView(() => session, async () => Response.json(draft));
    const sizes: number[] = [];
    const chat = new CopilotChat(read, async (_, messages) => {
      sizes.push(messages.length);
      if (sizes.length === 2) session.seat = "Other";
      return "reply";
    });
    await chat.answer("first");
    expect(await chat.answer("second")).toContain("session changed");
    session.seat = "Ola";
    await chat.answer("third");
    expect(sizes).toEqual([1, 3, 1]);
  });

  it("answers /view from the view alone", async () => {
    const { ask, sent } = adviser([]);
    const chat = new CopilotChat(async () => draft, ask);
    expect(await chat.answer("/view")).toBe("Draft: 2 cards in the pack, 1 picked.");
    expect(sent).toHaveLength(0);
  });

  it("asks nothing when the player is in no draft or game", async () => {
    const { ask, sent } = adviser([]);
    const chat = new CopilotChat(async () => ({ seat: "Ola", watching: false, message: "Ola is in no draft or game now." }), ask);
    expect(await chat.answer("what now?")).toContain("Nothing was asked");
    expect(sent).toHaveLength(0);
  });

  it("sends the fresh view, the draft rules and the last answers", async () => {
    const { ask, sent } = adviser(["Take Brimstone Volley.", "Fiend Hunter."]);
    let reads = 0;
    const chat = new CopilotChat(async () => ({ ...draft, revision: ++reads }), ask, "Each player takes one card, then two.");
    expect(await chat.answer("/pick")).toBe("Take Brimstone Volley.");
    expect(await chat.answer("and the next?")).toBe("Fiend Hunter.");
    const last = sent[1];
    expect(last.system).toContain(copilotGuide().slice(0, 40));
    expect(last.system).toContain("Each player takes one card, then two.");
    expect(last.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(last.messages[1].content).toBe("Take Brimstone Volley.");
    expect(String(last.messages[2].content)).toContain('"revision":2');
    expect(String(last.messages[2].content)).toMatch(/and the next\?$/);
  });

  it("sends each question the rules text and the log of the game, since no earlier view goes with it", async () => {
    // A `GET /copilot` body recorded by forge-agent-bridge's CopilotHostTest.
    const recorded = readFileSync(new URL("./fixtures/copilot-GET_copilot.json", import.meta.url), "utf8");
    const view = questionView(() => ({ url: "http://127.0.0.1:41234/copilot", token: "t", seat: "Johnny" }), async () => new Response(recorded));
    const { ask, sent } = adviser(["Target the Goblin.", "It deals 2 damage."]);
    const chat = new CopilotChat(view, ask);
    expect(await chat.answer("/view")).toMatch(/^Game, view revision/);
    await chat.answer("/pick");
    await chat.answer("what does that card do?");
    const views = sent.map((s) => JSON.parse(String(s.messages.at(-1)!.content).split("\n\n")[0]) as Json);
    expect(Object.keys(views[0].cardText as Json).length).toBeGreaterThan(0);
    expect(views[1].cardText).toEqual(views[0].cardText);
    expect(views[1].since).toEqual(views[0].since);
  });

  it("keeps /build for the deck and /pick out of it", async () => {
    const { ask, sent } = adviser(["17 lands."]);
    const chat = new CopilotChat(async () => draft, ask);
    expect(await chat.answer("/build")).toContain("Nothing was asked");
    const deck = new CopilotChat(async () => ({ seat: "Ola", stage: "deck", pool: [{ name: "Fiend Hunter" }] }), ask);
    expect(await deck.answer("/pick")).toContain("Nothing was asked");
    expect(await deck.answer("/build")).toBe("17 lands.");
    expect(String(sent[0].messages[0].content)).toContain("Build a deck of 40 cards");
  });

  it("reports a failed call and keeps it out of the history", async () => {
    let calls = 0;
    const ask: Ask = async () => {
      if (calls++ === 0) throw new Error("overloaded");
      return "fine";
    };
    const chat = new CopilotChat(async () => draft, ask);
    expect(await chat.answer("hi")).toContain("No answer");
    expect(await chat.answer("hi again")).toBe("fine");
  });

  it("says whose move it is at a draft table, which the host nests under table", () => {
    expect(describeView({ seat: "Ola", watching: false, stage: "table", table: { yourTurn: true, moves: [] } })).toBe("Draft at a table, on a web page. It is their move.");
    expect(describeView({ seat: "Ola", watching: false, stage: "table", table: { yourTurn: false } })).toBe("Draft at a table, on a web page.");
  });

  it("describes a readied deck", () => {
    expect(describeView({ stage: "deck", pool: [1, 2, 3], main: { Forest: 17, "Fiend Hunter": 23 }, sideboard: [1, 2] })).toBe("Deck readied: 40 main, 2 sideboard.");
  });
});
