import { DeckLibrary, forgeDirs } from "./decks/library.js";

// The launcher only needs the local IDs, never the contents of a player's deck.
// Forge validates legality in the lobby. Skip lists too small for Constructed.
const library = new DeckLibrary(forgeDirs({ ...process.env, FORGE_HOME: process.argv[2] }));
const ids: string[] = [];
for (const folder of ["constructed", "precons"]) {
  const { decks } = await library.list({ folder, limit: Number.MAX_SAFE_INTEGER });
  for (const deck of decks) {
    if (deck.main >= 60 && !deck.commander.length) ids.push(deck.id);
  }
}
process.stdout.write(JSON.stringify({ ids }));
