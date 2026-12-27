import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runReview } from "../src/postgame-files.js";
import { review } from "../src/postgame.js";

const stamp = "2026-12-25_2004";
const second = "2026-12-26_152500111";
let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "forge-review-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
const save = (name: string, contents: string) => writeFile(join(dir, stamp + "-" + name), contents);
const rows = (records: unknown[]) => records.map(r => JSON.stringify(r)).join("\n");

it("matches draft and game returns by slot and player and excludes postgame departures", async () => {
  const lost = "FServerManager$DeregisterClientHandler: [Disconnect] Client disconnected: index=1, username=PRIVATE";
  const back = "FServerManager$RegisterClientHandler: [Reconnect] Channel swapped for PRIVATE (slot 1)";
  await save("host.log", [
    lost, "FServerManager$DeregisterClientHandler: [Disconnect] Draft client disconnected: PRIVATE (slot 1)",
    back, "NetworkGameEventListener: [GAME EVENT] Turn 7 began", lost, back.replace("PRIVATE", "OTHER"),
    "NetworkGameEventListener: [GAME EVENT] Game outcome: PRIVATE", lost, back,
  ].map((line, i) => "10:20:0" + i + " [INFO ] " + line).join("\n"));
  await save("host.log.err", "10:20:03 [ERROR] java.util.ConcurrentModificationException");
  const { markdown } = await review(dir, [stamp]);
  expect(markdown).toContain("before the outcome: 2. Same-slot returns: 1");
  expect(markdown).toContain("draft at 10:20:00 and returned at 10:20:02");
  expect(markdown).toContain("match at 10:20:04. No matching");
  expect(markdown).toContain("ConcurrentModificationException entries: 1");
  expect(markdown).not.toMatch(/PRIVATE|OTHER/);
});

it("uses tool start times, excludes stale prompts and keeps seats separate", async () => {
  const clock = "2026-12-25T20:00:";
  const prefix = "Z [forge-mcp-server] ";
  const event = (at: string, kind: string) => clock + at + prefix + "event forge.your_move s kind=" + kind;
  const tool = (at: string, tool: string) => clock + "40" + prefix + "tool forge_" + tool + " started " + clock + at + "Z took 580 ms";
  await save("seat-1-activity.log", [
    event("00", "priority"), event("05", "priority"), event("20", "draft_pick"), event("28", "game_over"),
    tool("22", "draft_pick"), tool("07", "game_decide"), tool("15", "game_act"),
  ].join("\n"));
  const { markdown, flags } = await review(dir, [stamp, second, stamp]);
  expect(flags).toHaveLength(1);
  expect(markdown).toContain("seat-1 · Priority waits of at least 10 s: 1");
  expect(markdown).toContain("longest 10.00 s at " + clock + "05.000Z. That tool ran for 0.58 s");
  expect(markdown).toContain("Pack pick (1 matched). Median 2.00 s");
  expect(markdown).toContain("before the next prompt: 1");
  expect(markdown).toContain("Game outcome recorded");
  expect(markdown).toContain("No host log");
});

function action(id: string, tool: string, data: unknown, errored = false) {
  return [
    { event: { step: { actions: [{ action_id: id, name: "forge__forge_" + tool, arguments: "PRIVATE" }] } } },
    { event: { action: { action_id: id, errored, output: [{ type: "text", text: "PRIVATE" }, { type: "data", data }] } } },
  ];
}
it("summarizes a torn live journal once, using structured actions without revealing their content", async () => {
  const move = { turn: 7, phase: "COMBAT_DECLARE_BLOCKERS", unchanged: true, card: "PRIVATE" };
  await save("glm-flash.atif-e.jsonl", rows([
    ...action("a", "game_act", move), ...action("b", "game_act", move), ...action("c", "game_act", move),
    ...action("d", "game_act", "PRIVATE", true), action("e", "game_act", {})[0],
  ]) + '\n{"incomplete"');
  await save("glm-flash.jsonl", rows([{ payload: { type: "function_call", call_id: "a", name: "forge_game_act" } }]));
  await save("helper.atif-e.jsonl", rows([...action("a", "helper_report", {}), ...action("b", "helper_say", {})]));
  await save("helper.atif.jsonl", "PRIVATE");
  const { markdown } = await review(dir, [stamp]);
  expect(markdown).toContain("live journal: 5");
  expect(markdown).toContain("failed Forge calls: 1");
  expect(markdown).toContain("3 actions returned unchanged on turn 7 during blocks");
  expect(markdown).toContain("Unreadable records: 1. Calls without a result: 1");
  expect(markdown).toContain("No final ATIF");
  expect(markdown).toContain("Helper replies: 1. Problem reports: 1");
  expect(markdown).not.toMatch(/PRIVATE|seat transcript/);
});

it("reads older recovered transcripts and validates filenames", async () => {
  await save("seat.recovered.jsonl", rows([
    { payload: { type: "function_call", call_id: "a", name: "mcp__forge__forge_game_act" } },
    { payload: { type: "function_call_output", call_id: "a", output: "nothing is asked of the seat: PRIVATE" } },
  ]));
  const { markdown } = await review(dir, [stamp]);
  expect(markdown).toContain("recovered transcript: 1");
  expect(markdown).toContain("failed Forge calls: 1");
  expect(markdown).not.toContain("PRIVATE");
  await expect(runReview("finish", dir, ["../" + stamp])).rejects.toThrow("timestamps");
});

it("recovers abandoned launches, skips living ones and replaces an earlier partial report", async () => {
  const folder = join(dir, "reviews");
  await runReview("begin", dir, [stamp], process.pid);
  await runReview("begin", dir, [second], process.pid);
  expect((await readdir(folder)).sort()).toEqual([stamp + ".pending", second + ".pending"]);
  await writeFile(join(folder, stamp + ".pending"), "2147483647");
  const third = "2026-12-26_1540";
  await runReview("begin", dir, [third], process.pid);
  const report = join(folder, stamp + ".md");
  expect(await readFile(report, "utf8")).toContain("Incomplete");
  await save("host.log", "10:20:00 [INFO] NetworkGameEventListener: [GAME EVENT] Game outcome: end");
  await runReview("review", dir, [stamp]);
  expect(await readFile(report, "utf8")).toContain("Game outcome recorded");
  await runReview("finish", dir, [second]);
  await runReview("finish", dir, [third]);
  expect((await readdir(folder)).sort()).toEqual([stamp + ".md", second + ".md", third + ".md"]);
});
