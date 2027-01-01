import { z } from "zod";
import type { Bridge } from "../bridge.js";
import * as out from "../schemas.js";
import { memoryFor, plainText } from "../view.js";
import { acting, readOnly, run, type RegisterTool, type ToolConfig } from "./common.js";

type Game = Record<string, unknown>;
const ignoredBlocks = new WeakMap<Bridge, { id: number; at: number; snapshot: string }>();

/** A click can leave no trace in Forge. Show the actual attacker's visible text again,
 * even if the seat got it many turns ago. Do not infer legality from English text. */
function blockAttempt(game: Game, id: number, sent: boolean): Game | undefined {
  if (game.phase !== "COMBAT_DECLARE_BLOCKERS" || game.priorityPrompt !== false || game.waiting !== false ||
      game.inGame !== true || game.finished || game.gameOver || game.pendingDecision || !Array.isArray(game.combat)) return;
  const chosen = (game.selection as { chosen?: Game[] } | undefined)?.chosen?.find((c) => c.type === "card");
  const attack = (game.combat as Game[]).find((a) => a.blocksFinal === false &&
    typeof a.attackerId === "number" && (chosen ? chosen.id === a.attackerId : String(game.prompt).includes(`(${a.attackerId})`)));
  if (!attack) return;
  const attacker = (Array.isArray(game.players) ? game.players as Game[] : [])
    .flatMap((p) => Array.isArray(p.battlefield) ? p.battlefield as Game[] : [])
    .find((c) => c.id === attack.attackerId && c.faceDown === false && c.name === attack.attacker);
  return {
    cardId: id, sent, attackerId: attack.attackerId,
    ...(attacker?.text && typeof attacker.text === "string" ? { attackerText: plainText(attacker.text) } : {}),
    next: "No visible change. Check the chosen attacker and current blockers. Choose a different card or press ok when finished.",
  };
}

/** Built once for the process. Over HTTP a server is made for each request, and each one registers every tool. */
const configs = {
  forge_game_state: {
    title: "Game state",
    description:
      "Full view of the current game: turn, phase, active player, each player's life and zones (our hand, both battlefields, graveyards), " +
      "the stack, combat, the current prompt text, the OK/Cancel buttons, and any pending decision that must be answered with forge_game_decide. " +
      "`selection` lists the cards and `players` the prompt offers, including cards in a zone the state does not show, such as the library during a search, and what is `chosen` so far. " +
      "`actionable`, when the bridge reports it, lists the cards the host marks as able to act now: playable cards with priority, creatures that can attack or block while declaring, mana sources while paying. It is a hint, so a card missing from it may still be usable. " +
      "A battlefield card with `phasedOut: true` is phased out and is treated as though it does not exist until it phases in. " +
      "An Aura, Equipment or Fortification has `attachedTo`, the card or player it is attached to. " +
      "Card fields at their default (untapped, no damage, not attacking, and so on) are left out. Rules text is in `cardText` under the card's name, " +
      "and only for names this game has not sent you yet: the cards of the deck you set and cards from an earlier answer are not repeated. `allText: true` sends every name's text again. " +
      "A card keeps its own `text` when it differs from its name's entry, and `[inactive]` marks text that does not apply now. " +
      "`since` has what is new since your last game tool result: `log` lines of the game log, cards `newInHand`, and `messages`. " +
      "Each player has `mana`, the mana floating in its pool. `full: true` returns the bridge's own answer, every field with the text on each card.",
    inputSchema: z.object({
      full: z.boolean().default(false).describe("Every card field, with the rules text on each card"),
      allText: z.boolean().default(false).describe("Rules text for every card name, also the ones sent before"),
    }),
    outputSchema: out.GameState,
    annotations: readOnly,
  },
  forge_game_log: {
    title: "Game log",
    description: "Game log lines starting at index `since` (0 for all).",
    inputSchema: z.object({ since: z.number().int().min(0).default(0) }),
    outputSchema: out.LogResult,
    annotations: readOnly,
  },
  forge_game_act: {
    title: "Game action",
    description:
      "One click in the match UI. `ok` and `cancel` press the two prompt buttons (OK passes priority or confirms; Cancel declines). " +
      "`selectCard` with a card `id` plays, activates, taps or targets that card, as the prompt allows. `pay: \"auto\"` lets Forge pay the cost, " +
      "and `pass: true` then passes priority so the spell resolves: `{action: \"selectCard\", id, pay: \"auto\", pass: true}` casts a spell that needs no target in one call. " +
      "`ok` with your own spell or ability on top of the stack, and nothing of an opponent's under it, passes until the stack is empty, so your own spells and triggers resolve without a prompt between them. `once: true` passes one time, and you are asked again before the next item resolves. " +
      "`endTurn` passes until the end of the turn, whatever the Cancel button reads: no attack, nothing more in either main phase. With a cast, `endTurn: true` resolves the spell and ends the turn. " +
      "With `ok` on the attack, `endTurn: true` attacks and skips your prompts after blockers are declared and in your second main phase, so leave it out when you hold a combat trick or a spell for after combat. " +
      "None of these skips a response to an opponent: when an opponent adds to the stack or attacks you, the passing ends and you are asked before anything resolves. After `endTurn` that is when you have something you could play. With an opponent's spell or ability under your own on the stack, `ok`, `pass` and `endTurn: true` on a cast pass one time: yours resolves, and theirs is then on top and asked like any other item of theirs. `pass` and `endTurn: true` on a click do nothing when the click put nothing of yours on the stack. " +
      "The Cancel button can read \"Undo\", which takes back your last spell or land, so do not press `cancel` to end a turn. " +
      "`selectPlayer` targets a player by `id`. `selectStack` targets a spell or ability on the stack, as a counterspell does, by the `id` that `selection.stack` gives it: a card id does not answer that prompt. `useMana` pays with a floating mana color (color: 1=W 2=U 4=B 8=R 16=G 32=C). " +
      "`alphaStrike` attacks with everything, `undo` takes back the last action, `concede` ends the game. " +
      "Once `gameOver` is true, `match.over` says whether the match is decided. While it is not, `continue` plays the next game, which starts when every player has continued. " +
      "When it is, send `quit` once: it leaves the match and returns everyone to the lobby. `newMatch` restarts the match. " +
      "The three are refused while a game is running, and a second `continue` after the same game is refused too: to leave a running game, `concede` first or use forge_disconnect. " +
      "With `sideboarding: true` you may change your deck for the next game as you continue: `in` names cards from `sideboard` to bring into your main deck and `out` names main deck cards to take out, one entry per copy. " +
      "A change that names a card you do not have, or leaves the deck outside its size limits, is an error and nothing is sent. `continue` without them keeps the deck. " +
      "`at` is the `promptCount` you are answering: if the prompt has changed, nothing is sent and the answer has `stale: true`. Pass it when you act on an event. " +
      "`unchanged: true` after `selectCard`, `selectPlayer` or `selectStack` means the click changed nothing in the game: Forge ignores a click it cannot use and does not say so. Do not send the same click again. During blocking, blockAttempt gives the current attacker and sent: false for an identical repeat skipped with at. " +
      "Returns what you are asked next, after the host has reacted: `prompt`, the enabled `buttons`, `life`, your `hand` when you have priority, the `stack` from the top down, floating `mana`, `selection` and `actionable` when the prompt offers cards, players or stack entries, " +
      "`board` the first time it returns your main phase in a turn, `cardText` for card names not sent before, and `since` with what happened since your last result. `waiting: true` means nothing is asked of you: send no action until you are asked. An `ok`, `endTurn`, `alphaStrike`, `useMana` or select sent then is refused with an error and not sent. So is `cancel`, unless the prompt says you are yielding, where it ends the yield. Send one action at a time.",
    inputSchema: z.object({
      action: z.enum(["ok", "cancel", "selectCard", "selectPlayer", "selectStack", "useMana", "alphaStrike", "endTurn", "undo", "concede", "quit", "continue", "newMatch"]),
      id: z.number().int().optional().describe("Card, player or stack entry id for selectCard / selectPlayer / selectStack"),
      color: z.number().int().optional().describe("Mana color bits for useMana"),
      pay: z.enum(["auto"]).optional().describe("Press Auto if the action leads to the prompt that pays a cost"),
      pass: z.boolean().optional().describe("Afterwards, pass priority if the action put your own spell or ability on top of the stack"),
      once: z.boolean().optional().describe("With ok: pass priority one time only"),
      endTurn: z.boolean().optional().describe("With ok or a cast: also pass until the end of the turn"),
      at: z.number().int().optional().describe("The promptCount this action answers"),
      in: z.array(z.string()).optional().describe("With continue: sideboard cards to bring into the main deck, by name, one entry per copy"),
      out: z.array(z.string()).optional().describe("With continue: main deck cards to move to the sideboard, by name, one entry per copy"),
    }),
    outputSchema: out.View,
    annotations: acting,
  },
  forge_game_decide: {
    title: "Answer a decision",
    description:
      "Pass the event’s `promptCount` as `at` to check the current prompt and decision id before answering. A mismatch returns `stale: true` without sending. " +
      "Answer the `pendingDecision` (a choice dialog: which cards to discard, a mode, yes/no, an ordering, a number or text). " +
      "`choices` are 0-based indices into the decision's options, between its min and max in count; for `order` kinds give all indices in the desired order, or, when `min` is below the number of options (scry, surveil), only the cards the prompt asks for. " +
      "`text` answers text or number prompts. A number can also come as kind `choices` with the numbers as options and \"Other...\", which leads to a number prompt. " +
      "For kind `assign`, which splits combat damage or a divided amount, give one number per option in `amounts`, adding up to the decision's `amount`. Returns what forge_game_act returns.",
    inputSchema: z.object({
      id: z.number().int().describe("The pendingDecision.id"),
      at: z.number().int().optional().describe("The promptCount this decision answers"),
      choices: z.array(z.number().int().min(0)).default([]),
      text: z.string().optional(),
      amounts: z.array(z.number().int().min(0)).optional().describe("For kind assign: the amount for each option, in option order"),
    }),
    outputSchema: out.View,
    annotations: acting,
  },
  forge_game_stops: {
    title: "Where the seat is asked",
    description:
      "The steps where the host asks this seat while the stack is empty: `own` on its own turn, `opponent` on an opponent's. A player sets these on Forge's desktop by clicking a phase. " +
      "Without arguments it returns them and changes nothing. A list replaces the whole set for that turn, so start from the lists it returns. " +
      "The defaults are Forge's: own MAIN1, COMBAT_DECLARE_BLOCKERS, MAIN2, and opponent COMBAT_BEGIN, COMBAT_DECLARE_ATTACKERS, COMBAT_DECLARE_BLOCKERS, END_OF_TURN. Leave them unless your deck gives you a reason. " +
      "Add a step when a card of yours has to be used there, such as your own UPKEEP or END_OF_TURN. " +
      "Remove a step only when you will never act there: it gives up your chance to act in that step on an empty stack. " +
      "Whatever the stops, you are asked when an opponent puts something on the stack, when you can block, and for every choice. " +
      "On an opponent's turn a stop asks you only while you have something you could play. " +
      "`own` must include MAIN1. If you are being asked right now, with an empty stack, in a step you remove, that prompt is passed, and `game` in the answer has what you are asked next. " +
      "The stops stay for later games until you set them again.",
    inputSchema: z.object({
      own: z.array(z.enum(out.PHASES)).optional().describe("Every step of your own turn where you are asked on an empty stack"),
      opponent: z.array(z.enum(out.PHASES)).optional().describe("Every step of an opponent's turn where you are asked on an empty stack"),
    }),
    outputSchema: out.Stops.extend({ game: out.View.nullish() }),
    annotations: acting,
  },
} satisfies Record<string, ToolConfig<z.ZodType>>;

export function registerGameTools(tool: RegisterTool, bridge: Bridge): void {
  tool(
    "forge_game_state",
    configs.forge_game_state,
    async ({ full, allText }) => run(async () => {
      const game = await bridge.get<Record<string, unknown>>("/game");
      memoryFor(bridge).observeStatus({ game } as import("../seat-events.js").SeatStatus);
      if (full) {
        memoryFor(bridge).forgetBoard();
        return game;
      }
      return memoryFor(bridge).state(bridge, game, allText);
    }),
  );

  tool(
    "forge_game_log",
    configs.forge_game_log,
    async ({ since }) => run(() => bridge.get("/game/log", { since })),
  );

  tool(
    "forge_game_act",
    configs.forge_game_act,
    async ({ action, id, color, pay, pass, once, endTurn, at, in: cardsIn, out: cardsOut }) =>
      run(async () => {
        const memory = memoryFor(bridge);
        // A wait can replace the ask before the prompt counter advances. Avoid posting an
        // obsolete pass. The bridge still checks "at" under its action lock for races.
        if (at !== undefined && (action === "ok" || action === "endTurn")) {
          const now = await bridge.get<Record<string, unknown>>("/game");
          if (now.pendingDecision == null) memory.saw(at);
          if (now.promptCount !== at || !memory.canPass(now)) {
            return memory.view(bridge, now, { commit: true, stale: true });
          }
        }
        if (action !== "ok" && action !== "endTurn") memory.saw(at);
        const extras = { ...(pay && { pay }), ...(pass && { pass }), ...(once && { once }), ...(endTurn && { endTurn }), ...(at !== undefined && { at }) };
        const swap = { ...(cardsIn?.length && { in: cardsIn }), ...(cardsOut?.length && { out: cardsOut }) };
        if (Object.keys(swap).length > 0) {
          if (action !== "continue") throw new Error("in and out go with continue.");
          // An older bridge ignores them and would continue with the deck unchanged.
          const { match } = await bridge.get<{ match?: { sideboarding?: boolean } | null }>("/game");
          if (match?.sideboarding === undefined) throw new Error("in and out need forge-agent-bridge 0.1.11 or later. Nothing was sent.");
        }
        const previous = ignoredBlocks.get(bridge);
        const plainClick = action === "selectCard" && id !== undefined && at !== undefined && Object.keys(extras).length === 1;
        if (plainClick && previous?.id === id && previous.at === at) {
          // Reading a new prompt or even a single changed field permits the click again.
          const now = await bridge.get<Game>("/game");
          if (JSON.stringify(now) === previous.snapshot) {
            const view = await memory.view(bridge, now, { commit: true, unchanged: true });
            return { ...view, blockAttempt: blockAttempt(now, id, false) };
          }
        }
        ignoredBlocks.delete(bridge);
        let answer: Record<string, unknown>;
        try {
          answer = await bridge.post<Record<string, unknown>>("/game/act", { action, id, color, ...extras, ...swap });
        } catch (e) {
          if (action === "selectStack" && e instanceof Error && e.message.startsWith("unknown action")) {
            throw new Error("selectStack needs forge-agent-bridge 0.1.10 or later. With an older bridge a spell on the stack cannot be chosen as a target.", { cause: e });
          }
          throw e;
        }
        // A summary with no game has no `stops` on any bridge: the host may have ended the game during the action.
        if (Object.keys(extras).length > 0 && answer.inGame === true && answer.stops === undefined) {
          throw new Error("pay, pass, once, endTurn and at need forge-agent-bridge 0.1.10 or later. The action was sent without them.");
        }
        if (action === "quit") {
          // The host returns the seats to the lobby, and the game summary stays as it was at game over.
          const status = await bridge.get<{ lobby?: unknown; game?: { inGame?: boolean } }>("/status");
          if (!status.game?.inGame) return { left: true, lobby: status.lobby };
        }
        const game = await bridge.get<Game>("/game");
        const view = await memory.view(bridge, game, { commit: true, stale: answer.stale === true, unchanged: answer.unchanged === true });
        if (action === "selectCard" && id !== undefined && answer.unchanged === true && !answer.stale &&
            answer.promptCount === game.promptCount) {
          const detail = blockAttempt(game, id, true);
          if (detail) {
            view.blockAttempt = detail;
            if (plainClick && game.promptCount === at && typeof game.gamesOpened === "number") ignoredBlocks.set(bridge, { id, at, snapshot: JSON.stringify(game) });
          }
        }
        return view;
      }),
  );

  tool(
    "forge_game_decide",
    configs.forge_game_decide,
    async ({ id, choices, text, amounts, at }) =>
      run(async () => {
        const memory = memoryFor(bridge);
        if (at !== undefined) {
          const now = await bridge.get<Record<string, unknown>>("/game");
          const pending = now.pendingDecision as { id?: number } | null | undefined;
          // A dialog can change without a new priority prompt. The bridge checks id at send time too.
          if (now.promptCount !== at || pending?.id !== id || now.gameOver || now.finished || now.inGame === false) {
            return memory.view(bridge, now, { commit: true, stale: true });
          }
        }
        memory.saw(at);
        await bridge.post("/game/decide", { id, choices, text, amounts });
        return memory.view(bridge, await bridge.get<Record<string, unknown>>("/game"), { commit: true });
      }),
  );

  tool(
    "forge_game_stops",
    configs.forge_game_stops,
    async ({ own, opponent }) =>
      run(async () => {
        const isChange = own !== undefined || opponent !== undefined;
        let stops: z.infer<typeof out.Stops>;
        try {
          stops = isChange
            ? await bridge.post<z.infer<typeof out.Stops>>("/game/stops", { ...(own && { own }), ...(opponent && { opponent }) })
            : await bridge.get<z.infer<typeof out.Stops>>("/game/stops");
        } catch (e) {
          if (e instanceof Error && e.message.startsWith("unknown route")) throw new Error("forge_game_stops needs forge-agent-bridge 0.1.10 or later.", { cause: e });
          throw e;
        }
        if (!isChange) return stops;
        // The host may have passed a prompt in a step that is no longer a stop.
        const game = await bridge.get<Record<string, unknown>>("/game");
        return game.inGame === true ? { ...stops, game: await memoryFor(bridge).view(bridge, game, { commit: true }) } : stops;
      }),
  );
}
