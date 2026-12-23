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
