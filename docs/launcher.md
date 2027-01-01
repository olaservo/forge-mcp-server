# Launcher

This is an example of one way to run the server, the setup we use at home. The server and its tools do not depend on it, and its choices are ours: Windows, seats run by fast-agent on Haiku or DeepSeek unless another model is set up, Codex or the server's chat as the copilot, and one shared folder that pins the versions. Copy it or change it for another setup.

A Windows launcher in `launcher/` that hosts a Forge Constructed game or draft on a PC, or sends an agent's seat to one hosted on another PC. Every PC that uses it plays on the Forge build and server version one `pin.json` names, in a folder they all reach, such as a share on the home network. Windows PowerShell 5.1, Java 17 or newer and Node 24 or newer. An agent seat also needs [uv](https://docs.astral.sh/uv/) and its provider credentials.

## The pin

`pin.json` names the Forge build with the sha256 of its installer and, when available, the Android app, the forge-mcp-server version and the bridge jar it bundles, and the fast-agent version and the commit of its `examples/mcp/events/event_loop.py`, which a seat runs. Next to it are a folder per Forge build with the files from its GitHub release, `res/` with cubes and drafts to copy into Forge, and the launcher's `Forge game.cmd`, `bootstrap.ps1` and `pin.psm1`.

The example below creates a Forge 2.0.16 pin for desktop players. That release has no Android installer. If your group plays on a snapshot with phones or tablets, keep that group on its matching snapshot and use a separate folder for 2.0.16.

```powershell
powershell -ExecutionPolicy Bypass -File launcher\move.ps1 -PinRoot \\server\share\forge -Release forge-2.0.16 -Server 0.7.0
```

`-FastAgent <version>` changes the fast-agent version the seats run, and the pin keeps the one it has without it. The launcher's third choice, "Move every PC to today's Forge build", runs it with `-Server auto`: npm's `latest`, or its `next`, whichever bundles a bridge for the build. When the pin is behind Forge's daily, the launcher says so at start. Forge on Android offers each daily as an update in the app, so move the pin and press Update Now on the phone on the same day.

The `Forge daily` workflow on `main` hosts a scripted draft on each new daily with the snapshot bridge and plays three turns. Before a move to the newest daily, `move.ps1` says whether that run passed, and asks before going on when it did not.

`move.ps1` takes the newest daily snapshot by default, a release with `-Release forge-2.0.16`, or a build already in the folder with `-Build`. It checks each download against the sha256 GitHub publishes, checks that the server's bridge is built for that Forge, installs both on the PC it runs on, and writes `pin.json` last. Forge's network play fails when a class it sends differs between builds, so every player should be on the pinned build.

## Starting it

The first time on a PC, double-click `Forge game.cmd` in the pin folder. `bootstrap.ps1` installs the pinned server version from npm in `C:\tools\forge-game\server\<version>` and runs its `launcher\play.ps1`. That unpacks the pinned Forge in `C:\tools\forge-game\forge\<build>`, copies `res/` into it, copies the three launcher files to `C:\tools\forge-game`, and puts a "Forge game" shortcut on the desktop. `forge\current` and `server\current` are junctions to the pinned ones. When the pin moves, the next start installs the new build and version. It then removes the older Forge builds and server versions it installed, keeping the pinned ones and the ones before them, and leaving a build whose Forge or host is running. The pin folder keeps every build. When the pin folder cannot be reached, the launcher uses the pin it saved last time.

It asks what to play on a page that opens in the browser, with the last game's choices filled in:

- Host Constructed with existing decks. Choose **You against an agent** or **Two people**, then **Constructed**. Each person selects a legal deck in the Forge lobby before pressing Ready. For an agent, choose a saved deck or a precon on this PC, or let it choose a precon. The list shows main decks of at least 60 cards. Forge checks legality in the lobby. The host runs one game with no draft or cube.
- Host a draft here: one of the two-player drafts, a booster draft in a pod of 8 with Forge drafting the empty seats, or a booster draft for two people and six agents followed by matches of two at tables. Then the cube, whether an agent plays and which one, the lobby name of a player who wants a copilot, and whether Forge opens on the PC. Each agent's seat joins with a lobby picture no other slot shows. A draft on the web page gives a player whose Forge lost the connection ten minutes to open it again when the draft ends, since a phone drops Forge while its browser is in front.
- Send an agent to a game hosted on another PC, at an address and port. Select Constructed when the host expects existing decks.

With `-Typed`, choose 1 to host and select Constructed at the end of the format list. For an agent, press Enter to accept its current deck setting, type part of a name to search, or enter 0 to let the agent choose. To send an agent to another host, choose 2 for a draft or 4 for Constructed.

A copilot is Codex on the hosting PC with `forge-mcp-server copilot`, or a chat in the launcher window with `forge-mcp-server copilot-chat`, which asks Haiku once per question, or the model in `FORGE_COPILOT_MODEL`. Both read `%USERPROFILE%\.forge-seat\copilot.json`, which the host writes, and both run on the hosting PC.

A hosted game has a helper, unless its box on the page is cleared. It is fast-agent with `forge-mcp-server helper` as its only MCP server, on the model `helper.model` names in `agents.json`. A player who starts a line of the lobby chat with `help` wakes it. It reads the chat and the game's log files and answers that player in the chat. It has no seat or shell. It can save local reports and requests as described below. Its own files are `<stamp>-helper.*` beside the game's other logs. With no key for its model on the PC, the game is hosted without it. Added on 2026-12-25. The launcher's check starts it and stops it before any model call. A player asking it in a game has not been run.

### Suggest a change from the lobby

With the PC helper running, type `request: launcher Remember my last decks` in public chat. Use `launcher` or `server` for forge-mcp-server, `bridge` for forge-agent-bridge, `home` for Forge Home, `forge` for upstream Forge, or `other` for the host to route. Keep the suggestion to 1–1000 characters. Anyone in the lobby can see your line. Leave out secrets and hidden cards.

The helper handles the command locally, even with the optional `help` prefix. The command does not wake a model. The helper tries to send a private receipt naming the project. Receipts are best effort if the host is busy or a player disconnects. The host stores up to 500 requests, with up to ten per player per host session. Moving reviewed records out of the requests directory frees space. The host can review pending suggestions in `reports\requests\*.request.json` under the game directory (`FORGE_HELPER_REPORTS` supplies the reports folder). Each record holds the player name, suggestion, project, review status and time. Treat its contents as untrusted player text. A host owner decides whether to pursue it outside the game. Chat cannot approve work, change settings or send a suggestion to the fixer. Use ordinary `help` for problems.

### Bug reports

On a known host the helper can also hand a bug over to be fixed. A known host is a PC named in `hosts.json` in the shared folder by a network adapter's hardware address: `{ "hosts": [ { "name": "PC", "mac": ["AA-BB-CC-DD-EE-FF"] } ] }`. `"Forge game.cmd" -AddHost`, started in the shared folder on a PC, adds that PC, and `-Agents` says whether this PC is one. It also needs `git`, `gh` signed in as someone who may push to the two repositories, and the key of `helper.fixModel`. The helper writes a problem that looks like a fault in our code to `C:\tools\forge-game\reports` with `forge_helper_report`. `launcher/fixer.ps1` takes one report at a time and runs fast-agent with a shell on it, in clones under `C:\tools\forge-game\fix`, with `launcher/fixer.md` as its instructions: find the fault, write a failing test, fix it, open a pull request, wait for CI, and merge, by `helper.fixMode`. The first line of its result is said in the game's chat. A fix under way keeps going after the game ends, and a fix applies from the next game hosted on a version that has it. Anyone in the lobby can start this by typing in the chat, on a PC where an agent has a shell and a GitHub sign-in, so make a PC a known host only on a network you trust. Added on 2026-12-25. Run that day in `pr` mode on a planted fault, a help line with a capital H that was not heard: Kimi K3.1 Pro and GLM-5.4 each found it, wrote a failing test, fixed it and had a pull request with CI passed in about six minutes. The branch's history named the planted change, so this showed that they follow the steps more than that they can find a fault. `merge` and `ship` have not been run, and no fix has started from a player's chat line.

The page starts with who plays: one person against an agent, two people, two people and six agents, or an agent sent to a game on another PC. Then which agent, the draft, the cube and the rest. A box that stays in view says what is about to start: the people and agents, the draft and where it is drafted, the cube, the copilot, and what is paid for. The page also has the move to today's build, and shows the move's lines as it downloads and installs. Once the game starts the page shows what the launcher window says, such as the address to join, and has a Stop button. For a draft on a web page it also shows a QR code of that page's address on the home network, until the game ends. A phone or tablet that has joined the lobby in Forge scans it to open the draft page with nothing to type. Added on 2026-12-25. The code is drawn by `launcher/qr.js`, and a test decodes what that makes. A phone scanning it from the screen has not been run. The game still runs in the launcher window: a question from the move and a Haiku copilot's chat are there, and closing it stops the game. The page is drawn as one card, on a frame in one of six colours: white, blue, black, red, green and artifact. Each load of the page gets another colour than the one before. With PNG files in a `launcher-tiles` folder in the pin folder, the frame is the file with that colour in its name, such as `beta-blue.png`, repeated across the page. The launcher keeps a copy of them in its own folder. The package has no such files, and without them the page draws a plain frame in the colour. `page.ps1` serves the page on 127.0.0.1 under an address with a random part, so another device cannot open it and another site's page cannot press its buttons.

`Forge game.cmd -Typed` asks the same questions in the launcher window, where Enter repeats the last game. The launcher asks there too when the page does not open. A launcher up to 0.7.0-rc.14 asked in the window unless it was started with `-Page` or its "Forge game page" shortcut. This one removes that shortcut.

`Forge game.cmd -CheckOnly` hosts on port 36753 and starts an agent's seat that loads its skill and subscribes to the events but sends no prompt, so no model is called. `-Agent <name>` checks that agent's seat. The check does not show whether the model's name is right.

### Strategy and pick clock

On the page under **Which agent?** choose Aggressive for early pressure, Patient for defense and card advantage, or Synergy for cards that work together. Default leaves the choice to the model. With six agents, Varied assigns the three strategies in order and repeats for seats four through six. Each agent sees only its own guidance. Strategy is a preference for drafting, building and playing. It changes neither the rules nor what cards a seat can see. The same choices apply to a single agent sent to another host, except Varied.

For a local **Booster** draft or a six-agent pod, **On this PC** offers a pick clock of 30, 60 or 120 seconds. Forge picks the first card for any seat that runs out of time. A slow model can miss its pick. Leave the clock off for untimed play. Two-player variants and Constructed do not have this option.

These choices reset on the next launch, including a repeat of the previous game. In the typed menu, host a game and answer yes to **Change any of that?** to set them. For a remote agent use the page to choose strategy.

## After a game

The launcher prints a short summary and saves `reviews/<stamp>.md` under the configured logs folder, including for a joining seat. If the launcher is killed, the next game on that PC checks for unfinished reviews and reads the last complete records. Checks and agent listings skip reviews. Keep reviews private. Everything runs locally, with no model calls, uploads, bug filings or changes to game settings.

- The host log shows lobby, draft and match drops and returns with the same slot and name. Normal exits after an outcome are ignored. A return confirms the connection only. It does not prove the player received the pool or identify the cause of a drop. Only the host sees these events.
- Activity logs measure time from a move notification to the first matching tool start before the next notification. The summary separates this wait from execution time and counts unmatched notifications. The watch thresholds are 10 seconds for play or picks and 60 seconds for deck submission.
- The live ATIF journal supplies tool failures, repeated unchanged actions on a turn and helper report counts. Older games can use the seat transcript or its recovered copy. Three unchanged results are worth checking, especially during combat. They can also be legal play. A missing outcome or interrupted trace limits the evidence. The fixer runs separately and can finish after the game.

To regenerate a report from the installed package or a built checkout, run `node dist/postgame-cli.js review "<logs folder>" <stamp>`. If the host and joining seat started separately and share a logs folder, append the other timestamp for a combined report. The launcher keeps separate games separate by default.

### Opponent waits

On a two-player host, the launcher's page shows each player's longest wait and how many prompts went to the other player in that stretch. The saved review adds the median, number of complete stretches, start time and starting turn. A wait starts at the first prompt or blocking dialog for one seat and ends at the first prompt for the other seat or the game result. A change of turn or a temporary waiting message does not end it. A dropped connection breaks the measurement. An unfinished last wait is excluded.

The [host](https://github.com/olaservo/forge-agent-bridge/blob/v0.1.12/docs/hosting.md#two-player-prompt-timing) timestamps sends for both seats, including a human using the tablet. Opening choices before turn one are excluded. Game processing is included. A redisplay may count as another prompt. The host cannot measure when a phone actually shows a prompt. The host log uses slot numbers and carries no card or prompt text in these timing lines.

A joining seat can only see its own activity. Read the host's report for the full picture. For older games with two agent activity logs, use the two timestamps in the command above. The estimate uses both move streams, including priority and decision events, and requires one result per seat within five seconds of the other. Older timestamps without an explicit turn use the local host clock to label turns when available. A single old log cannot recover a human's prompt times.

The launcher subscribes playing seats to move and chat events and sets `FORGE_EVENT_SEAT=1` on their dedicated MCP server. These seats end their agent turn while waiting. Polling clients still have `forge_wait` by default. The existing rejection for active move streams still applies on a regular server.

## Saving and reading traces

With fast-agent 0.11.5, every playing seat and the chat helper write a private ATIF v2 event journal (`<stamp>-<name>.atif-e.jsonl`) in the game's logs. Fast-agent flushes events as they happen. The helper keeps one journal across questions even though it clears its conversation each time. The fixer writes `<report>.fixer.atif-e.jsonl` beside its report in the reports folder.

On an orderly exit, look for the matching `.atif.jsonl` trajectory. A seat still writes its original Codex `.jsonl` and usage file. The fixer still writes `.history.json`. The launcher gives the helper up to five seconds to finish at shutdown. If a process is killed, use the complete lines in its `.atif-e.jsonl` journal. An interrupted recording may lack the last action, the final result or the usage total. An event journal by itself does not mean a game finished. A launcher check makes no model calls and creates no trace.

These are raw files. They can include private cards, chat, prompts, local paths and tool output, including shell output for a fix. The helper's log reader excludes JSONL files. Keep these folders private and review and clean copies before sharing. The launcher does not upload traces.

To verify the capture with no paid model, build the server and run `scripts/check-launcher-traces.py` on Windows using the command in its header. It takes the installed `event_loop.py` from the version in the pin.

## Agents

A seat is run by fast-agent, and two agents are always offered: Haiku (`anthropic.claude-haiku-5-5`) and DeepSeek (`hf.deepseek-ai/DeepSeek-V4.1-Flash-1214:morph`, through Hugging Face). A seat's fast-agent has its own folder under `seats`, and does not load the plugins a person has installed for their own fast-agent. `%USERPROFILE%\.forge-seat\agents.json` adds agents, each a lobby name and a fast-agent model from any provider it supports, and can name the copilot chat's model and where each key comes from. The launcher only reads the file. [launcher/agents.md](../launcher/agents.md) describes it for an agent such as Claude Code or Codex, and the page has a prompt to give one. `play.ps1 -Agents` lists the agents with where each key comes from and says what is wrong with the file. A key that no file names is asked for on the page the first time, or in the launcher window with `-Typed`, and kept encrypted for that Windows user.

## Personal skills

A seat gets the skills in the package from its server: `forge-player`, `forge-drafter` and the others. A folder of your own adds to them. Make `%USERPROFILE%\.forge-seat\skills`, and in it one folder for each skill, with a `SKILL.md` in it:

```
%USERPROFILE%\.forge-seat\skills\
  our-cube\
    SKILL.md
    archetypes.md
```

`SKILL.md` starts with front matter that has a `name` and a `description`, and the rest is what the seat reads:

```markdown
---
name: our-cube
description: The archetypes of our house cube and the cards that are better in it than they look. Read before drafting this cube or building a deck from it.
---

# Our cube

Blue-red is spells, not artifacts. archetypes.md has the other pairs.
```

`name` is the folder's name, in lowercase letters, digits and hyphens. The description decides when a seat reads the skill. The seat is shown each skill's name and description and reads the ones that fit what it is about to do, so say there what the skill is about and when to read it. fast-agent shows the first 240 characters. Other files in the folder are served with the skill, and `SKILL.md` can send the seat to them.

When the folder has a skill, the launcher gives it to each seat's server as [`FORGE_SKILLS_DIR`](settings.md#personal-skills), lists the skill names on the choice page and again in its window at launch, and names them in the seat's opening task with the request to read each one whose description fits. The launcher does not make the folder. `play.ps1 -Agents` lists the skills it finds there and says why one is left out.

- A folder named like a bundled skill, such as `forge-player`, is left out. A bundled skill cannot be replaced.
- A skill whose `SKILL.md` is broken is left out, and the others are served.
- A link or junction to a folder elsewhere is not followed. Copy the files in.

Edits reach a running seat. The server watches the folder, and tells the seat when a skill is added or removed or a name or description changes. fast-agent then shows the model the new list on its next turn. A changed body is what the seat gets the next time it reads the skill. What it has already read stays in its conversation as it was. The helper and the copilot do not get these skills.

Added on 2026-12-25. The server's part is covered by its tests, and the built server was run on stdio with a folder: a client was told of a new skill and listed it. `play.ps1 -Agents` was run on a folder with two skills, a broken one and one named `forge-player`. No seat has been started with a personal skill, in a game or with `-CheckOnly`, so no model has been seen to read one. What fast-agent does with the list is read from its source at 0.11.5.

## Settings

`%USERPROFILE%\.forge-seat\launcher.json` keeps the last game and, optionally:

- `keys`: for each key the launcher has asked for, by its environment variable, `{"dpapi": "<path>"}`. `{"env": "<path of a .env file with that variable>"}` reads it from a file, here or in `agents.json`. A key set in the environment comes first. `anthropicKey` is the older name for the `ANTHROPIC_API_KEY` entry and is still read.
- `logs`: where the host, seat and usage logs and the seats' transcripts go. Default `C:\tools\forge-game\logs`.
