// forge-mcp-server copilot-chat [--variant <two-player draft>]: a private chat in this console with a copilot
// for the player a host on this PC watches. It reads the same view as `forge-mcp-server copilot`. Needs ANTHROPIC_API_KEY.
import { createInterface } from "node:readline";
import { watchSeat } from "./copilot.js";
import { readSession } from "./copilot-client.js";
import { CopilotChat, haiku } from "./copilot-chat.js";
import { draftRules } from "./draft-rules.js";
import { SeatMemory } from "./view.js";

const i = process.argv.indexOf("--variant");
const variant = i > 0 ? process.argv[i + 1] : undefined;

let kept: { token: string; memory: SeatMemory } | undefined;
const view = async () => {
  const access = readSession();
  if (kept?.token !== access.token) kept = { token: access.token, memory: new SeatMemory() };
  return watchSeat(access, kept.memory);
};
const chat = new CopilotChat(view, haiku(), variant ? draftRules(variant) : undefined);

console.log(
  "\nAsk the copilot about your picks, your deck or the game. Only you see this window.\n" +
    "  /pick   what to pick or do now\n" +
    "  /build  a deck from your pool\n" +
    "  /view   what the copilot sees, without asking the model\n" +
    "Each question is a call to the model, paid by the key. Close the window to stop the game.",
);
const rl = createInterface({ input: process.stdin, output: process.stdout });
let open = true;
rl.on("close", () => (open = false));
rl.setPrompt("\nYou > ");
rl.prompt();
for await (const line of rl) {
  const reply = await chat.answer(line);
  if (reply) console.log(`\nCopilot > ${reply}`);
  if (open) rl.prompt();
}
