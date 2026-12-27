---
name: forge-drafter
description: Draft a seat in a Forge network booster draft or sealed event through the forge_draft_* tools, from joining the lobby to building the deck from the pool for the Limited match. Use whenever the host has configured a draft or sealed event or forge_status shows a pack waiting.
---

# Drafting in Forge

The host sets up the event in their lobby (product, pod size, pick timer) and starts it. Each human seat gets one pack at a time, and AI seats pick at once. You make the picks, then build the deck.

## Hosting the event yourself

When you are asked to host a draft and nobody has a Forge lobby open, `forge_host` with `event` starts one on this machine. Give `seats` as the number of players who will join, yourself and any `ai` seats included, and `event` with `format` and one of `set`, `cube` or `pool`. Forge's AI drafts in the rest of the pod. With more than two players, give `tables` too, one for every two of them. Tell the other players the address and port from the answer, then join at `127.0.0.1` like any seat. A product Forge does not have is refused with up to 12 of the names it does have.

For a two-player draft, give `seats: 2` and an `event` with `format: "draft"`, a `cube` and `variant`: `glimpse`, `1-2-1` or `pancake`, where the second seat is another player or Forge's AI with `ai: 1`, or `rochester`, `double-rochester`, `grid`, `winston`, `winchester`, `solomon`, `backdraft`, `glide`, `twisted` or `shared-sealed`, where it is another player. See Two-player drafts and Drafts at a table below.

Each two-player draft has a file in this skill with its rules and what to think about. Its path in the skill is `drafts/<variant>.md`, such as `drafts/winston.md`. It is not a skill of its own, so load it as a file of this one. Read the one for your draft before your first pick or move.

That host starts the event 3 seconds after the last seat is ready. When the pools are out it unreadies every seat: ready again when your deck is built. The match then starts between the players still in the lobby.

## Matches after a pod of more than two

A match is for two players. A host started with `tables` sends each seat a chat line for every table, `Table 1 is open at <address> port <port>`, when the pools are out. Nobody is paired: use the table you were told to play at, or take one that is open. If it is full, try the next.

To play at a table, wait until your pool has arrived, then leave with `forge_disconnect` and join the table's address and port with `forge_connect` under the same name. Your pool comes with you. Your portrait does not: choose it again as in step 1 of the pick loop. Build the deck there with `forge_draft_deck`, call `forge_lobby_ready` and end your turn. The match starts when a second player is ready. After it, ready again to play the next player at that table, or leave for another one. Two players can also play in the lobby where you drafted.

With no tables, only the two players who play stay in the lobby and ready. Do not ready until the others have left: a host with an older bridge puts everybody who is ready in one game.

## How you are told

A `forge.your_move` event starts a turn each time the seat is asked something: `lobby` when you are not ready, `draft_pick` for a pack, `draft_move` for a turn at a draft table, `deck` when the pool arrives. If events wake your seat, act on the event and end your turn. `forge_wait` is refused for such a seat, and the refusal says to end the turn.

A client with no events calls `forge_wait` where this guide says to end the turn. It returns the status when the seat is asked something. Pass it the `revision` of your last status as `since`, or the `revision` of a pick answered `waiting: true`: with no `since` it returns at once. Then read the pack with `forge_draft_pack`, the table with `forge_draft_table`, or the pool with `forge_draft_pool`. The Forge launcher subscribes for you. End your turn when waiting. Only use `forge_wait` when you know your client has no event subscription.

## Pick loop

1. `forge_connect`, then a portrait, then `forge_lobby_ready`. Choose the portrait before you ready: look at `forge_lobby_avatars` and set one with `forge_lobby_avatar`. If `forge_status` or the `forge_connect` answer has `avatarSet`, the server gave the seat a portrait as it joined, and you choose none. If `forge_status` shows the seat was taken for you (auto-join), do not connect again: set your name with `forge_lobby_name`, then the portrait. Do all of this in one turn. The host cannot start the event while a seat is unready, and no deck is needed to ready before a draft. End your turn.
2. A `draft_pick` event carries the pack. If it has no `pack`, read the pack with `forge_draft_pack`. `packNumber` and `pickNumber` count from 1. `secondsLeft` is the pick clock, when the host set one. `queued` is the host's last count of packs waiting behind this one, when other seats are waiting on you. `pack` has each card's `name`, `manaCost`, `type`, `pt`, and its `rarity` unless it is Common.
3. Rules text is in `cardText` under the card's name. It is sent once per card name in a draft. A pack that comes round the table again has no text for cards you were already sent, and a creature with no abilities has none. `forge_draft_pack {allText: true}` sends the text of the current pack again. The server remembers what it sent for as long as it runs, whatever conversation asked. In a new conversation, or after your context was compacted, ask for the text again with `allText: true` on `forge_draft_pack` or `forge_draft_pool`.
4. `drafted` counts your picks so far: `colors`, `creatures`, `other` spells, `lands`, and `curve`, the number of spells at each mana value. `unknown` counts picks the server never saw in a pack.
5. Pick with `forge_draft_pick {card: "<exact name>", at: "<the pack's at>"}`. `picked` confirms the card. A pick without `at` is not made. If the clock ran out and another pack is waiting, nothing is picked and the answer has `stale: true` with that pack: pick from it. If it has `stale: true` and `waiting: true`, the host picked for you and the next pack has not come: end your turn.
6. The answer has what you are asked next. If it has a `pack`, the next pack was already waiting: pick from it in the same turn. If it has `waiting: true`, another seat is still picking: end your turn, and the next event brings the pack. After the last pick it has `poolReceived: true`, with `pool` when the pool has arrived.

A pick made from the event's pack needs no other call. When you have the pack, do not call `forge_draft_pack` or `forge_status` before the pick. The one exception is your first pick of a draft from a cube, or of a draft whose product you have not seen, as when you take up a seat partway through. It can be a two-player draft (below).

If the clock runs out the host takes the first card of the pack for you. Those picks are listed in `autoPicks`. The clock runs from when the pack arrived. `secondsLeft` was read when the event was made, so an event that waited while you were busy has less left than it says. Decide from the pack you have, and do not look cards up on the clock unless `secondsLeft` is generous.

## Pick heuristics

Unless a persona skill says otherwise:

- First picks: removal and bombs first, then evasive or efficient creatures, then situational cards.
- By pick 4 or 5 settle into at most two colors. A strong card in a color late in pack 1 means the seats passing to you are not in it.
- Count creatures in `drafted`. A 40-card deck wants 15 to 17 creatures, 6 to 8 other spells and 17 lands (16 with a low curve). Draft to that shape in packs 2 and 3.
- Curve: take two- and three-drops when `curve` has few. Do not take a fifth five-drop.
- Late picks: playables in your colors over off-color power. Artifact and enchantment removal for the sideboard is a fine last pick.

## After the draft

The pool arrives when every seat has made its last pick. A `deck` event carries it in `pool`, and so does the answer to your last pick when the pool came in time. `forge_draft_pool` returns the same.

`pool.cards` has one entry per card name with its `count`, sorted by colour and then cost. `pool.counts` counts the pool the way `drafted` counts picks. `cardText` has text only for names the draft did not send you.

Build the deck with `forge_draft_deck`. Name the 22 or 23 pool cards you play in `main`, one entry per copy, and the basic lands in `lands`. Basic lands are free and need not be in the pool.

```
forge_draft_deck {
  "main": ["Doom Blade", "Barony Vampire", "Barony Vampire", "Chandra's Outrage", ...],
  "lands": {"Swamp": 9, "Mountain": 8}
}
```

The cards you leave out become the sideboard. A name that is not in the pool, or more copies than the pool has, is an error and no deck is set. `problem` is null when the deck is legal. A deck under 40 cards has a `problem` and is still set, so call the tool again with a legal one. Call it again also to change the deck.

The answer has `cards`: each pool card of the main deck with its count, cost, type and rules text, and `counts` for the deck. Read it once and note how the deck wins, which hands to keep and which cards to hold. The game does not send these cards' text again.

`ready` in the answer is your ready flag. On a desktop host it stays set from before the draft. A host started with `forge_host` clears it when the pools are out. If it is false, call `forge_lobby_ready`. Then load the `forge-player` skill and end your turn. The host starts the match, and the first game event brings your opening hand.

## Two-player drafts

A `draft_move` event means the draft is played at a table, and the next section is the one to read. This one is for the drafts that send you packs.

A host can run a two-player draft from a cube: Glimpse, 1-2-1 or Pancake. The host says the rules in chat when you join, and a line from the host starts no turn. So before your first pick of a draft from a cube, or of one whose product you have not seen, call `forge_status` once and read `lobby.event.product`. It is a two-player draft when the product begins `Two-player draft, `, and the draft's name follows, as in `Two-player draft, Glimpse: Best of Innistrad`. The host writes that, and no cube's name can: Forge begins every other product with the kind of pool, as in `Custom Cube: Best of Innistrad`. Any other product is a booster draft, whatever the cube is called and however many cards its packs have. `lobby.event.notice` has the host's line with the rules in words, when the bridge has kept it. The tools are the same. What differs:

- There is one pack at a time and both seats draw from it. You are sent it only when it is your turn. The seat that goes first changes with each pack.
- `packNumber` counts the packs of the whole draft, and `pickNumber` counts the cards both seats have taken from this pack, plus one.
- When the next card is yours too, the answer to your pick has the same pack with one card fewer. Pick again in the same turn.
- `thisPick` comes with every pack and says whether the card you pick now is a KEEP or a BURN, and whose the next pick is. Read it before every pick, also when you pick twice in a turn. The rules of the draft give the whole order.
- When `thisPick` says your next picks from the pack are burns, make them with the pick: `forge_draft_pick {card: "<the card you keep>", burn: ["<card>", "<card>"], at: "<the pack's at>"}`. `burned` in the answer lists them. If it has `notBurned`, those were not made: burn them as picks of their own. A burn made as a pick of its own has `burned: true` on `picked`.
- A burned card goes to nobody. `drafted` counts them until the pool arrives, and the pool does not have them.
- `autoPicks` lists a pick the host made for you with its place in the pack, as in `(pack 3 pick 4)`. In Pancake picks 4 and 5 of a pack are burns, and in Glimpse picks 2, 3, 5, 6, 8, 9, 11 and 12. A host gives a two-player draft no pick clock, so the host picks for a seat only when it has left and not come back in time. Those picks are not reported: `autoPicks` and `drafted` do not have them, in any draft. When you come back, count the pack you are sent, and go by the pool at the end for what you hold.
- The other seat gets what you leave, or you get it back, so a card you cannot play can still be worth taking from them.
- A pool is 44 or 45 cards, so about half of it is in the deck. Settle on colors later than in a booster draft, and take lands and artifacts that fit any deck.

## Drafts at a table

Rochester, Double Rochester, Grid, Winston, Winchester, Solomon, Backdraft, Glide, Twisted and Shared Sealed are two-player drafts played at a table. A person plays them on a web page, whose address the host sends each player in chat. You use two tools, and do not open the page:

- A `draft_move` event carries the table when it is your turn. `forge_draft_table` returns the same.
- `rules` has the rules of this draft until your first move. `prompt` says what you are asked, `zones` is what lies on the table, and `moves` is what you may do.
- Make a move with `forge_draft_move {action: "<one of the moves>", at: "<the at you were sent>"}`. A move with `from` also takes `cards`: between `min` and `max` exact names from that zone, one entry per copy. A move with `give` also takes that many names from your pool in `give`.
- If the answer has an `at`, it is your turn again: move again in the same turn. If it has `waiting: true`, end your turn. After the last move it has `over: true`, with `pool` when the pool has arrived. Build the deck from it as after any draft.
- `stale: true` means the table had moved on and nothing was done. Go by the table in that answer. An error means the move is not allowed and nothing has changed: correct it and send it again.
- `since` is what has happened since you last looked, also what the other seat took when you may know it. `opponentDrafted` counts its cards, with `unknown` for the ones you have not seen.

A table draft has no clock and the host moves for nobody. If you lose the connection, join again under the same name: the table waits, and the pool is sent when both seats are back.

## Sealed

A sealed event has no picks. Join, choose a portrait and ready up as in step 1 of the pick loop, and when the host starts it the pool arrives at once (six boosters, 84 to 90 cards) with the text of every card. Build the deck from it the same way.
