/** One uninterrupted series of input requests for the same player. The next player's
 * first request closes it and starts their series. Never infer control from a phase change,
 * a tool completion or an agent's temporary waiting state. */
export type Handoff =
  | { time: number; slot: 0 | 1; turn?: number }
  | { time: number; end: true }
  | { reset: true };

export interface SeatActivity {
  label: string;
  slot?: number;
  events: { time: number; kind: string; turn?: number }[];
}

export function hostInput(line: string): Handoff | undefined {
  const mark = /^MATCH_INPUT at=(\d{13}) slot=([01]) turn=([1-9]\d{0,5}) kind=(prompt|decision|end)$/.exec(line);
  if (!mark) return;
  const time = Number(mark[1]);
  return mark[4] === "end" ? { time, end: true } : { time, slot: mark[2] === "0" ? 0 : 1, turn: Number(mark[3]) };
}

export type TurnStart = { at: string; turn: number };

// Older logs only have turn numbers on the host's local clock (second resolution).
// Use those as labels only. Durations always use the complete UTC timestamps.
function startTurn(time: number, turns: TurnStart[]) {
  const clock = new Date(time);
  const at = [clock.getHours(), clock.getMinutes(), clock.getSeconds()].map(n => String(n).padStart(2, "0")).join(":");
  let turn: number | undefined;
  for (const t of turns) {
    if (t.at <= at) turn = t.turn;
  }
  return turn;
}

/** Older two-agent runs can be explicitly reviewed together. Never search for a nearby
 * launcher timestamp. Require both players and a common finish before joining logs. */
export function pairedInputs(seats: SeatActivity[], turns: TurnStart[]): Handoff[] {
  if (seats.length !== 2 || seats[0].label === seats[1].label) return [];
  const ends = seats.map(s => s.events.filter(e => e.kind === "game_over"));
  if (ends.some(list => list.length !== 1) || Math.abs(ends[0][0].time - ends[1][0].time) > 5000) return [];
  const finish = Math.min(ends[0][0].time, ends[1][0].time);
  const marks: Exclude<Handoff, { reset: true }>[] = [];
  for (const [index, seat] of seats.entries()) {
    const inputs = seat.events.filter(e => (e.kind === "priority" || e.kind === "decision") && e.time < finish && e.turn !== 0);
    if (!inputs.length) return [];
    for (const e of inputs) {
      marks.push({ time: e.time, slot: index === 0 ? 0 : 1, turn: e.turn ?? startTurn(e.time, turns) });
    }
  }
  marks.sort((a, b) => a.time - b.time);
  marks.push({ time: finish, end: true });
  return marks;
}

interface Span {
  duration: number;
  prompts: number;
  turn?: number;
  at: number;
  ended: boolean;
}
const seconds = (ms: number) => (ms / 1000).toFixed(2) + " s";

export function opponentWaits(marks: Handoff[], labels: string[], source: "host" | "paired") {
  const spans: Span[][] = [[], []];
  let open: { time: number; slot: 0 | 1; turn?: number; prompts: number } | undefined;
  let previous = -Infinity;
  let interrupted = 0;
  for (const mark of marks) {
    if ("reset" in mark || mark.time < previous) {
      if (open) interrupted++;
      open = undefined;
      previous = -Infinity;
      if ("reset" in mark) continue;
    }
    previous = mark.time;
    if (open && "slot" in mark && mark.slot === open.slot) {
      open.prompts++;
      continue;
    }
    if (open) {
      spans[1 - open.slot].push({
        duration: mark.time - open.time, prompts: open.prompts, turn: open.turn, at: open.time, ended: "end" in mark,
      });
    }
    open = "slot" in mark ? { ...mark, prompts: 1 } : undefined;
  }

  if (open) interrupted++;
  const lines = ["## Opponent waits", ""];
  const summary: string[] = [];
  for (const [slot, samples] of spans.entries()) {
    const n = samples.length;
    if (!n) continue;
    samples.sort((a, b) => a.duration - b.duration);
    const longest = samples[n - 1];
    const median = (samples[Math.floor((n - 1) / 2)].duration + samples[Math.floor(n / 2)].duration) / 2;
    const turn = longest.turn ? " starting on turn " + longest.turn : "";
    const finish = longest.ended ? " until game over" : " until the next prompt";
    const count = longest.prompts + (longest.prompts === 1 ? " prompt" : " prompts");
    const text = labels[slot] + " waited up to " + seconds(longest.duration) + finish + " (" + count + " for " +
      labels[1 - slot] + turn + ").";
    summary.push(text + " Median " + seconds(median) + ".");
    lines.push("- " + text + " Median " + seconds(median) + " across " + n + " completed waits. Longest began at " +
      new Date(longest.at).toISOString() + ".");
  }
  if (!summary.length) lines.push("No complete two-player wait could be measured. A lone activity log cannot show when the other player could act.");
  else lines.push("", (source === "host" ? "Measured on the host, from the first prompt sent to one player" :
    "Estimated from the paired activity logs, from the first priority or decision event for one player") +
    " to the first for the other player or the result. Includes game processing. Repeated displays can count more than once. Device display delay is unknown.");
  if (interrupted) lines.push("Unfinished or interrupted waits excluded: " + interrupted + ".");
  lines.push("");
  return { summary, lines };
}
