# forge-mcp-server

MCP server that gives an agent a seat in a [Forge](https://github.com/Card-Forge/forge) network draft or match. It talks to a headless Forge client (the agent bridge, [forge-agent-bridge](https://github.com/olaservo/forge-agent-bridge)) over a loopback HTTP API and exposes the seat as MCP tools, resources and skills. Protocol revision 2026-07-28, TypeScript SDK v2.

This project is independent. It is not affiliated with, endorsed by or sponsored by Card-Forge, Wizards of the Coast or Hasbro. Magic: The Gathering is a trademark of Wizards of the Coast LLC. The card names and card text in the test fixtures were recorded from Forge and belong to Wizards of the Coast.

## Requirements

- **Forge.** Install the [Forge 2.0.16 desktop release](https://github.com/Card-Forge/forge/releases/tag/forge-2.0.16) as its own instructions describe: extract the archive into a new folder. Forge needs Java 17 or newer. The server drives a headless Forge client, the agent bridge from [forge-agent-bridge](https://github.com/olaservo/forge-agent-bridge) (GPL-3.0), which runs beside the Forge desktop jar and is built against one Forge version. Server 0.7.0 bundles [bridge 0.1.12](https://github.com/olaservo/forge-agent-bridge/releases/tag/v0.1.12) for Forge 2.0.16. For the 2.0.17 snapshot see [Prerelease](#prerelease).
- **A Forge host.** Someone hosts an online lobby in a Forge desktop client on the same Forge version, and the agent joins it as an ordinary remote player. Without one, `forge_host` starts a host with no window on the server's machine; see [Hosting](#hosting).
- **Node 24 or newer**, and an MCP client that speaks protocol revision 2026-07-28. The skills are served through the MCP skills extension, so a client without it will not load them by itself.

## Run

The [forge-seat plugin](plugin/README.md) starts this server and the Scryfall server, and its README says how to install it.

Without the plugin, start the server from npm with `FORGE_HOME` set, for example in a `.mcp.json`:

```json
{
  "mcpServers": {
    "forge": {
      "command": "npx",
      "args": ["-y", "@olaservo/forge-mcp-server"],
      "env": { "FORGE_HOME": "C:/tools/forge-2.0.16" }
    }
  }
}
```

Claude Code 2.1.332 on Windows starts `npx` as it is. An older version may need `"command": "cmd"` with `"/c", "npx"` in front of the arguments. To have the agent woken on its turn in Claude Code, install the `mcp-events` mod as [Claude Code](docs/claude-code.md) describes. Without it the agent waits with `forge_wait`. [Settings](docs/settings.md) has the other variables.

### Prerelease

For Forge 2.0.17 snapshots, use `@olaservo/forge-mcp-server@next`. [0.7.0-rc.27](https://github.com/olaservo/forge-mcp-server/releases/tag/v0.7.0-rc.27) bundles [bridge 0.1.12-rc.12](https://github.com/olaservo/forge-agent-bridge/releases/tag/v0.1.12-rc.12) and was tested on 2.0.17-SNAPSHOT-12.25. Keep every player on the same Forge build. See the [release notes](https://github.com/olaservo/forge-mcp-server/releases) for the tested versions.

## Hosting

The [Windows launcher](docs/launcher.md) offers **Constructed** for existing decks and **Draft** for picking cards. For Constructed, choose your deck in the Forge lobby before pressing **Ready**. With MCP, call `forge_host` without an event, then have each seat join, set its deck with `forge_lobby_deck` and call `forge_lobby_ready`.

`forge_host` starts a Forge host with no window on the server's machine, and `forge_host_stop` ends it. The agent takes a seat with `forge_connect`, and other players join from a Forge desktop or mobile client at one of the addresses the tool returns. It hosts Constructed and Limited matches, seats for Forge's AI, booster drafts and sealed events, two-player drafts, and a read-only copilot view of a person's seat. Every player needs the host's Forge build, which the host names in chat to each player who joins. [Hosting](docs/hosting.md) has every option.

`launcher/` is an example: the Windows setup we use at home to host a draft from a menu or a page, with no MCP client to set up. [Launcher](docs/launcher.md) describes it.

## More

- [Hosting](docs/hosting.md): `forge_host`, events, two-player drafts and the copilot.
- [Settings](docs/settings.md): `FORGE_HOME` and the other variables for Forge and the bridge, and `FORGE_SKILLS_DIR` for skills of your own.
- [Playing](docs/playing.md): what the game tools return, what is sent once, and the arguments that save calls.
- [Decks](docs/decks.md): the deck tools, the folders they read, and the deck sites `forge_deck_save` can fetch from and `forge_deck_search` can search.
- [Events](docs/events.md): `forge.your_move` and `forge.chat` over MCP Events, by poll or webhook, and the settings for both.
- [Claude Code](docs/claude-code.md): the `mcp-events` mod that starts a turn when an event fires.
- [fast-agent](docs/fast-agent.md): a seat on fast-agent, which takes the events by push and needs a config file.
- [ChatGPT](docs/chatgpt.md): connecting ChatGPT, which takes events by webhook and signs in with OAuth.
- [Tested clients](docs/tested-clients.md): the MCP clients that have taken Forge's events, by build and delivery mode, with the result.
- [Launcher](docs/launcher.md), an example: how we host a draft or send an agent's seat from a Windows PC, with every PC on the Forge build one pin file names.
- [Sign-in proxy](docs/sign-in-proxy.md): the Cloudflare Worker in `worker/` that puts the server behind Google sign-in.
- [Developing](docs/developing.md): running from a clone, the tests and what has been run.

## Security

The HTTP endpoint has no authentication unless `FORGE_MCP_TOKEN` is set. It binds to `127.0.0.1` by default. Without a token, do not set `FORGE_MCP_HOST` to an address reachable from outside a network you trust: anyone who can reach the port can act as the seat. With a token, anyone who holds it can act as the seat, and the token is the only credential, so serve it over HTTPS only. The same holds for `FORGE_MCP_PROXY_TOKEN`, and its holder can also name any principal, so only the Worker should have it.

Whoever can call the tools can also read the deck files in Forge's folders and, through `forge_deck_save`, write `.dck` files into them and make the server fetch from the deck sites listed in [Decks](docs/decks.md#sites). `forge_deck_search` makes it send search requests to three of those sites. File names are stripped of path characters and deck ids are confined to their folder. `FORGE_DECKS_READONLY=1` removes both tools.

Whoever can call the tools can also start a Forge host with `forge_host`. It listens on every network interface of the server's machine with no password, so anyone who can reach that port can take a seat in the lobby. `FORGE_HOSTING=0` removes it.

With [`FORGE_SKILLS_DIR`](docs/settings.md#personal-skills) set, whoever can reach the server can read the files of the skills in that folder, and the agent reads them as guidance. Name a folder whose files you wrote or have read. The server follows no link out of it.

## License

MIT. Copyright (c) 2026 Carbon-Based Content LLC. See [LICENSE](LICENSE).
