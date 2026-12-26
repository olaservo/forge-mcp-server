import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { InMemoryTransport, createMcpHandler } from "@modelcontextprotocol/server";
import type { SkillFiles } from "@modelcontextprotocol/server/ext/skills";
import { nodeSkillFiles } from "@modelcontextprotocol/server/ext/skills/node";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { EventLog } from "../src/event-log.js";
import { createServer } from "../src/server.js";
import { type Skills, loadSkillFolders } from "../src/skills.js";
import { listenHttp } from "../src/transports/http.js";
import { fakeBridge } from "./helpers.js";

const BUNDLED = ["forge-copilot", "forge-deck", "forge-drafter", "forge-feedback", "forge-name", "forge-player"];
const bundled = fileURLToPath(new URL("../skills", import.meta.url));
/** Long enough for a slow file watcher, and only waited out by a test that fails. */
const SLOW = 20_000;

const roots: string[] = [];
const open: Skills[] = [];
/**
 * What a test's in-memory client and server hang from while it waits for the folder's watcher. The catalog holds
 * its servers weakly, and nothing else holds a pair with no socket or pipe, so it could be collected mid-test.
 */
const held: unknown[] = [];
afterEach(() => {
  for (const skills of open.splice(0)) skills.close();
  held.length = 0;
});
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), "forge-skills-"));
  roots.push(root);
  return root;
}

/** Writes the skill `name` as a folder with a `SKILL.md` in `dir`. */
function putSkill(dir: string, name: string, description = `What ${name} is for.`): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nThe body of ${name}.\n`);
}

/** The bundled skills and the ones in `personal`, with the lines the load logs. */
async function load(personal: string, files?: (root: string) => SkillFiles) {
  const lines: string[] = [];
  const skills = await loadSkillFolders({ bundled, personal, log: (line) => lines.push(line), debounceMs: 50, retryMs: 50, files });
  open.push(skills);
  return { skills, lines };
}

/** Resolves the next time the personal folder changes what clients list. */
function listChanged(skills: Skills): Promise<void> {
  return new Promise((resolve) => {
    const off = skills.onListChanged(() => {
      off();
      resolve();
    });
  });
}

/** An in-process MCP client over the Streamable HTTP handler, as `connect` in helpers.ts makes one. */
async function connect(skills: Skills): Promise<Client> {
  const handler = createMcpHandler(() => createServer({ bridge: fakeBridge({}).bridge, skills }));
  const transport = new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), { fetch: (url, init) => handler.fetch(new Request(url, init)) });
  const client = new Client({ name: "test", version: "0.0.0" }, { versionNegotiation: { mode: "auto" } });
  await client.connect(transport);
  return client;
}

async function listed(client: Client) {
  const { skills } = await new SkillsClient(client).list();
  return skills.map((skill) => skill.frontmatter.name).sort();
}

describe("FORGE_SKILLS_DIR", () => {
  // First in the file: a watcher that an earlier test closed is still counted for a moment.
  it("holds no watcher and no timer after close", async () => {
    const watchers = () => process.getActiveResourcesInfo().filter((kind) => /FSEvent|StatWatcher/.test(kind)).length;
    const before = watchers();
    const there = await load(tempDir());
    expect(watchers()).toBeGreaterThan(before);
    there.skills.close();
    // A handle is gone a moment after it is closed.
    await vi.waitFor(() => expect(watchers()).toBe(before));

    // A missing folder is looked for on a timer.
    vi.useFakeTimers();
    try {
      const missing = await load(join(tempDir(), "not-made-yet"));
      expect(vi.getTimerCount()).toBe(1);
      missing.skills.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("serves the skills of a personal folder next to the bundled ones", async () => {
    const dir = tempDir();
    putSkill(dir, "our-cube", "Notes on our cube. Read before drafting it.");
    putSkill(dir, "table-talk");
    writeFileSync(join(dir, "our-cube", "archetypes.md"), "Blue-red spells.\n");
    const { skills, lines } = await load(dir);
    expect(skills.personal()).toEqual(["our-cube", "table-talk"]);
    expect(lines).toEqual([]);

    const client = await connect(skills);
    expect(await listed(client)).toEqual([...BUNDLED, "our-cube", "table-talk"]);
    const reader = new SkillsClient(client);
    const cube = (await reader.list()).skills.find((skill) => skill.frontmatter.name === "our-cube")!;
    expect(cube.uri).toBe("skill://forge/our-cube/SKILL.md");
    expect(cube.frontmatter.description).toBe("Notes on our cube. Read before drafting it.");
    const manifest = await reader.read(cube);
    expect(manifest.verified).toBe(true);
    expect(manifest.body).toContain("The body of our-cube.");
    const file = await client.readResource({ uri: "skill://forge/our-cube/archetypes.md" });
    expect(JSON.stringify(file.contents)).toContain("Blue-red spells.");
    expect(client.getInstructions()).toContain("added skills of their own: our-cube, table-talk.");
    await client.close();
  });

  it("leaves the personal skills out of the instructions when there are none", async () => {
    const { skills } = await load(tempDir());
    const client = await connect(skills);
    expect(await listed(client)).toEqual(BUNDLED);
    expect(client.getInstructions()).not.toContain("skills of their own");
    await client.close();
  });

  it("leaves out a personal skill with a bundled skill's name and says so once", async () => {
    const dir = tempDir();
    putSkill(dir, "forge-player", "Mine, not the bundled one.");
    putSkill(dir, "our-cube");
    // A SKILL.md deeper than a skill's own folder would be a second forge-deck under another address.
    putSkill(join(dir, "our-cube", "more"), "forge-deck", "Mine too.");
    const { skills, lines } = await load(dir);
    expect(skills.personal()).toEqual(["our-cube"]);

    const client = await connect(skills);
    const entries = (await new SkillsClient(client).list()).skills;
    expect(entries.map((skill) => skill.frontmatter.name).sort()).toEqual([...BUNDLED, "our-cube"]);
    expect(entries.map((skill) => skill.frontmatter.description).join("\n")).not.toContain("Mine");
    await client.close();

    const changed = listChanged(skills);
    putSkill(dir, "table-talk");
    await changed;
    expect(skills.personal()).toEqual(["our-cube", "table-talk"]);
    const clash = lines.filter((line) => line.includes("forge-player"));
    expect(clash).toEqual([`skills: ${join(dir, "forge-player")} is left out. forge-player is a bundled skill, and a bundled skill cannot be replaced.`]);
    expect(lines).toEqual(clash);
  }, SLOW);

  it("serves the rest when a SKILL.md is broken, and logs one line for it", async () => {
    const dir = tempDir();
    putSkill(dir, "our-cube");
    mkdirSync(join(dir, "no-front-matter"));
    writeFileSync(join(dir, "no-front-matter", "SKILL.md"), "# Just a heading\n");
    putSkill(dir, "wrong-name");
    writeFileSync(join(dir, "wrong-name", "SKILL.md"), "---\nname: another-name\ndescription: The name is not the folder's.\n---\n");
    const { skills, lines } = await load(dir);
    expect(skills.personal()).toEqual(["our-cube"]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(`${join(dir, "no-front-matter/SKILL.md")}: SKILL.md frontmatter: line 1: SKILL.md must begin with a "---" line (skill skipped)`);
    expect(lines[1]).toContain(`${join(dir, "wrong-name/SKILL.md")}: frontmatter name "another-name" must match the last path segment "wrong-name" (skill skipped)`);
  });

  it("leaves out a personal skill with a file that cannot be read, until it can", async () => {
    const dir = tempDir();
    putSkill(dir, "our-cube");
    putSkill(dir, "table-talk");
    writeFileSync(join(dir, "table-talk", "locked.md"), "Held open by an editor.\n");
    let locked = true;
    const { skills, lines } = await load(dir, (root) => {
      const files = nodeSkillFiles(root);
      const read: SkillFiles["read"] = async (path) => {
        if (locked && path === "table-talk/locked.md") throw new Error("EBUSY: resource busy or locked");
        return files.read(path);
      };
      return { list: files.list, read };
    });
    expect(skills.personal()).toEqual(["our-cube"]);
    expect(lines).toEqual([`skills: ${join(dir, "table-talk")} is left out: table-talk/locked.md cannot be read: EBUSY: resource busy or locked`]);

    const changed = listChanged(skills);
    locked = false;
    writeFileSync(join(dir, "table-talk", "locked.md"), "Saved.\n");
    await changed;
    expect(skills.personal()).toEqual(["our-cube", "table-talk"]);
    expect(lines).toHaveLength(1);
  }, SLOW);

  it("does not serve a skill folder that is a link to a folder elsewhere", async () => {
    const dir = tempDir();
    const elsewhere = tempDir();
    putSkill(elsewhere, "linked");
    putSkill(dir, "our-cube");
    // A junction on Windows, which needs no rights, and a symlink elsewhere.
    symlinkSync(join(elsewhere, "linked"), join(dir, "linked"), "junction");
    const { skills, lines } = await load(dir);
    expect(skills.personal()).toEqual(["our-cube"]);
    expect(lines).toEqual([`skills: ${join(dir, "linked")}: symlinks and other special files are not followed; copy the file instead (skipped)`]);
  });

  it("serves only the bundled skills while the folder is missing, and its skills once it is there", async () => {
    const dir = join(tempDir(), "not-made-yet");
    const { skills, lines } = await load(dir);
    expect(skills.personal()).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^skills: FORGE_SKILLS_DIR cannot be read, so only the bundled skills are served: ENOENT/);
    const client = await connect(skills);
    expect(await listed(client)).toEqual(BUNDLED);

    const changed = listChanged(skills);
    putSkill(dir, "our-cube");
    await changed;
    expect(await listed(client)).toEqual([...BUNDLED, "our-cube"]);
    expect(lines).toHaveLength(1);
    await client.close();
  }, SLOW);

  // Run on Windows, where a watcher reports the removal of its folder over and over. What Linux and macOS report has not been seen.
  it.runIf(process.platform === "win32")("serves only the bundled skills once the folder is removed, and its skills when it is back", async () => {
    const dir = join(tempDir(), "skills");
    putSkill(dir, "our-cube");
    const { skills, lines } = await load(dir);
    expect(skills.personal()).toEqual(["our-cube"]);

    let changed = listChanged(skills);
    rmSync(dir, { recursive: true });
    await changed;
    expect(skills.personal()).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("FORGE_SKILLS_DIR cannot be read");

    changed = listChanged(skills);
    putSkill(dir, "table-talk");
    await changed;
    expect(skills.personal()).toEqual(["table-talk"]);
    changed = listChanged(skills);
    putSkill(dir, "our-cube");
    await changed;
    expect(skills.personal()).toEqual(["our-cube", "table-talk"]);
    expect(lines).toHaveLength(1);
  }, SLOW);

  it("tells a client on stdio that the list changed when a skill is added, changed or removed", async () => {
    const dir = tempDir();
    putSkill(dir, "our-cube");
    const { skills } = await load(dir);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const served = serveStdio(() => createServer({ bridge: fakeBridge({}).bridge, skills }), { transport: serverSide });
    const client = new Client({ name: "test", version: "0.0.0" }, { versionNegotiation: { mode: "auto" } });
    held.push(client, served);
    await client.connect(clientSide);
    let told: (() => void) | undefined;
    client.setNotificationHandler("notifications/resources/list_changed", () => told?.());
    const next = () => new Promise<void>((resolve) => (told = resolve));
    const sub = await client.listen({ resourcesListChanged: true });
    expect(sub.honoredFilter.resourcesListChanged).toBe(true);

    let change = next();
    putSkill(dir, "table-talk");
    await change;
    expect(await listed(client)).toEqual([...BUNDLED, "our-cube", "table-talk"]);

    change = next();
    putSkill(dir, "table-talk", "A new description.");
    await change;
    const entry = (await new SkillsClient(client).list()).skills.find((skill) => skill.frontmatter.name === "table-talk")!;
    expect(entry.frontmatter.description).toBe("A new description.");
    expect((await new SkillsClient(client).read(entry)).verified).toBe(true);

    change = next();
    rmSync(join(dir, "our-cube"), { recursive: true });
    await change;
    expect(await listed(client)).toEqual([...BUNDLED, "table-talk"]);

    await sub.close();
    await client.close();
    await served.close();
  }, SLOW);

  it("tells a client over HTTP that the list changed, through the handler", async () => {
    const dir = tempDir();
    const { skills } = await load(dir);
    const server = listenHttp({ bridge: fakeBridge({}).bridge, skills, events: new EventLog(), port: 0 });
    expect(await server.listening).toBe(true);
    const client = new Client({ name: "test", version: "0.0.0" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port()}/mcp`)));
    const told = new Promise<void>((resolve) => client.setNotificationHandler("notifications/resources/list_changed", () => resolve()));
    const sub = await client.listen({ resourcesListChanged: true });

    putSkill(dir, "our-cube");
    await told;
    expect(await listed(client)).toEqual([...BUNDLED, "our-cube"]);
    await sub.close();
    await client.close();
    server.close();
  }, SLOW);
});
