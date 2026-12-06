# forge-seat plugin

Draft and play Magic: The Gathering in a Forge online lobby, with Scryfall card and rules lookup. The plugin starts two MCP servers with `npx`, `forge` (`@olaservo/forge-mcp-server`) and `scryfall` (`@olaservo/scryfall-mcp-server`), at their latest versions.

It is laid out for two plugin formats that share `skills/`: [Agent Plugins](https://agent-plugins.org/) (`plugin.json`, `mcp.json`) and Claude Code (`.claude-plugin/plugin.json`, `.mcp.json`). Claude Code asks for the Forge folder at install. Other hosts read `FORGE_HOME` from the environment.

## Install

First install Node 24 or newer, Java and Forge, in the versions the server's [requirements](../README.md#requirements) name. The `forge-setup` skill covers what is particular to the plugin and links there for the rest.

Claude Code: `/plugin marketplace add olaservo/forge-mcp-server`, then `/plugin install forge-seat@forge-mcp-server`. Add `mcp-events@forge-mcp-server` to have the agent woken on its turn.

## First game

Run `/mcp` and check that `forge` and `scryfall` are connected. Then ask the agent:

- "Check my Forge setup." It calls `forge_status`. The first call takes about 40 s while Forge loads its cards.
- "Host a Forge game with one AI seat and play it." This needs no second player. To play a person, ask it to host a game, or to join their lobby at its `host:port`.

## Skills

`skills/` holds only skills that no server serves. The forge server serves its own skills (forge-player, forge-drafter and the others) over MCP, so they are not copied here. A host that should read them as local files instead can get them from the server's repo and set `FORGE_SKILLS=0` on the server, which stops it serving them.
