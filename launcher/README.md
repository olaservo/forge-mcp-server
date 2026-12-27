# launcher

An example, kept apart from the server in `src/`: the Windows scripts we use at home to host a Constructed game or draft in Forge or send an agent's seat to one. Nothing in the server needs them. [docs/launcher.md](../docs/launcher.md) says how they work.

- `Forge game.cmd`, `bootstrap.ps1`: install the server version a pin file names and start its `play.ps1`.
- `play.ps1`: asks what to play, then starts the host and the seats.
- `page.ps1`, `page.html`, `qr.js`: the page in the browser that asks what to play, served on this PC only. For a draft on a web page it shows that page's address as a QR code, which `qr.js` draws. The frame's texture comes from PNG files in `launcher-tiles` in the pin folder, which are not part of this package.
- `move.ps1`: moves the pin to a newer Forge build.
- `pin.psm1`: reads the pin and installs what it names.
- `seat.py` starts fast-agent for a seat or the helper and records a live trace. See [Saving and reading traces](../docs/launcher.md#saving-and-reading-traces).
- `fixer.ps1` starts a fixing agent for each report and keeps its trace with the report.
- `agents.md`, `agents.example.json`: how an agent on the PC adds models to the ones the launcher offers.

The folder ships in the npm package under this name, because `bootstrap.ps1` on each PC looks for `launcher\play.ps1` in the version it installs.
