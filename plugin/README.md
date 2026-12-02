# forge-seat plugin

Draft and play Magic: The Gathering in a Forge online lobby, with Scryfall card and rules lookup. The plugin starts two MCP servers with `npx`, `forge` (`@olaservo/forge-mcp-server`) and `scryfall` (`@olaservo/scryfall-mcp-server`), at their latest versions.

It is laid out for two plugin formats that share `skills/`: [Agent Plugins](https://agent-plugins.org/) (`plugin.json`, `mcp.json`) and Claude Code (`.claude-plugin/plugin.json`, `.mcp.json`). Claude Code asks for the Forge folder at install. Other hosts read `FORGE_HOME` from the environment.

## Install

Claude Code: `/plugin marketplace add olaservo/forge-mcp-server`, then `/plugin install forge-seat@forge-mcp-server`. Add `mcp-events@forge-mcp-server` to have the agent woken on its turn.

You need Java and Forge, as the server's [requirements](../README.md#requirements) describe. The `forge-setup` skill covers what is particular to the plugin and links there for the rest.

## Skills

`skills/` holds only skills that no server serves. The forge server serves its own skills (forge-player, forge-drafter and the others) over MCP, so they are not copied here. A host that should read them as local files instead can get them from the server's repo and set `FORGE_SKILLS=0` on the server, which stops it serving them.

## OpenClaw push seat (Windows)

From a built checkout of this repository, run `python plugin/openclaw/seat.py`. Set `OPENCLAW_ROOT` to the built push-capable OpenClaw checkout, `FORGE_HOME` to the Forge installation, `SCRYFALL_ENTRY` to the local Scryfall server JavaScript entry and `ANTHROPIC_API_KEY` for Haiku. Forge uses its usual Java and bridge settings. The seat defaults to 127.0.0.1:36743. Set `FORGE_LOBBY` to use another host:port.

The seat reads the plugin's standing instructions and finds the packaged lobster wizard by matching its pixels in the default skin. If the wizard is missing, run `node plugin/openclaw/portrait.mjs --write-sheet wizard-sheet.png`. This writes a new sheet with the wizard appended and preserves existing avatar indices. Back up `res/skins/default/sprite_avatars.png` and use the generated sheet there on each machine that should display the wizard. The launcher prints the missing-portrait error before starting any services. It uses the repository's forge-player skill, starts a private Forge HTTP server, and subscribes the seat to moves and chat. Session data stays under `~/.forge-seat/openclaw`.

Use `--check` for a preflight without a model call, or `--lobby-check` for a live Haiku join that leaves the seat unready and exits after reporting its portrait.

When running from an installed copy of the plugin, set `FORGE_SERVER_ROOT` to the built Forge MCP server checkout so the launcher can load its server and player skill.
