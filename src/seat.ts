import { avatarOnJoin } from "./avatars.js";
import { Bridge } from "./bridge.js";
import { draftFor } from "./draft.js";
import { EventLog } from "./event-log.js";
import { sharedHost } from "./host.js";
import { ChatTracker, MoveTracker, type MoveData, type SeatStatus, YOUR_MOVE } from "./seat-events.js";
import { logEmitted, type ActivityLog } from "./log.js";
import { memoryFor, type SeatMemory } from "./view.js";
import { StatusWatcher } from "./watcher.js";

/**
 * What `forge.your_move` carries besides its summary. For a pick, the pack as forge_draft_pack returns it. For a
 * move at a draft table, what forge_draft_table returns. For a pool, what forge_draft_pool returns. For an ask in a game, what forge_game_act would return for it, with the
 * board once the game has begun. For the end of a game with sideboarding open, the sideboard.
 */
export async function eventView(bridge: Bridge, memory: SeatMemory, status: SeatStatus, data: MoveData, current = () => true): Promise<Record<string, unknown> | undefined> {
  const drafts = draftFor(bridge);
  if (data.kind === "draft_pick") {
    const draft = await bridge.get<Record<string, unknown>>("/draft/pack");
    // The seat has picked since this status, or the next pack has come. The next status reports it.
    if (!current() || draft.pickPending !== true || draft.packNumber !== status.draft?.packNumber || draft.pickNumber !== status.draft?.pickNumber) return undefined;
    drafts.lobby(status.lobby);
    return drafts.pack(draft, { commit: false });
  }
  if (data.kind === "draft_move") {
    const state = await bridge.get<Record<string, unknown>>("/table");
    // The seat has moved since this status.
    if (!current() || state.at !== status.table?.at) return undefined;
    drafts.lobby(status.lobby);
    const { prompt: _same, ...view } = drafts.table(state, { commit: false });
    return view;
  }
  if (data.kind === "deck") {
    const pool = await bridge.get<Record<string, unknown>>("/draft/pool");
    return current() ? { pool: drafts.pool(pool, { commit: false }) } : undefined;
  }
  if (data.kind === "game_over") {
    if (data.sideboarding !== true) return undefined;
    const { sideboard, cardText } = await memory.view(bridge, await bridge.get<Record<string, unknown>>("/game"), { commit: false, current });
    // Without it the next game has begun since this status.
    return sideboard === undefined ? undefined : { sideboard, ...(cardText !== undefined && { cardText }) };
  }
  if (data.kind !== "priority" && data.kind !== "decision") return undefined;
  const game = await bridge.get<Record<string, unknown>>("/game");
  // The prompt has changed since this status. The next status reports the new one.
  if (game.promptCount !== status.game?.promptCount ||
      (game.pendingDecision as { id?: number } | null)?.id !== status.game?.pendingDecision?.id) return undefined;
  return memory.view(bridge, game, { commit: false, current, board: Number(game.turn ?? 0) > 0 });
}

const ASK_AGAIN_MS = 1000;

/**
 * What a server process holds once, whatever its transport: the bridge, the event log, and the watcher
 * that turns bridge revisions into `forge.your_move` and `forge.chat`.
 */
export function createSeat(log?: ActivityLog, bridge = new Bridge()) {
  const events = new EventLog();
  logEmitted(events, log);
  const moves = new MoveTracker(events);
  const chat = new ChatTracker(events);
  const memory = memoryFor(bridge);
  let seated = false;
  const observe = async (status: SeatStatus) => {
    memory.observeStatus(status);
    // A seat the bridge took by itself was joined by no forge_connect, so its picture is set when its slot first shows.
    const mySlot = status.lobby?.mySlot ?? -1;
    const sits = status.lobby?.slots?.some((s, i) => (s.index ?? i) === mySlot) ?? false;
    if (sits && !seated && Number.isSafeInteger(mySlot)) log?.("seat slot=" + mySlot);
    if (sits && !seated && process.env.FORGE_AUTO_JOIN) void avatarOnJoin(bridge).catch(() => undefined);
    seated = sits;
    // A burn named with the pick before it is made by that call, and the call's answer has what comes next.
    if (status.game?.inGame || !draftFor(bridge).isAnswered(status)) await moves.observeWith(status, (data, current) => eventView(bridge, memory, status, data, current));
    chat.observe(status);
  };
  // The watcher has seen that status and reports it once, so this asks until the bridge answers.
  let stopped = false;
  let asking = false;
  draftFor(bridge).onGivenUp = async () => {
    if (asking) return;
    asking = true;
    while (!stopped) {
      let status: SeatStatus;
      try {
        status = await bridge.get<SeatStatus>("/status");
      } catch {
        await new Promise<void>((done) => void setTimeout(done, ASK_AGAIN_MS).unref());
        continue;
      }
      // The bridge answered, and asking it again would fail the same way.
      await observe(status).catch((e: Error) => console.error(`forge-mcp-server: the status after a burn was given up was not handled: ${e.message}`));
      break;
    }
    asking = false;
  };
  // A client that starts following mid-ask, by a poll or stream without a cursor or a new webhook
  // subscription, is sent the event that reported the pending ask, with its eventId
  events.onPending(YOUR_MOVE, () => moves.current());
  let watcher: StatusWatcher | undefined;

  return {
    bridge,
    events,
    /** Starts watching the bridge. `onStatusChange` runs on each new revision, before the events for it are emitted. */
    start(onStatusChange: () => void): void {
      watcher = new StatusWatcher(
        bridge,
        (_revision, status) => {
          onStatusChange();
          return observe(status);
        },
        // The seat can already be seated and waiting when the bridge first answers
        { onSeed: observe },
      );
      watcher.start();
      // An auto-join seat has to exist before the agent's first tool call
      if (process.env.FORGE_AUTO_JOIN) void bridge.ensureStarted().catch((e: Error) => console.error(e.message));
    },
    stop(): void {
      stopped = true;
      watcher?.stop();
      bridge.stop();
      sharedHost().stop();
    },
  };
}
