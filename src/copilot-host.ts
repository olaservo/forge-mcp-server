import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { z } from "zod";
import { Bridge } from "./bridge.js";
import { copilotView } from "./copilot.js";
import { publishViews, type Snapshot } from "./copilot-server.js";
import { draftRules } from "./draft-rules.js";
import { bridgeJar, forgeJar, SETUP_HINT } from "./forge-paths.js";
import { DRAFT_VARIANTS, LobbyHost, TABLE_VARIANTS, type EventSettings } from "./host.js";
import { exitOn } from "./transports/shutdown.js";

type View = Record<string, unknown>;
const idle = { phase: "idle", message: "The requested screen is not active." };

/** Keep the host's entire match outside the model's control. No seat selector comes from a tool. */
export function viewsFor(seat: string, variant: EventSettings["variant"], match: () => Promise<View>, editor?: () => Promise<View>): Snapshot {
  const cards = new Map<string, string>();
  const rules = variant ? { format: variant, draftRules: draftRules(variant) } : {};
  let pending = false;
  return async (kind) => {
    if (pending) throw new Error("Another view is being read");
    pending = true;
    try {
      const current = await match();
      if (current.seat !== seat) throw new Error("No watched seat");
      if (current.watching) {
        for (const [name, text] of Object.entries((current.cardText ?? {}) as Record<string, string>)) cards.set(name, text);
        return kind === "view" ? { ...current, phase: "match", cardText: Object.fromEntries(cards) } : idle;
      }
      if (kind === "view") return idle;
      if (current.table) {
        const table = current.table as View;
        if (kind !== "draft" || table.you !== seat || table.variant !== variant) return idle;
        return { ...table, phase: "table" };
      }
      if (!editor || (kind === "draft" && variant && (TABLE_VARIANTS as readonly string[]).includes(variant))) return idle;
      const view = await editor();
      return view.phase === kind ? { ...view, ...rules } : idle;
    } finally {
      pending = false;
    }
  };
}

/** The desktop agent reads a single line per question. Do not reuse a late reply as the next snapshot. */
function openDesktop() {
  const jar = forgeJar();
  const reader = bridgeJar();
  if (!jar || !reader) throw new Error(SETUP_HINT);
  const child = spawn("java", [
    "-Xmx4096m", "-Dfile.encoding=UTF-8", "-Dio.netty.tryReflectionSetAccessible=true",
    "-javaagent:" + resolve(reader), "-jar", resolve(jar),
  ], { cwd: process.env.FORGE_HOME, stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout });
  let pending: ((line?: string) => void) | undefined;
  let closed = false;
  const close = () => { closed = true; pending?.(); };
  lines.on("line", (line) => pending?.(line));
  lines.once("close", close);
  child.once("error", close);
  child.stdin.once("error", close);
  const ready = new Promise<void>((accept, reject) => {
    const fail = () => reject(new Error("The desktop reader did not start. Set FORGE_BRIDGE_JAR to a build with DesktopCopilot."));
    const timer = setTimeout(fail, 15000);
    lines.once("close", () => { clearTimeout(timer); fail(); });
    lines.once("line", line => {
      clearTimeout(timer);
      if (line === "COPILOT_EDITOR_READY") accept();
      else fail();
    });
  });
  return {
    ready,
    read: () => new Promise<View>((accept, reject) => {
      if (closed || pending) return reject(new Error("Desktop is unavailable"));
      const timer = setTimeout(() => reject(new Error("Desktop did not reply")), 6000);
      pending = (line) => {
        clearTimeout(timer);
        pending = undefined;
        try {
          const data = JSON.parse(line ?? "") as View;
          if (data.phase === "error") throw new Error("Editor is unavailable");
          accept(data);
        } catch (e) { reject(e); }
      };
      child.stdin.write("view\n");
    }),
    close: () => {
      child.stdin.end();
      lines.close();
      child.stdout.destroy();
      child.unref();
    },
  };
}

export async function startCopilotHost(argv: string[]): Promise<void> {
  if (process.env.FORGE_HOSTING === "0") throw new Error("Hosting is disabled");
  const { values } = parseArgs({ args: argv, options: {
    seat: { type: "string" }, port: { type: "string", default: "36743" },
    cube: { type: "string" }, variant: { type: "string" }, desktop: { type: "boolean" },
  } });
  const seat = z.string().trim().min(1).parse(values.seat);
  const port = z.coerce.number().int().min(1024).max(65535).parse(values.port);
  const variant = z.enum(DRAFT_VARIANTS).optional().parse(values.variant);
  if (variant && !values.cube) throw new Error("--variant needs --cube");
  const host = new LobbyHost();
  const bridge = new Bridge();
  let desktop: ReturnType<typeof openDesktop> | undefined;
  let unpublish: (() => void) | undefined;
  const stop = () => {
    unpublish?.();
    desktop?.close();
    host.stop();
  };
  exitOn(stop, { stdin: true });
  try {
    const event: EventSettings | undefined = values.cube ? { format: "draft", cube: values.cube, variant } : undefined;
    await host.start({ port, seats: 2, games: 1, limited: false, copilot: seat, event });
    if (values.desktop) {
      desktop = openDesktop();
      await desktop.ready;
    }
    const match = () => copilotView(host, bridge, { includeTable: true });
    unpublish = await publishViews(viewsFor(seat, variant, match, desktop?.read));
    console.log("COPILOT_READY port=" + port);
    const input = createInterface({ input: process.stdin });
    input.on("line", (line) => { if (line.trim() === "/stop") input.close(); });
    await new Promise<void>((done) => input.once("close", done));
  } finally {
    stop();
  }
}
