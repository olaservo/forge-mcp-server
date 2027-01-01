import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { createCopilotServer, readSession } from "../src/copilot-client.js";

type Json = Record<string, unknown>;

/** A `GET /copilot` body recorded by forge-agent-bridge's CopilotHostTest, in a game. */
const inGame = JSON.parse(readFileSync(new URL("./fixtures/copilot-GET_copilot.json", import.meta.url), "utf8")) as Json;
const access = { seat: "Johnny", url: "http://127.0.0.1:41234/copilot", token: "a".repeat(64) };

/** A copilot port that answers the bodies in turn, and 401 without the token. */
function port(bodies: Json[]) {
  let calls = 0;
  const fetchImpl: typeof fetch = async (_input, init) => {
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${access.token}`) return new Response("{}", { status: 401 });
    return new Response(JSON.stringify(bodies[Math.min(calls++, bodies.length - 1)]), { status: 200 });
  };
  return fetchImpl;
}

async function client(bodies: Json[], session = () => access) {
  const server = createCopilotServer({ session, fetch: port(bodies) });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const c = new Client({ name: "test", version: "0.0.0" }, { versionNegotiation: { mode: "auto" } });
  await c.connect(clientSide);
  const view = async () => (await c.callTool({ name: "forge_copilot_view", arguments: {} })).structuredContent as Json;
  return { c, view };
}

describe("the copilot-only server", () => {
  it("has one read-only tool with no arguments, and nothing that acts", async () => {
    const { c } = await client([{ seat: "Johnny", watching: false }]);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name)).toEqual(["forge_copilot_view"]);
    expect(tools[0].annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    const withSeat = await c.callTool({ name: "forge_copilot_view", arguments: { seat: "Other" } }).then((r) => r.isError, () => true);
    expect(withSeat).toBe(true);
    const acting = await c.callTool({ name: "forge_game_act", arguments: {} }).then((r) => r.isError, () => true);
    expect(acting).toBe(true);
  });

  it("refuses an absent or different seat before returning cards or committing its memory", async () => {
    const recorded = { ...inGame, log: ["Land: Johnny played Mountain (5)"], logStart: 0, logCount: 1 };
    const { c, view } = await client([
      { ...recorded, seat: "Another player" },
      { stage: "draft", pack: [{ name: "Private" }] },
      { stage: "table", seat: "Other", table: { moves: ["Private"] } },
      { stage: "deck", seat: "Other", pool: { Private: 1 } },
      recorded,
    ]);
    for (let i = 0; i < 4; i++) {
      const reply = await c.callTool({ name: "forge_copilot_view", arguments: {} });
      expect(reply.isError).toBe(true);
      expect(JSON.stringify(reply)).toContain("did not confirm the watched seat");
      expect(JSON.stringify(reply)).not.toMatch(/Private|Another player|cardText/);
    }
    const good = await view();
    expect(good.cardText).toBeDefined();
    expect(good.since).toMatchObject({ log: recorded.log });
  });

  it("resets rules and log memory on a seat or port change with the same token", async () => {
    const session = { ...access };
    const recorded = { ...inGame, log: ["Land: Johnny played Mountain (5)"], logStart: 0, logCount: 1 };
    const next = { ...recorded, seat: "Ola" };
    const { view } = await client([recorded, recorded, next, next], () => session);
    const first = await view();
    expect((await view()).cardText).toBeUndefined();
    session.seat = "Ola";
    expect((await view()).cardText).toEqual(first.cardText);
    session.url = "http://127.0.0.1:41235/copilot";
    expect((await view()).since).toEqual(first.since);
  });

  it("discards a read when the session file changes in flight", async () => {
    let reads = 0;
    const { c } = await client([inGame], () => reads++ ? { ...access, token: "replacement" } : access);
    const result = await c.callTool({ name: "forge_copilot_view", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("session changed");
    expect(JSON.stringify(result)).not.toContain("cardText");
  });

  it("checks again after shaping the match and drops the undelivered cache", async () => {
    let reads = 0;
    const { c, view } = await client([inGame], () => ++reads === 4 ? { ...access, seat: "Other" } : access);
    const result = await c.callTool({ name: "forge_copilot_view", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("cardText");
    expect((await view()).cardText).toBeDefined();
  });

  it("follows the seat from its draft to its deck to its game", async () => {
    const draft = { seat: "Johnny", watching: false, stage: "draft", pack: [{ name: "Shock" }], packSize: 1, picks: { Opt: 1 }, picksCount: 1 };
    const deck = { seat: "Johnny", watching: false, stage: "deck", pool: { Opt: 1, Shock: 1 }, poolCount: 2, ready: false, cards: {} };
    const { view } = await client([draft, deck, inGame]);
    expect(await view()).toMatchObject({ stage: "draft", pack: [{ name: "Shock" }], picks: { Opt: 1 } });
    expect(await view()).toMatchObject({ stage: "deck", poolCount: 2, ready: false });
    const game = await view();
    expect(game).toMatchObject({ seat: "Johnny", watching: true, stage: "match" });
    expect(game.hand).toBeDefined();
  });

  it("says when the seat is in no draft or game", async () => {
    const { view } = await client([{ seat: "Johnny", watching: false }]);
    expect(await view()).toMatchObject({ watching: false, message: expect.stringContaining("no draft or game") });
  });
});

describe("the session file", () => {
  it("names the host's loopback copilot port, its token and the seat", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-copilot-"));
    try {
      const path = join(dir, "copilot.json");
      expect(() => readSession(path)).toThrow(/No Forge host with a copilot/);
      writeFileSync(path, JSON.stringify(access));
      expect(readSession(path)).toEqual(access);
      writeFileSync(path, JSON.stringify({ ...access, url: "http://192.0.2.10:41234/copilot" }));
      expect(() => readSession(path)).toThrow();
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
