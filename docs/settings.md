# Settings

The environment variables the server reads for Forge and its bridge. [Events](events.md) has the ones for events and the HTTP endpoint.

The server starts the bridge on first use. Loading cards takes about 40 s. Each server process starts a bridge of its own on a free loopback port, with `--exit-with-parent`, and stops it on exit, so two agent sessions on one machine hold two seats. `forge_status` shows its URL as `bridge.url`.

- `FORGE_HOME`: the folder that holds Forge's `res/`. That is the extracted folder for a release download and `forge-gui` in a checkout.
- `FORGE_JAR`: the Forge `forge-gui-desktop-<version>-jar-with-dependencies.jar`. Default: the one in `FORGE_HOME`.
- `FORGE_BRIDGE_JAR`: the bridge jar. Default: the bundled one, recorded with its sha256 in `forgeAgentBridge` in `package.json`. For another Forge version, build the bridge against it as [its docs](https://github.com/olaservo/forge-agent-bridge/blob/main/docs/developing.md) describe. `forge_status` says when the bridge is older than the server needs.
- `FORGE_BRIDGE_URL`: a bridge you started yourself, as [its README](https://github.com/olaservo/forge-agent-bridge#run) describes, for example `http://127.0.0.1:36744`. The server starts one there only when nothing answers. Every server with the same URL drives the same seat.

The server refuses to start a bridge whose jar name says it is built for a different Forge version than the desktop jar, and names both. A snapshot of a version and its release count as the same version. `FORGE_ALLOW_VERSION_MISMATCH=1` starts the bridge anyway.

Auto-join is off unless `FORGE_AUTO_JOIN` is set to the host's `host:port`, for example `127.0.0.1:36743`. The server then starts the bridge at start-up, and the bridge takes the first Open slot of each lobby that appears there, with no tool call. `FORGE_AUTO_JOIN_NAME` is the seat name (default `Agent`). `FORGE_AUTO_JOIN_DECK` is the path of a `.dck` file, or the name of a deck in the profile's `constructed` or `network-events` folder. A relative path is read from `FORGE_HOME`, for example `res/quest/precons/Azorius Advance.dck`. With a deck the seat also readies. The variables apply only to a bridge this server starts. Leave it off when another player is joining.

`FORGE_AVATAR` gives the seat a lobby picture when it joins, with no tool call: an avatar index, or `random` for one from Forge's sheet that no other slot in the lobby shows. `forge_connect` sets it, and a seat that auto-joins is given it when its slot shows. `forge_status` and the answer to `forge_connect` name it as `avatarSet`, which tells the agent it has no portrait to choose. With `FORGE_AUTO_JOIN_DECK` the bridge readies the seat as it joins, so the picture can come after the ready flag. The launcher sets `random` for its Haiku seats.

`FORGE_SKILLS=0` stops the server serving its skills, for a client that has them as local files. `FORGE_HOSTING=0` and `FORGE_DECKS_READONLY=1` remove tools; see [Security](../README.md#security).
