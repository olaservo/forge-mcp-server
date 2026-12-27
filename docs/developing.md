# Developing

## From a clone

The `forgeAgentBridge` entry in `package.json` selects the bridge and Forge version for this checkout.

```
npm install
npm run fetch-bridge      # the bundled bridge jar, into bridge/
npm run build
npm start                 # stdio
npm run start:http        # Streamable HTTP on http://127.0.0.1:3080/mcp (FORGE_MCP_HOST, FORGE_MCP_PORT, FORGE_MCP_ALLOWED_HOSTS)
```

`node scripts/call.mjs <tool> '<json arguments>'` calls one tool on a server running over HTTP, and `node scripts/call.mjs --poll forge.your_move [cursor]` polls an event. `FORGE_MCP_URL` names the endpoint.

## Test

`npm test` runs an in-process MCP client against the server with a fake bridge, including a `subscriptions/listen` round trip. `test/events.test.ts` covers poll and push delivery. `test/webhooks.test.ts` covers webhook delivery, checks the signatures with the `standardwebhooks` package, and runs one subscription over real sockets behind a token. `test/fixtures.test.ts` checks every tool's output schema against real bridge payloads in `test/fixtures/`, then runs every tool over them. `test/decks.test.ts` covers the deck tools against a small Forge folder built in a temp directory: the card index, each text form, each site's parser over a trimmed recording of its real response in `test/fixtures/decks/`, and the folder and overwrite rules. `test/skills.test.ts` covers `FORGE_SKILLS_DIR` against folders in a temp directory, with a client on stdio and one over HTTP that are told when a skill is added. The fixtures are recorded by the bridge's own tests, which host a draft and a match in-process and write its responses to `target/agent-fixtures` in forge-agent-bridge. Copy them over after a bridge change.

## The launcher

`launcher/` is PowerShell 5.1 and is not built or covered by `npm test`. `scripts\check-launcher.ps1` parses its scripts and runs `play.ps1 -Agents` on the example file, and CI runs it on Windows. Its files are listed in `launcher/README.md`. To run it from a clone, after `npm run build` and `npm run fetch-bridge`:

```
powershell -NoProfile -ExecutionPolicy Bypass -File launcher\play.ps1 -PinRoot <folder with pin.json> -NoInstall -Port 36760
```

`-NoInstall` leaves the installed launcher and the desktop shortcuts alone, and the port keeps it clear of a game on 36743. Add `-Typed` for the typed questions. The game it starts is real, and its choices are saved as the last game in `%USERPROFILE%\.forge-seat\launcher.json`.

The page is `launcher/page.html`, one file with its styles and script. `page.ps1` reads it once at the start, so restart the launcher after a change. The page asks `state` once a second and posts the choice to `start`, which `Read-PageChoice` in `page.ps1` checks. To work on the look alone, serve a copy of the file as `index.html` next to a file named `state` that holds JSON in the shape `page.ps1` sends: `phase`, `log` and `info`. A copy opened this way picks its own colour of frame, and looks for the pictures as files named `tile/white`, `tile/blue` and so on.

## Status

Lobby, draft and full matches work end to end. The bridge's tests run a draft and a match against an in-process host, on 2026-11-21 a seat drafted a four-seat pod through this server over HTTP against the bridge's windowless `DraftHost`, built its deck with `forge_draft_deck` and was started into the match, and on 2026-11-11 the agent seat played three Constructed matches against a human host in the Forge desktop client on the same machine, woken by events. Not yet run across machines. Skills are first drafts.
