import { runReview } from "./postgame-files.js";

const [mode, logs, ...args] = process.argv.slice(2);
try {
  const pid = mode === "begin" ? Number(args.pop()) : undefined;
  for (const line of await runReview(mode, logs, args, pid)) console.log(line);
} catch {
  console.error("Could not write the game review. Check the logs folder and launcher timestamp.");
  process.exitCode = 1;
}
