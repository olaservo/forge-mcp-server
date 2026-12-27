import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { hostInput, opponentWaits, pairedInputs, type Handoff, type SeatActivity, type TurnStart } from "./opponent-waits.js";

type Data = Record<string, unknown>;
const object = (v: unknown): v is Data => !!v && typeof v === "object" && !Array.isArray(v);
function parsed(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
}

async function* lines(path: string) {
  const input = createReadStream(path, { encoding: "utf8" });
  try {
    yield* createInterface({ input, crlfDelay: Infinity });
  } finally {
    input.destroy();
  }
}

interface Drop {
  slot: number;
  phase: "lobby" | "draft" | "match";
  at: string;
  back?: string;
}

async function hostLog(path: string) {
  const drops: Drop[] = [];
  const inputs: Handoff[] = [];
  const turns: TurnStart[] = [];
  const away = new Map<number, { name: string; drop: Drop }>();
  let turn = 0;
  let outcomes = 0;
  let ended = false;
  for await (const line of lines(path)) {
    const input = hostInput(line);
    if (input && ("end" in input || away.size === 0)) inputs.push(input);
    const log = /^(\d\d:\d\d:\d\d) \[INFO *\] ([\w$]+): (.*)$/.exec(line);
    if (!log) continue;
    const [, at, source, text] = log;
    if (source === "NetworkGameEventListener") {
      const start = /^\[GAME EVENT\] Turn (\d+) began/.exec(text);
      if (start) {
        turn = Number(start[1]);
        turns.push({ at, turn });
        ended = false;
      }
      if (text.startsWith("[GAME EVENT] Game outcome:")) {
        outcomes++;
        ended = true;
      }
      if (text === "[GAME EVENT] Game finished") ended = true;
    }
    // The ordinary good-game disconnects after the outcome are not network failures.
    if (ended) continue;
    if (source === "FServerManager$DeregisterClientHandler") {
      const lost = /^\[Disconnect\] Client disconnected: index=(\d+), username=(.+)$/.exec(text);
      if (lost) {
        const slot = Number(lost[1]);
        const drop: Drop = { slot, at, phase: turn ? "match" : "lobby" };
        if (slot <= 1 && turn) inputs.push({ reset: true });
        away.set(slot, { drop, name: lost[2] });
        drops.push(drop);
      }
      const draft = /^\[Disconnect\] Draft client disconnected: .* \(slot (\d+)\)/.exec(text);
      const absent = draft && away.get(Number(draft[1]));
      if (absent) absent.drop.phase = "draft";
    }
    if (source === "FServerManager$RegisterClientHandler") {
      const resume = /^\[Reconnect\] Channel swapped for (.+) \(slot (\d+)\)$/.exec(text);
      if (resume) {
        const slot = Number(resume[2]);
        const absent = away.get(slot);
        if (absent?.name === resume[1]) {
          absent.drop.back = at;
          away.delete(slot);
        }
      }
    }
  }
  return { turn, outcomes, ended, drops, inputs, turns };
}

const matchTool = new Map([
  ["draft_pick", "draft_pick"], ["draft_move", "draft_move"], ["deck", "draft_deck"], ["priority", "game_act"], ["decision", "game_decide"],
]);
interface Sample { wait: number; duration: number; at: string }
const seconds = (ms: number) => (ms / 1000).toFixed(2) + " s";

function stats(samples: Sample[]) {
  const sorted = samples.sort((a, b) => a.wait - b.wait);
  const n = sorted.length;
  const top = sorted.at(-1);
  if (!top) return;
  const median = (sorted[Math.floor((n - 1) / 2)].wait + sorted[Math.floor(n / 2)].wait) / 2;
  return { n, median, top, slow: sorted.filter(s => s.wait >= 10_000).length };
}

async function timing(path: string) {
  const events: SeatActivity["events"] = [];
  const slots = new Set<number>();
  const calls: { start: number; name: string; duration: number }[] = [];
  for await (const line of lines(path)) {
    const assigned = /^\S+ \[forge-mcp-server\] seat slot=(\d+)$/.exec(line);
    if (assigned) slots.add(Number(assigned[1]));
    const event = /^(\S+) \[forge-mcp-server\] event forge\.your_move \S+ kind=(\w+)(?: turn=(\d+))?/.exec(line);
    if (event && Number.isFinite(Date.parse(event[1]))) {
      events.push({ time: Date.parse(event[1]), kind: event[2], turn: event[3] === undefined ? undefined : Number(event[3]) });
    }
    const tool = /^\S+ \[forge-mcp-server\] tool forge_(\w+) started (\S+) took (\d+) ms/.exec(line);
    if (tool && Number.isFinite(Date.parse(tool[2]))) {
      calls.push({ start: Date.parse(tool[2]), name: tool[1], duration: Number(tool[3]) });
    }
  }
  // Calls are logged on completion. A move event can arrive while a call is still running.
  calls.sort((a, b) => a.start - b.start);
  const byKind = new Map<string, Sample[]>();
  let cursor = 0;
  let unmatched = 0;
  for (const [index, event] of events.entries()) {
    const expected = matchTool.get(event.kind);
    if (!expected) continue;
    const until = events[index + 1]?.time ?? Infinity;
    let matched = false;
    while (cursor < calls.length && calls[cursor].start < until) {
      const call = calls[cursor++];
      if (call.start < event.time || call.name !== expected) continue;
      const samples = byKind.get(event.kind) ?? [];
      samples.push({ wait: call.start - event.time, duration: call.duration, at: new Date(event.time).toISOString() });
      byKind.set(event.kind, samples);
      matched = true;
      break;
    }
    if (!matched) unmatched++;
  }
  return { events, slot: slots.size === 1 ? [...slots][0] : undefined, byKind, unmatched, outcome: events.some(e => e.kind === "game_over") };
}

interface Trace {
  calls: number;
  errors: number;
  reports: number;
  replies: number;
  skipped: number;
  pending: number;
  failures: Map<string, number>;
  repeats: Map<string, number>;
}

// Use identifiers only for pairing. No free text, tool arguments or arbitrary field names go into the report.
async function trace(path: string, native: boolean): Promise<Trace> {
  const calls = new Map<string, string>();
  const result: Trace = { calls: 0, errors: 0, reports: 0, replies: 0, skipped: 0, pending: 0, failures: new Map(), repeats: new Map() };
  function start(id: unknown, name: unknown) {
    if (typeof id !== "string" || typeof name !== "string") return;
    const tool = name.split("__").at(-1) ?? "";
    if (!tool.startsWith("forge_")) return;
    calls.set(id, tool);
    result.calls++;
  }
  function finish(id: unknown, data: unknown, failed: boolean) {
    if (typeof id !== "string") return;
    const tool = calls.get(id);
    if (!tool) return;
    calls.delete(id);
    const answer = parsed(data);
    if (failed || (object(answer) && (answer.isError === true || !!answer.error))) {
      result.errors++;
      // Never copy untrusted tool names into a report.
      if (["forge_wait", "forge_game_act", "forge_game_decide", "forge_draft_move", "forge_draft_pick", "forge_draft_deck"].includes(tool)) {
        result.failures.set(tool, (result.failures.get(tool) ?? 0) + 1);
      }
    } else if (tool === "forge_helper_report") result.reports++;
    else if (tool === "forge_helper_say") result.replies++;
    if (tool !== "forge_game_act" || !object(answer) || answer.unchanged !== true) return;
    if (typeof answer.turn !== "number" || !Number.isSafeInteger(answer.turn)) return;
    const phase = answer.phase === "COMBAT_DECLARE_BLOCKERS" ? " during blocks" : answer.phase === "COMBAT_DECLARE_ATTACKERS" ? " during attacks" : "";
    const key = "turn " + answer.turn + phase;
    result.repeats.set(key, (result.repeats.get(key) ?? 0) + 1);
  }
  for await (const line of lines(path)) {
    if (!line.trim()) continue;
    const row = parsed(line);
    if (!object(row)) {
      result.skipped++;
      continue;
    }
    if (native) {
      const ev = row.event;
      if (!object(ev)) continue;
      if (object(ev.step) && Array.isArray(ev.step.actions)) {
        for (const a of ev.step.actions) if (object(a)) start(a.action_id, a.name);
      }
      const a = ev.action;
      if (!object(a) || !Array.isArray(a.output)) continue;
      const parts = a.output.filter(object);
      const data = parts.find(p => p.type === "data")?.data ?? parts.find(p => p.type === "text")?.text;
      finish(a.action_id, data, a.errored === true);
    } else if (object(row.payload)) {
      const p = row.payload;
      if (p.type === "function_call") start(p.call_id, p.name);
      if (p.type === "function_call_output") {
        // Older Codex exports have no error flag. Recognize specific server refusals, never arbitrary prose.
        const refused = typeof p.output === "string" && /^(nothing is asked of the seat:|A forge\.your_move event stream is open,)/.test(p.output);
        finish(p.call_id, p.output, refused);
      }
    }
  }
  result.pending = calls.size;
  return result;
}

export const validStamp = (stamp: string) => /^\d{4}-\d\d-\d\d_\d{4}(?:\d{5})?$/.test(stamp);

export async function review(dir: string, stamps: string[]) {
  if (!stamps.length || !stamps.every(validStamp)) throw new Error("Expected launcher timestamps");
  const files = new Set((await readdir(dir, { withFileTypes: true })).filter(f => f.isFile()).map(f => f.name));
  const details: string[] = [];
  const flags: string[] = [];
  let outcomes = 0;
  let seatFinished = false;
  let hasHost = false;
  const hosts: Awaited<ReturnType<typeof hostLog>>[] = [];
  const seatsForTiming: SeatActivity[] = [];
  for (const stamp of new Set(stamps)) {
    const host = stamp + "-host.log";
    if (files.has(host)) {
      hasHost = true;
      const h = await hostLog(join(dir, host));
      hosts.push(h);
      outcomes += h.outcomes;
      details.push("## Host " + stamp, "", "Game outcomes recorded: " + h.outcomes + ". Last turn observed: " + (h.turn || "unknown") + ".");
      if (h.drops.length) {
        const resumed = h.drops.filter(d => d.back).length;
        flags.push("Forge disconnects before the outcome: " + h.drops.length + ". Same-slot returns: " + resumed + ".");
        for (const d of h.drops) {
          details.push("- Slot " + d.slot + " left during " + d.phase + " at " + d.at + (d.back ? " and returned at " + d.back + "." : ". No matching slot return logged."));
        }
        if (h.drops.some(d => d.phase === "draft")) {
          details.push("Check the tablet's Forge connection while switching apps. A working draft page can outlast the lobby connection.");
        }
      } else details.push("No pre-outcome disconnect recorded.");
      if (h.turn && !h.ended) flags.push("The host recorded a turn without a final outcome. Check the end of the host log.");
      let concurrent = 0;
      let other = 0;
      for (const name of [host, host + ".err"]) {
        if (!files.has(name)) continue;
        for await (const line of lines(join(dir, name))) {
          if (!/^\d\d:\d\d:\d\d \[ERROR *\]/.test(line)) continue;
          if (line.includes("ConcurrentModificationException")) concurrent++;
          else other++;
        }
      }
      if (concurrent) flags.push("Host ConcurrentModificationException entries: " + concurrent + ". Check for missing game updates.");
      if (other) details.push("Other host error lines: " + other + ". Check the host logs for context.");
      details.push("");
    }

    const seats = new Set<string>();
    for (const file of files) {
      if (!file.startsWith(stamp + "-")) continue;
      const m = /^([a-z0-9_-]+?)(?:-activity\.log|\.atif-e\.jsonl|(?:\.recovered)?\.jsonl)$/.exec(file.slice(stamp.length + 1));
      if (m) seats.add(m[1]);
    }
    for (const seat of [...seats].sort()) {
      const base = stamp + "-" + seat;
      const helper = seat === "helper";
      details.push("## " + seat + " · " + stamp, "");
      const activity = base + "-activity.log";
      if (files.has(activity) && !helper) {
        const t = await timing(join(dir, activity));
        if (t.outcome) seatFinished = true;
        seatsForTiming.push({ label: seat, slot: t.slot, events: t.events });
        for (const [kind, label] of [["draft_pick", "Pack pick"], ["draft_move", "Draft"], ["deck", "Deck submission"], ["priority", "Priority"], ["decision", "Decision"]]) {
          const s = stats(t.byKind.get(kind) ?? []);
          if (!s) continue;
          details.push("- " + label + " (" + s.n + " matched). Median " + seconds(s.median) + ", longest " + seconds(s.top.wait) +
            " at " + s.top.at + ". That tool ran for " + seconds(s.top.duration) + ".");
          if (s.slow && kind !== "deck") {
            flags.push(seat + " · " + label + " waits of at least 10 s: " + s.slow + ". Longest " + seconds(s.top.wait) + ".");
          }
          if (kind === "deck" && s.top.wait >= 60_000) flags.push(seat + " took " + seconds(s.top.wait) + " to start submitting a deck.");
        }
        if (t.unmatched) details.push("- Prompts without a matching action before the next prompt: " + t.unmatched + ". Excluded from timing.");
      } else if (!helper) details.push("No activity log for timing.");

      // A normal game can leave three representations of one conversation. Count it once.
      const native = base + ".atif-e.jsonl";
      const legacy = [base + ".jsonl", base + ".recovered.jsonl"].find(file => files.has(file));
      let evidence = files.has(native) ? await trace(join(dir, native), true) : undefined;
      let source = "live journal";
      if (legacy && !evidence?.calls) {
        evidence = await trace(join(dir, legacy), false);
        source = legacy.includes(".recovered.") ? "recovered transcript" : "seat transcript";
      }
      if (evidence) {
        const e = evidence;
        details.push("- Forge calls from " + source + ": " + e.calls + ".");
        if (helper) details.push("- Helper replies: " + e.replies + ". Problem reports: " + e.reports + ".");
        if (e.errors) {
          const breakdown = [...e.failures].map(([name, n]) => name + " (" + n + ")").join(", ");
          flags.push(seat + " · Rejected or failed Forge calls: " + e.errors + "." + (breakdown ? " " + breakdown + "." : ""));
        }
        for (const [at, count] of e.repeats) {
          if (count >= 3) flags.push(seat + " · " + count + " actions returned unchanged on " + at + ". Inspect repeated choices.");
        }
        if (e.skipped || e.pending) flags.push(seat + " · Unreadable records: " + e.skipped + ". Calls without a result: " + e.pending + ".");
        if (source === "live journal" && !files.has(base + ".atif.jsonl")) details.push("- No final ATIF file. The last action may be missing.");
      } else details.push(helper ? "No helper trace recorded." : "No trace found. Tool results could not be checked.");
      details.push("");
    }
  }
  const host = hosts.length === 1 ? hosts[0] : undefined;
  const useHost = host?.inputs.some(input => "slot" in input);
  const labels = [0, 1].map(slot => {
    const atSlot = seatsForTiming.filter(seat => seat.slot === slot);
    if (atSlot.length !== 1) return "Slot " + slot;
    const name = atSlot[0].label;
    return name === "glm-flash" ? "GLM Flash" : name === "deepseek" ? "DeepSeek" : name;
  });
  const paired = hosts.length > 1 || host?.drops.some(d => d.phase === "match") ? [] : seatsForTiming;
  const waits = useHost && host
    ? opponentWaits(host.inputs, labels, "host")
    : opponentWaits(pairedInputs(paired, host?.turns ?? []), paired.map(s => s.label), "paired");
  details.unshift(...waits.lines);
  const status = outcomes || seatFinished ? "Game outcome recorded" : "Incomplete · no game outcome recorded";
  if (!hasHost) details.unshift("No host log here. Check the host PC for disconnects.", "");
  const observations = flags.length ? flags.map(f => "- " + f) : ["No automatic flags in the available records."];
  const markdown = ["# Forge game review", "", status, "", "## What to check", "", ...observations, "", ...details,
    "Single-action waits run from a move event to the first matching tool start. They include delivery and other work. They do not measure a whole turn.",
    "Host times use the host clock. Activity timestamps use UTC. Disconnects after an outcome are excluded until play resumes.",
    "Repeated actions and long waits are review signals. They do not prove a bug. Older transcripts identify only some tool errors.", ""].join("\n");
  return { markdown, status, flags, waits: waits.summary };
}
