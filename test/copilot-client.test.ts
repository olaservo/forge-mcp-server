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
