import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { createCopilotServer, publishViews, readSnapshot } from "../src/copilot-server.js";
import { viewsFor } from "../src/copilot-host.js";

describe("request-only copilot", () => {
  it("offers exactly three read-only tools to a client with no event support", async () => {
    const seen: string[] = [];
    const handler = createMcpHandler(() => createCopilotServer(async kind => {
      seen.push(kind);
      return { phase: kind };
    }));
    const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    }));
    try {
      const { tools } = await client.listTools();
      expect(tools.map(t => t.name).sort()).toEqual(["forge_copilot_deck", "forge_copilot_draft", "forge_copilot_view"]);
      for (const t of tools) {
        expect(t.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
        expect((await client.callTool({ name: t.name, arguments: {} })).isError).not.toBe(true);
      }
      for (const name of ["forge_host_stop", "forge_game_act", "forge_copilot_view"]) {
        const refused = await client.callTool({ name, arguments: { seat: "Other" } }).then(r => r.isError, () => true);
        expect(refused).toBe(true);
      }
      expect(seen).toHaveLength(3);
    } finally {
      await client.close();
    }
  });

  it("re-reads editor changes and separates the watched seat from the other player", async () => {
    let current: Record<string, unknown> = { seat: "Player", watching: false };
    let editor: Record<string, unknown> = { phase: "draft", packCount: 4 };
    const read = viewsFor("Player", "1-2-1", async () => current, async () => editor);
    expect(await read("draft")).toMatchObject({ packCount: 4, format: "1-2-1" });
    expect(await read("deck")).not.toHaveProperty("packCount");
    editor = { phase: "deck", mainCount: 39 };
    expect(await read("deck")).toMatchObject({ mainCount: 39 });
    editor = { ...editor, mainCount: 40 };
    expect(await read("deck")).toMatchObject({ mainCount: 40 });
    current = { seat: "Player", watching: true, cardText: { Forest: "land" } };
    expect(await read("draft")).toMatchObject({ phase: "idle" });
    expect(await read("view")).toMatchObject({ phase: "match", cardText: { Forest: "land" } });
    current = { seat: "Other", watching: true };
    await expect(read("view")).rejects.toThrow("watched seat");
  });

  it("checks seat and variant on browser tables", async () => {
    const table = { you: "Player", variant: "grid" };
    const read = viewsFor("Player", "grid", async () => ({ seat: "Player", watching: false, table }));
    expect(await read("draft")).toMatchObject({ phase: "table", you: "Player" });
    expect(await read("view")).toMatchObject({ phase: "idle" });
    table.variant = "winston";
    expect(await read("draft")).toMatchObject({ phase: "idle" });
    table.variant = "grid";
    table.you = "Other";
    expect(await read("draft")).toMatchObject({ phase: "idle" });
  });

  it("refuses unauthenticated reads and writes, and removes access on shutdown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-copilot-"));
    const path = join(dir, "session.json");
    const close = await publishViews(async () => ({ phase: "deck" }), path);
    try {
      const { port, token } = JSON.parse(readFileSync(path, "utf8"));
      const url = "http://127.0.0.1:" + port + "/";
      const headers = { authorization: "Bearer " + token };
      expect((await fetch(url + "deck")).status).toBe(403);
      expect((await fetch(url + "deck", { headers, method: "POST" })).status).toBe(403);
      expect((await fetch(url + "act", { headers })).status).toBe(403);
      expect((await fetch(url + "view", { headers: { ...headers, origin: "http://example.org" } })).status).toBe(403);
      expect(await readSnapshot("deck", path)).toEqual({ phase: "deck" });
    } finally {
      close();
      expect(existsSync(path)).toBe(false);
      rmSync(dir, { recursive: true });
    }
    await expect(readSnapshot("view", path)).rejects.toThrow("No active");
  });
});
