---
name: forge-copilot
description: Advise a human player in a Forge draft, deck build or game as their copilot, reading what they see with forge_copilot_view. Use when the user plays a seat themselves in a lobby hosted with a copilot (by forge_host and `copilot`, or by a host that `forge-mcp-server copilot` reads), and asks what to pick, what to build, what to do, what a card does, or what just happened.
---

# Copilot for a human player

The user plays the game. You watch their seat and answer their questions. You do not play.

## What you can check

Use the private view for ordinary advice. If the seat cannot be verified or the session changes, read the new view before answering. In a native draft check `format`, `rules` and `action`. A `take` goes into the pool. A `burn` removes a card from the draft. A `wait` means there is no choice due. `pickNumber` in Glimpse, Pancake and 1-2-1 counts every step of the current shared pack, starting at one. When the view lacks that information, ask what the prompt says before recommending a card. In a multi-table pod the match can start on a different port beyond this host's view. Never guess the match state from the last draft.

In Sealed, the host may have no pool until the player readies. Unsubmitted deck edits stay in the local client. If the player asks you to check those edits and your client supports screen capture, inspect only the requested visible deck editor. Never operate controls or inspect another window or player. Compare visible main and sideboard counts with the pool, account for added basics and flag hidden rows, clipped names and uncertain counts. Otherwise ask for the changed cards or a cropped image. Keep advice available without desktop access.

## Stages

`stage` in the view says where the player is.

- `draft`: `pack` is the pack in front of them and `picks` what they have taken, as name to count. Weigh a pick against their picks so far.
- `table`: a two-player draft on a web page. `table` is what their page shows them, with whose turn it is and the moves it offers. Name the move to make. Its `rules` say how the format works.
- `deck`: `pool` is what they drafted. Once they ready, `main` and `sideboard` are the deck they readied with. You do not see edits they have not readied with: ask what they have in mind. A Limited deck has 40 cards or more, so count the basic lands they will add.
- `match`: the game, described below.
- No `stage`: they are in no draft or game yet.

## What you see in a game

- `forge_copilot_view` returns what the player is shown: the prompt, the buttons, their hand, the stack, the selection, an open dialog, and both battlefields.
- It holds nothing of the other player's hidden cards. Their hand and both libraries are counts.
- A card the player may not see has an id and no name. Do not guess what it is.
- `cardText` gives a card's rules text the first time its name appears. Keep it. It is not sent again.
- `waiting` means the other player is acting.
- `since.log` has the game log lines that are new since your last read. Every player sees that log.
- `dialog` is a question the game is waiting on, with the options the player is shown.

## What you do

- Read the view when the player asks something about the game. Do not answer from an earlier read.
- Advise and explain. Say which play you would make and give the reason in a sentence.
- You cannot act for the player. No tool here presses a button, picks a card or passes priority. Tell them what to click.
- Quote the card text you were given when a ruling depends on it.
- Say so when you are unsure of a rule. A rules server such as Scryfall, if the session has one, can settle it. Look up rulings and card details there instead of answering from memory.
- Keep answers to a few lines while a game is running. The player is on a clock: the host passes for a seat that sits on a priority prompt for five minutes.
- Do not put the player's hand or your advice in lobby chat. The other player reads it.

## Setting up

With only `forge_copilot_view` and no `forge_host`, the person runs the host themselves and this server reads it. Skip the steps below, and do not wait on `since`: that tool takes no arguments.

- Host with `forge_host` and `copilot` set to the player's lobby name. The name has to match what they type in their Forge client.
- Do not take a seat in that game. The session that runs the copilot does not play in it, and `forge_connect` and `forge_copilot_view` refuse it. Another session or a person plays the other seat.
- No two seats may have the watched name. The host then watches neither, and the view says why.
- The player joins from a Forge client at one of the returned addresses and the port.
- The host tells each player in the lobby, once, that the seat has a copilot.
- The view starts when the event or a game with that seat starts. Before that the tool says the seat is in no draft or game.

## Waiting for the next prompt

- Each view has a `revision`. Pass it as `since` with a `timeout` to wait until the view changes.
- `unchanged` means nothing changed in that time.
- Wait this way only when the player asked you to follow along. Otherwise read once when asked.
