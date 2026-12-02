import process from 'node:process';
import console from 'node:console';
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { URL, fileURLToPath, pathToFileURL } from "node:url";

const root = process.env.FORGE_SERVER_ROOT ?? fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(path.resolve(root, "package.json"));
const { PNG } = require("pngjs");
const { avatarTiles, AVATARS_PER_PAGE } = await import(pathToFileURL(path.resolve(root, "dist/avatars.js")));

const skin = path.join(process.env.FORGE_HOME, "res", "skins", "default", "sprite_avatars.png");
const sheet = PNG.sync.read(await readFile(skin));
const wizard = PNG.sync.read(await readFile(new URL("./lobster-wizard.png", import.meta.url)));
const index = avatarTiles(sheet).findIndex(({ x, y }) => {
  const tile = new PNG({ width: wizard.width, height: wizard.height });
  PNG.bitblt(sheet, tile, x, y, wizard.width, wizard.height, 0, 0);
  return tile.data.equals(wizard.data);
});
const args = process.argv.slice(2);
if (args.length && !(args.length === 2 && args[0] === "--write-sheet")) {
  throw new Error("Usage: portrait.mjs [--write-sheet NEW_FILE.png]");
}
if (index >= 0) {
  console.log(index, Math.floor(index / AVATARS_PER_PAGE));
} else if (args.length) {
  // A new row keeps every existing tile and its Forge index intact.
  const row = Math.ceil(sheet.height / wizard.height) * wizard.height;
  const output = new PNG({ width: sheet.width, height: row + wizard.height });
  output.data.fill(0);
  PNG.bitblt(sheet, output, 0, 0, sheet.width, sheet.height, 0, 0);
  PNG.bitblt(wizard, output, 0, 0, wizard.width, wizard.height, 0, row);
  await writeFile(args[1], PNG.sync.write(output), { flag: "wx" });
  console.log("Wrote the avatar sheet with the lobster wizard to", args[1]);
} else {
  throw new Error("Wizard missing from the Forge skin. See the plugin README to prepare a sheet with --write-sheet.");
}