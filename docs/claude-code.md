# Claude Code

`claude mcp add forge -- node <path>/dist/index.js` adds the server over stdio. The tools work with that alone, and the agent waits with `forge_wait`.

## Waking the agent on its turn

Claude Code 2.1.322 has no MCP Events client, so the `mcp-events` mod in `claude-code-mod/mcp-events` polls `events/poll` and starts a turn when `forge.your_move` fires. It has been run on Claude Code 2.1.322.

Set `FORGE_MCP_PORT` for the server. With it set, the stdio server also serves `/mcp` over HTTP on that port, sharing the same event log, and the mod polls there.

The mod starts a turn only for the session's own server. `forge_status` returns `events.source`, the prefix of the event ids this server process emits, and `events.http`, whether the process serves `/mcp` over HTTP. The mod reads both from the result of each `forge_status` call. It drops an event whose id does not start with that prefix, and it drops every event until `forge_status` has been called. A truncated poll means the server may have restarted, so the prefix is read again from the next `forge_status` call.

Once `events.http` is true, the mod tells the agent in its system prompt to end its turn when the seat has nothing to do, and it refuses a `forge_wait` call with the same advice. The refusal is what reaches an agent on a session's first turn: the system prompt of that turn is written before `forge_status` has been called. A seat that got its instructions 22 seconds after its session started played 13 turns inside one turn with 21 `forge_wait` calls on 2026-11-24, and no event started a turn.

## Several sessions on one machine

The first server gets `FORGE_MCP_PORT`. Each later one binds a free port on `127.0.0.1`. Every server reports its address as `events.url` in `forge_status` and writes it to a registry, one file per process: `~/.forge-seat/servers/<pid>.json`, or the directory in `FORGE_MCP_REGISTRY`. The file has `url`, `source`, `pid`, `startedAt` and `token`, and `forge_status` gives its path as `events.registry`. The server deletes it on exit, and each server deletes the files of processes that have ended when it starts.

Each process makes up a token for its own life and writes it to its registry file as `token`. With `FORGE_MCP_TOKEN` set, every endpoint needs that token or the process's own. Without it, the server at `FORGE_MCP_PORT` has no authentication, as before, and a server on a free port needs its own token. A port the configuration did not name is never open without one. Webhook subscriptions are offered to a caller that sends a token, so a client on the same machine can subscribe with the one in the file. The server creates the file with mode 600 and a directory it makes with mode 700, so on Linux and macOS only the user can read them. On Windows Node applies only the read-only bit of a mode, so there the file has the access list it inherits from its folder. Under the user's profile that list names the user, SYSTEM and Administrators by default. A folder named in `FORGE_MCP_REGISTRY` needs a list as narrow.

The mod polls one URL and sends no token, so on its own it reaches only the server at that URL. A session whose server reports another `events.url` keeps `forge_wait`. To wake every session, run a reader that subscribes to each server in the registry and serves all their events at one address ([mcp-mailbox](https://github.com/olaservo/mcp-mailbox) has one), point the mod's `url` at it and turn `relay` on. The mod still starts a turn only for the session's own events.

`FORGE_MCP_SUBSCRIPTIONS` is read only by the server that got `FORGE_MCP_PORT`. A server on a free port keeps its subscriptions in memory.

## Through a mailbox, with no reader

With `mailboxUrl` and `mailboxKey` set, the mod does the reader's work itself and nothing else has to run. Once `forge_status` has been called, the mod reads the server's token from the registry file named in `events.registry`, creates a hook in the mailbox, and subscribes the session's own server by webhook with that hook as the callback. It refreshes the subscription every minute. It keeps one waiting request open to the mailbox, checks each delivery's Standard Webhooks signature and age, refuses one signed more than five minutes before the session made its hook, drops repeats, orders what arrived together, and starts a turn as for a polled event. The signing secret is made in the session and the mailbox never has it. `url` and `relay` are not used.

With `mailboxEncrypt` on as well, the mailbox holds ciphertext. The mod makes an X25519 key pair in the session, sends the public key as `delivery.encryption` at every subscribe, and opens each delivery after it has checked the signature. This is the client side of [payload encryption](events.md#payload-encryption), which SEP-3415 does not define.

- The mod calls `events/list` first and subscribes only when every event it wants lists `hpke-x25519-sha256-aes128gcm`. A server without the field would take the subscription and deliver in the clear, so against one the session is not subscribed and `/mcp-events` says why. That needs forge-mcp-server 0.4.0 or later.
- When the subscribe result does not name the scheme, the mod unsubscribes.
- A delivery in the clear is skipped while the option is on, and a sealed one while it is off. `/mcp-events` gives the count and the reason for the last one.
- Turned off again, the mod unsubscribes before it subscribes in the clear, since the server refuses a refresh that drops the key.
- A hooks module has `crypto.subtle.digest` and no other WebCrypto, so `hooks/crypto.ts` does X25519, HKDF and AES-128-GCM in plain JavaScript. It is checked against the CFRG test vector and against `src/hpke.ts`, in `test/mod-crypto.test.ts` and in the mod's own tests. It does not run in constant time.
- The private key is kept in the session's state beside the signing secret.

When the session ends the mod unsubscribes and removes its hook. A session that is killed leaves the hook, and a mailbox with hook limits removes it after a day without a fetch.

After a `/mcp` reconnect the server is a new process. The session is woken again once `forge_status` has been called.

## Options

Claude Code reads a mod's options from user settings, a `--settings` file or managed settings. An option set in a project's `.claude/settings.json` does not reach the mod. Seen on Claude Code 2.1.332.

- `url`: the endpoint to poll. Default `http://127.0.0.1:3080/mcp`.
- `server`: the server's name in `/mcp`. For a server a plugin attaches, the name the plugin gives it: `forge` for `plugin:forge-seat:forge`. Default `forge`.
- `events`: event names to follow, separated by commas. Default: every event the server lists with poll delivery, or with webhook delivery when a mailbox is set.
- `superseded`: event names dropped when the agent has called a state tool since the event. The first poll of each after the mod loads sends no cursor, so the server sends the ask pending then, however long it has waited. Default `forge.your_move`.
- `stateTools`: the tools whose results show the server's state. A name written `tool:kind` counts only for events whose data has that `kind`, so a lobby tool drops a held lobby event and not a game prompt. Default `forge_status,forge_connect,forge_wait,forge_game_state,forge_game_act,forge_game_decide,forge_lobby_ready:lobby,forge_lobby_deck:lobby,forge_lobby_name:lobby,forge_lobby_avatar:lobby,forge_draft_pick,forge_draft_pack:draft_pick,forge_draft_move,forge_draft_table:draft_move,forge_draft_pool:deck,forge_draft_deck:deck`.
- `waitTools`: the tools the agent is told not to call, and that are refused while the session is woken by events. Default `forge_wait`.
- `ownOnly`: start turns only for the session's own server, as above. Default on. The prefix is kept in the session's state, so a `/reload-plugins` keeps it until the status tool reports another. Turned off, every event at the URL starts a turn and the system prompt note is added as soon as the mod is polling.
- `statusTool`: the tool whose result has `events.source`, `events.http` and `events.url`. Default `forge_status`.
- `relay`: the endpoint is a reader that relays every server's events, so the session is woken whatever `events.url` its server reports. Default off.
- `mailboxUrl`, `mailboxKey`: the base URL and bearer key of an [mcp-mailbox](https://github.com/olaservo/mcp-mailbox). With both set the mod takes webhook delivery through the mailbox, as above. The key is kept in secure storage. Default: not set.
- `mailboxEncrypt`: with mailbox delivery, have the server encrypt each event's data to a key the session makes, as above. Default off.
- `serverToken`: the server's bearer token, for mailbox delivery from a server whose `forge_status` names no registry file. Default: not set.

## Installing the mod

Install the mod for sessions started in a folder with `claude plugin marketplace add <path to this repo> --scope project` and `claude plugin install mcp-events@forge-mcp-server --scope project`, run from that folder; a folder marketplace is read in place, so edits here take effect on `/reload-plugins`. For one session, `claude --plugin-dir <path>/claude-code-mod/mcp-events`. Its test runs with `claude plugin test`.

With `ownOnly` off, do not install it at user scope: every session would poll the one HTTP port, and a second session would be woken by the first one's game.
