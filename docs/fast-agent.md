# fast-agent

[fast-agent](https://fast-agent.ai/) has an MCP Events client, so the server wakes the seat with no mod. A seat is a folder with a config file. Run on fast-agent 0.10.79 on Windows on 2026-12-05, with the server at 0.6.1.

## Install

In an empty seat folder:

```
npm install --prefix . @olaservo/forge-mcp-server @olaservo/scryfall-mcp-server
uv tool install -U fast-agent-mcp
```

fast-agent gives a stdio server 10 s to start and has no setting for it. `npx -y` took longer than that on the test machine, so the servers are installed once and started with `node`. A new server release reaches the seat when the install is run again.

## Config

`fastagent.config.yaml` in the seat folder, with the paths written out in full:

```yaml
default_model: <model>

mcp:
  servers:
    forge:
      command: node
      args: ["<seat folder>/node_modules/@olaservo/forge-mcp-server/dist/index.js"]
      protocol_mode: modern
      env:
        FORGE_HOME: "<Forge folder>"
      events:
        - name: forge.your_move
          wake: true
        - name: forge.chat
          wake: true
    scryfall:
      command: node
      args: ["<seat folder>/node_modules/@olaservo/scryfall-mcp-server/dist/index.js"]
```

`FORGE_HOME` is the only variable the forge server needs. [Settings](settings.md) has the others. `wake: true` starts a turn when the event arrives while the prompt is idle. fast-agent takes both events by push.

## Skills

fast-agent 0.11.5 lists a server's skills to the model, which reads one with `read_mcp_skill` when its description fits. Observed on 2026-12-25 in a launcher seat on DeepSeek V4.1 Flash, which read a personal skill that way. To keep a skill in the seat folder, fast-agent also lists the forge server as a skills registry and copies a skill into `.fast-agent/skills` in the seat folder on request, after checking the files against the server's digests. In the prompt, once per seat folder:

```
/skills available --registry forge
/skills add forge-player --registry mcp://forge
/skills add forge-deck --registry mcp://forge
```

## Play

```
fast-agent go -c fastagent.config.yaml --servers forge,scryfall
```

Ask it to host a game with one AI seat and play it, or to join a lobby at its `host:port`. After it readies it ends its turn, and each `forge.your_move` starts the next one.

fast-agent pauses wake-ups after 20 wake turns in a row and starts them again when a person types a turn. It has no setting for this. The prompt then shows `wake paused` and the seat does not act, so in a long game type a line now and then.

## Without a person

fast-agent's `examples/mcp/events/event_loop.py` plays a seat from a script with the same config. It reads the skill from the server with `--skill`, so nothing is installed:

```
python event_loop.py --config fastagent.config.yaml --server forge \
  --skill "skill://forge/forge-player/SKILL.md" --stop-on kind=game_over \
  --start "Host a Forge game with one AI seat with forge_host on port 36751. Then join it at 127.0.0.1:36751 as FastAgent. Pick a deck and an avatar, then ready up." \
  --finish "Leave the lobby with forge_disconnect, then stop the host with forge_host_stop."
```

Events that arrive while a turn runs join that turn.
