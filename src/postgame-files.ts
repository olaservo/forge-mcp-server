import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { review, validStamp } from "./postgame.js";

function gone(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0); // Existence check only. Leave active launchers alone.
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export async function runReview(mode: string, logs: string, stamps: string[], pid?: number) {
  if (!stamps.length || !stamps.every(validStamp) || (mode !== "review" && stamps.length !== 1)) {
    throw new Error("Expected launcher timestamps");
  }
  const dir = join(logs, "reviews");
  await mkdir(dir, { recursive: true });
  const messages: string[] = [];
  const marker = (stamp: string) => join(dir, stamp + ".pending");
  async function save(ids: string[], close: boolean) {
    const result = await review(logs, ids);
    const report = join(dir, ids.join("+") + ".md");
    const tmp = report + "." + randomUUID() + ".tmp";
    await writeFile(tmp, result.markdown, { flag: "wx" });
    try {
      await rename(tmp, report);
    } finally {
      await rm(tmp, { force: true });
    }
    if (close) await rm(marker(ids[0]), { force: true });
    messages.push(result.status + ". Review saved to " + report, ...result.waits, ...result.flags.slice(0, 3));
  }

  if (mode === "begin") {
    if (!pid || !Number.isSafeInteger(pid) || pid < 1) throw new Error("Missing launcher PID");
    await writeFile(marker(stamps[0]), String(pid), { flag: "wx" });
    // After a forced close there may have been no chance to run the launcher's finally block.
    for (const f of await readdir(dir, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith(".pending")) continue;
      const stamp = f.name.slice(0, -".pending".length);
      if (stamp === stamps[0] || !validStamp(stamp)) continue;
      try {
        if (gone(Number(await readFile(marker(stamp), "utf8")))) await save([stamp], true);
      } catch {
        messages.push("Could not review the previous game " + stamp + ". Will retry at the next launch.");
      }
    }
  } else if (mode === "finish" || mode === "review") {
    await save(stamps, mode === "finish");
  } else throw new Error("Unknown command");
  return messages;
}
