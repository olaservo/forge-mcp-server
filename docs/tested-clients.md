# Clients tested with Forge's events

MCP clients that have subscribed to `forge.your_move` or `forge.chat` on this server, as of 2026-12-05. The server offers push, poll and webhook delivery ([Events](events.md)). For which clients support Events in general, see the official [extension support matrix](https://modelcontextprotocol.io/extensions/client-matrix). The [MCP Events Test Kitchen](https://github.com/olaservo/mcp-events-test-kitchen/blob/main/tested-clients.md) keeps the same list for its push and poll server.

"n/a" means that build does not support the mode. "Model" means a model played the seat. "Scripted" means a script made the calls, with no model. All runs were on one machine against Forge 2.0.16, with a human or agent host.

| Client | Build | Push | Poll | Webhook | Seat | Result |
| --- | --- | :-: | :-: | :-: | --- | --- |
| [Claude Code](https://claude.com/claude-code) with the [`mcp-events` mod](claude-code.md) | 2.1.322. The mod polls the server's HTTP port | n/a | yes | n/a | Model (Claude Fable 5.2) | Constructed games against a human host, 2026-11-11 to 13. Events were polled within 2 s and started the seat's turns with nobody typing |
| Claude Code with the mod, through [mcp-mailbox](https://github.com/olaservo/mcp-mailbox) | Mod 0.4.0 with `mailboxEncrypt`, server 0.5.1 | n/a | yes | yes | Model (Claude) | The server delivers by webhook to the mailbox and the mod polls its reader. Games on 2026-11-25 to 27 with encrypted payloads: each event was decrypted once, and every delivery succeeded on the first attempt |
| [fast-agent](https://fast-agent.ai/) | Poll branch on 0.10.54 ([#1076](https://github.com/evalstate/fast-agent/pull/1076)) | n/a | yes | n/a | Model (GLM-5.3-Flash) | 2026-11-12 and 13: a game from the driver script, which the seat won, and a game in the interactive terminal, where wakes started all but the first turn. Events were polled within about 1 s |
| fast-agent | Events branch before 0.10.72, local at `b2e36e7e2` | yes | yes | n/a | Model (GLM-5.3-Flash), driver script | 2026-11-26: a push game stopped on game over. A poll game with `every: 10s` got every event, at least 10 s apart. `once: true` on `forge.chat` closed the stream after the first chat event |
| fast-agent | 0.10.79 from PyPI, over stdio, set up as [fast-agent](fast-agent.md) describes | yes | not tested | n/a | Model (GLM-5.3-Flash on Baseten) | 2026-12-05: two games against the host's AI seat, one from fast-agent's driver script and one in the interactive prompt. Push events started the seat's turns in both. The interactive prompt paused wake-ups after 20 wake turns in a row until a line was typed |
| [fast-body](https://github.com/olaservo/fast-body) on a Reachy Mini | fast-agent push branch, server 0.5.2 over HTTP through a reverse SSH tunnel | yes | not tested | n/a | Model (GLM-5.3-Flash on Baseten) | 2026-11-27: a full game against a Claude Code seat, every turn started by a push event and no `forge_wait` call. It conceded |
| [ChatGPT](https://developers.openai.com/plugins/build/mcp-events) | Web app, Work chat, through the [sign-in Worker](sign-in-proxy.md) | n/a | n/a | yes | Model (ChatGPT) | Games on 2026-11-11 and 12. Every delivery was answered 200 and subscriptions were renewed. After the first game, the seat stopped acting on events after about five minutes and needed typed messages. Parked since 2026-11-21 |
| [Hermes Agent](https://github.com/olaservo/hermes-agent/tree/feat/mcp-events-push-poll) | Fork branch ([olaservo/hermes-agent#1](https://github.com/olaservo/hermes-agent/pull/1)), game build `183c9a34` | yes | yes | not tested | Model (GPT-6.2 Sol through Nous) | 2026-12-01: one game against a human host. A priority event woke the idle seat and it acted on that prompt. The host conceded and the game-over event arrived. Poll was checked against a fixture event log, outside a match |
| [OpenClaw](https://github.com/openclaw/openclaw) | Push branch on a fork ([olaservo/openclaw#1](https://github.com/olaservo/openclaw/pull/1)), built on the polling PR [#198365](https://github.com/openclaw/openclaw/pull/198365) | yes | not tested | not tested | Model (Claude Haiku 5.5) | 2026-12-01: joined a lobby, set its portrait, opened both streams and received a lobby `forge.your_move`. No game yet |
| [Mastra](https://mastra.ai/) | `@mastra/mcp` 2.12.0-alpha.2, stdio | yes | yes | not tested | Scripted client | 2026-12-01: listed both events. Poll and push subscriptions to `forge.your_move` opened and closed at their deadline. The seat was idle, so no event was delivered |

## Not tried here

- opencode supports push only. A game was planned on 2026-11-23 and has not been played.
- Released Hermes Agent supports webhook only. A runbook for it is written and has not been run.
- OpenClaw's released Events plugin is webhook only.
- Postman CLI and Postman's Agent Mode.
