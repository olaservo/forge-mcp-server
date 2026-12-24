import { z } from "zod";
import type { DeckLibrary } from "../decks/library.js";
import type { Bridge } from "../bridge.js";
import { copilotView, seatAt, WATCHES_ONLY } from "../copilot.js";
import { DRAFT_VARIANTS, EVENT_POOLS, type LobbyHost } from "../host.js";
import * as out from "../schemas.js";
import { acting, failure, readOnly, run, type RegisterTool, type ToolConfig } from "./common.js";

/** Built once for the process. Over HTTP a server is made for each request, and each one registers every tool. */
const configs = {
  forge_host: {
    title: "Host a Forge lobby",
    description:
      "Start a Forge host with no window on this machine, for a match with no desktop host. The host has no seat of its own: " +
      "every slot is open, and it starts the match once every slot is taken and each seat is ready with a legal deck. " +
      "Take your own seat with forge_connect at 127.0.0.1 and the port, and set its deck and avatar before forge_lobby_ready: the match starts 3 seconds after the last seat is ready. Other players join from a Forge client at one of `addresses` and the port. " +
      "A match is one game, or the best of 3 or 5 with `games`. " +
      "With `event` the host first runs a booster draft or a sealed event for the seats: it starts once every seat is taken and ready, with no deck needed, and Forge's AI drafters fill the rest of the pod. " +
      "When the pools are out the host unreadies every seat. Each player builds a deck from the pool and readies again, and a match starts between the players still in the lobby. " +
      "A match is for two. With more than two seats, give `tables`: that many more lobbies for two, whose addresses the host sends in chat when the pools are out. Players leave for a table, and two can play in this lobby. The tables close with this host. " +
      "With `variant` the draft is a two-player draft from a cube, for 2 seats. Glimpse, 1-2-1 and Pancake are picked from packs, with forge_draft_pick. " +
      "The others are played at a draft table, with forge_draft_move. A person plays those on a web page whose address the host sends in the lobby's chat. " +
      "A product Forge does not have is refused with the choices Forge offers. `event` in the answer has the product and pod as Forge set them up. " +
      "`ai` gives that many of the seats to Forge's AI, which needs no one to join or ready. `aiSeats` in the answer names each AI and its deck. " +
      "With `copilot` the host watches that seat for forge_copilot_view, and tells each player in the lobby so in chat. A session that hosts with `copilot` takes no seat in that game: forge_connect to it and forge_copilot_view with a seat there are refused. " +
      "The port is open to the local network with no password. Loading cards takes about 40 seconds. " +
      "Called while a host runs with the same settings, it answers that host's state.",
    inputSchema: z.object({
      port: z.number().int().min(1024).max(65535).default(36743).describe("Forge's default is 36743, which a Forge client offers when joining"),
      seats: z.number().int().min(2).max(8).default(2).describe("Number of players, your own seat and the AI seats included"),
      limited: z.boolean().default(false).describe("Limited lobby, for 40-card decks"),
      games: z.literal([1, 3, 5]).default(1).describe("Games per match: 1, or the best of 3 or 5"),
      ai: z.number().int().min(0).max(7).default(0).describe("Seats played by Forge's AI, fewer than `seats`. In a Limited lobby only with `event`"),
      aiDecks: z.array(z.string()).default([]).describe("A deck id from forge_decks for each AI seat, in order. An AI seat with none plays a precon picked at random"),
      copilot: z.string().min(1).optional().describe("The lobby name of a seat to watch for forge_copilot_view, a human player you advise"),
      event: z
        .object({
          format: z.enum(["draft", "sealed"]),
          set: z.string().min(1).optional().describe("A set code such as ISD: every pack is from this set"),
          cube: z.string().min(1).optional().describe("The name of a cube in Forge's res/draft folder, such as Best of Innistrad"),
          variant: z
            .enum(DRAFT_VARIANTS)
            .optional()
            .describe("With `cube` and 2 `seats`: a two-player draft in place of a booster draft. The forge-drafter skill has the rules of each. A two-player draft takes no `timer`, and from `rochester` on no `ai`. Needs forge-agent-bridge 0.1.12-rc.1"),
          pool: z.enum(EVENT_POOLS).optional().describe("For any other product: Forge's pool type, with `choose` for what Forge asks next. One of `set`, `cube` and `pool` is needed"),
          choose: z.array(z.string()).default([]).describe("An answer for each choice Forge then asks for, in order. With `pool` block: the block name, then the packs as A/B/C. Chaos: the theme. Cubecobra: the cube id. A sealed event from `cube` or cubecobra: then the boosters per player, 3 to 12. Not with `set`"),
          pod: z.number().int().min(2).max(8).optional().describe("Drafters in the pod, AI drafters included, at least `seats`. Default: the size Forge recommends, usually 8"),
          timer: z.number().int().min(0).max(3600).default(0).describe("Seconds per pick. 0 is no clock. When it runs out the host picks the first card of the pack"),
          grace: z.number().int().min(0).max(3600).optional().describe("Seconds a player who lost the connection has to come back before the host picks for them. Default 120"),
        })
        .optional()
        .describe("A draft or sealed event before the matches, in a Limited lobby. `ai` seats take part and play the deck they build"),
      tables: z.number().int().min(0).max(4).default(0).describe("With `event`: lobbies for two players to open for the matches after it, on ports from `port` plus 10. 4 seats a pod of 8"),
    }),
    outputSchema: out.Host,
    annotations: acting,
  },
  forge_copilot_view: {
    title: "See what the watched seat sees",
    description:
      "What the player in the seat named by forge_host's `copilot` is shown now: the prompt, the buttons, the hand, the stack, the selection, an open dialog, both battlefields, and rules text once per card name. " +
      "It holds what that player may see and nothing of the other player's hidden cards. It is refused while this server holds a seat on that host. " +
      "It only reads: this tool and this server have no way to act for the watched seat. " +
      "With `since` set to a `revision` you have read, it waits up to `timeout` seconds for the view to change. When it did not, the answer is `unchanged` with the seat, the stage and the revision, and no view.",
    inputSchema: z.object({
      since: z.number().int().optional().describe("A `revision` already read: wait until the view differs from it"),
      timeout: z.number().min(0).max(300).default(60).describe("With `since`, the longest wait in seconds"),
    }),
    outputSchema: out.CopilotView,
    annotations: readOnly,
  },
  forge_host_stop: {
    title: "Stop hosting",
    description: "Stop the host started by forge_host. Every player in its lobby or match is dropped.",
    inputSchema: z.object({}),
    outputSchema: out.Host,
    annotations: { ...acting, destructiveHint: true, idempotentHint: true },
  },
} satisfies Record<string, ToolConfig<z.ZodType>>;

export function registerHostTools(tool: RegisterTool, host: LobbyHost, decks: DeckLibrary, bridge: Bridge): void {
  if (process.env.FORGE_HOSTING === "0") return;

  tool(
    "forge_host",
    configs.forge_host,
    async ({ ai, aiDecks, tables, ...asked }) => {
      const settings = { ...asked, ...(tables > 0 && { tables }) };
      // In order this cannot happen, since the seat would need the host first. A bridge that sat down by itself could.
      const seat = settings.copilot === undefined ? undefined : await seatAt(bridge, settings.port).catch(() => undefined);
      if (seat !== undefined) {
        return failure(`This server holds the seat "${seat}" at port ${settings.port}. ${WATCHES_ONLY} Leave with forge_disconnect before hosting with a copilot.`);
      }
      return run(async () => host.start(ai > 0 || aiDecks.length > 0 ? { ...settings, ai, aiDecks: aiDecks.map((id) => decks.pathOf(id)) } : settings));
    },
  );

  tool(
    "forge_copilot_view",
    configs.forge_copilot_view,
    async ({ since, timeout }) => run(() => copilotView(host, bridge, { since, timeout })),
  );

  tool(
    "forge_host_stop",
    configs.forge_host_stop,
    async () => run(async () => host.stop()),
  );
}
