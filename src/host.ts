import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { delimiter } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { draftRules } from "./draft-rules.js";
import { SETUP_HINT, bridgeJar as defaultBridgeJar, forgeJar, versionMismatch } from "./forge-paths.js";

export interface HostSettings {
  port: number;
  seats: number;
  limited: boolean;
  /** Games per match: 1, 3 or 5. More than 1 needs forge-agent-bridge 0.1.11. */
  games: number;
  /** Seats played by Forge's AI. Needs forge-agent-bridge 0.1.11. */
  ai?: number;
  /** A deck file for each AI seat in slot order. An AI seat with none gets a precon the host picks. */
  aiDecks?: string[];
  /** The lobby name of a seat the host watches for an advising agent. Needs forge-agent-bridge 0.1.11. */
  copilot?: string;
  /** A draft or sealed event the host runs before the matches. Needs forge-agent-bridge 0.1.12. */
  event?: EventSettings;
  /** With `event`: more lobbies for two players, for the matches after it. Needs a forge-agent-bridge after 0.1.12-rc.1. */
  tables?: number;
}

/** The pool types of Forge's own event setup. */
export const EVENT_POOLS = ["full", "block", "fantasy", "cube", "chaos", "cubecobra", "prerelease"] as const;

/** The two-player drafts the host deals from a cube, one pack at a time. */
export const PACK_VARIANTS = ["glimpse", "1-2-1", "pancake"] as const;
/** The two-player drafts the host deals from a cube to a table, which a person plays on a web page and a seat with forge_draft_move. */
export const TABLE_VARIANTS = ["rochester", "double-rochester", "grid", "winston", "winchester", "solomon", "backdraft", "glide", "twisted", "shared-sealed"] as const;
export const DRAFT_VARIANTS = [...PACK_VARIANTS, ...TABLE_VARIANTS] as const;

/** A draft or sealed event, named the way Forge's event setup asks for it. */
export interface EventSettings {
  format: "draft" | "sealed";
  /** A set code. Every pack is from this set. */
  set?: string;
  /** The name of a cube in Forge's `res/draft`. */
  cube?: string;
  /** With `cube`: a two-player draft in place of a booster draft. */
  variant?: (typeof DRAFT_VARIANTS)[number];
  /** For the other products: Forge's pool type, with `choose` answering what Forge then asks. */
  pool?: (typeof EVENT_POOLS)[number];
  /** One answer for each choice Forge asks for after the pool type, in order. */
  choose?: string[];
  /** Drafters in the pod, Forge's AI drafters among them. Default: the size Forge recommends for the product. */
  pod?: number;
  /** Seconds per pick. 0 is no clock. */
  timer?: number;
  /** Seconds a seat that lost its connection has to come back before the host picks for it. */
  grace?: number;
}

/** The event as the host set it up. */
export interface EventState {
  format: string;
  /** Forge's id for the event. The pools carry it in their tags. */
  id?: string;
  pod?: number;
  timer?: number;
  /** The two-player draft, when the host runs one. */
  variant?: string;
  /** The description of the product, for example "Custom Cube: Best of Innistrad", or "Two-player draft, Glimpse: Best of Innistrad". */
  product?: string;
}

/** Where the host serves the watched seat's view, and the token it asks for. */
export interface CopilotAccess {
  seat: string;
  url: string;
  token: string;
}

/** A seat Forge's AI plays, as the host names it when it starts. */
export interface AiSeat {
  slot: number;
  name: string;
  deck: string;
}

export interface HostState extends Partial<Omit<HostSettings, "aiDecks" | "event">> {
  running: boolean;
  aiSeats?: AiSeat[];
  event?: EventState;
  /** This machine's IPv4 addresses, for a player on another device to connect to. */
  addresses: string[];
}

export interface LobbyHostOptions {
  /** Path to the Forge desktop jar-with-dependencies. Default: FORGE_JAR, or the one in FORGE_HOME. */
  jar?: string;
  /** Path to the forge-agent-bridge jar, 0.1.7 or later. Default: FORGE_BRIDGE_JAR, or the one bundled with this package. */
  bridgeJar?: string;
  /** Working directory, the folder that holds `res/`. Default: FORGE_HOME. */
  cwd?: string;
  spawn?: typeof spawn;
  /** A free loopback port for the copilot view. */
  freePort?: () => Promise<number>;
  addresses?: () => string[];
}

const READY = "MATCH_HOST_READY";
const AI_SEAT = /^MATCH_HOST_AI slot=(\d+) name=(.*?) deck=(.*?)\r?$/gm;
const EVENT = /^MATCH_HOST_EVENT format=(\w+) id=(\S+)(?: pod=(\d+) timer=(\d+))?(?: variant=(\S+))? product=(.*?)\r?$/m;

/** What to say when the bridge jar's host ran no two-player draft for the variant asked for. */
function needsVariant(variant: string): string {
  return `forge_host with the variant ${variant} needs a forge-agent-bridge that hosts two-player drafts, which is 0.1.12-rc.1 or later. The host was stopped.`;
}

/** The host's arguments for an event. */
function eventArgs(event: EventSettings): string[] {
  return [
    `--${event.format}`,
    ...(event.set !== undefined ? ["--set", event.set] : []),
    ...(event.cube !== undefined ? ["--cube", event.cube] : []),
    ...(event.variant !== undefined ? ["--variant", event.variant] : []),
    ...(event.pool !== undefined ? ["--pool", event.pool] : []),
    ...(event.choose ?? []).flatMap((answer) => ["--choose", answer]),
    ...(event.pod !== undefined ? ["--pod", String(event.pod)] : []),
    ...(event.timer !== undefined ? ["--timer", String(event.timer)] : []),
    ...(event.grace !== undefined ? ["--grace", String(event.grace)] : []),
  ];
}

function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (address && typeof address === "object" ? resolve(address.port) : reject(new Error("no free port"))));
    });
  });
}

function lanAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((a) => a !== undefined && a.family === "IPv4" && !a.internal)
    .map((a) => a!.address);
}

/**
 * The bridge jar's `MatchHost`: a Forge host with no window and no seat of its own, run as a child process.
 * With an event it runs a draft or sealed event for the seats before the matches.
 * One per server process.
 */
export class LobbyHost {
  private child?: ChildProcess;
  private settings?: HostSettings;
  private aiSeats?: AiSeat[];
  private event?: EventState;
  private starting?: Promise<HostState>;
  private access?: CopilotAccess;

  constructor(private readonly opts: LobbyHostOptions = {}) {}

  state(): HostState {
    const addresses = (this.opts.addresses ?? lanAddresses)();
    if (!this.child || !this.settings) return { running: false, addresses };
    const { aiDecks: _files, event: _asked, ...settings } = this.settings;
    return { running: true, ...settings, ...(this.aiSeats && { aiSeats: this.aiSeats }), ...(this.event && { event: this.event }), addresses };
  }

  /** How to read the watched seat, when the host was started with one. The token is never part of the state. */
  copilot(): CopilotAccess | undefined {
    return this.child ? this.access : undefined;
  }

  /** Starts the host and resolves once it listens. With a host already running, answers its state when the settings match. */
  start(settings: HostSettings, timeoutMs = 180_000): Promise<HostState> {
    if (this.settings) {
      const same =
        this.settings.port === settings.port &&
        this.settings.seats === settings.seats &&
        this.settings.limited === (settings.limited || settings.event !== undefined) &&
        this.settings.games === settings.games &&
        (this.settings.ai ?? 0) === (settings.ai ?? 0) &&
        (this.settings.aiDecks ?? []).join("\n") === (settings.aiDecks ?? []).join("\n") &&
        this.settings.copilot === settings.copilot &&
        (this.settings.tables ?? 0) === (settings.tables ?? 0) &&
        (this.settings.event ? eventArgs(this.settings.event) : []).join("\n") === (settings.event ? eventArgs(settings.event) : []).join("\n");
      if (!same) {
        return Promise.reject(new Error(`Already hosting on port ${this.settings.port} with other settings. Stop it with forge_host_stop first.`));
      }
      return this.starting ?? Promise.resolve(this.state());
    }
    const ai = settings.ai ?? 0;
    const aiDecks = settings.aiDecks ?? [];
    if (ai >= settings.seats) return Promise.reject(new Error(`forge_host with ${settings.seats} seats takes at most ${settings.seats - 1} AI seats, so that one is left for a player.`));
    const event = settings.event;
    if (ai > 0 && settings.limited && !event) return Promise.reject(new Error("forge_host has no AI seats in a Limited lobby without an event."));
    if (aiDecks.length > ai) return Promise.reject(new Error(`forge_host was given ${aiDecks.length} AI decks for ${ai} AI seats.`));
    if ((settings.tables ?? 0) > 0 && !event) return Promise.reject(new Error("forge_host takes `tables` with an `event`: they are for the matches after it."));
    if (event) {
      const products = [event.set, event.cube, event.pool].filter((p) => p !== undefined).length;
      if (products !== 1) return Promise.reject(new Error("forge_host with an event takes one of `set`, `cube` and `pool` for the product."));
      // The one choice Forge asks for after a set's block is the packs, and an answer to it would name other sets.
      if (event.set !== undefined && (event.choose ?? []).length > 0) {
        return Promise.reject(new Error('forge_host takes no `choose` with `set`, where every pack is from the set. For other packs give `pool: "block"` with the block\'s name and the packs in `choose`.'));
      }
      if (aiDecks.length > 0) return Promise.reject(new Error("forge_host takes no AI decks with an event: an AI seat plays the deck it builds from its pool."));
      if (event.pod !== undefined && event.format === "sealed") return Promise.reject(new Error("forge_host takes `pod` for a draft. A sealed event has no pod."));
      if (event.variant !== undefined) {
        if (event.format !== "draft" || event.cube === undefined) return Promise.reject(new Error("forge_host takes `variant` with a draft from a `cube`: a two-player draft is dealt from the cube."));
        if ((event.choose ?? []).length > 0) return Promise.reject(new Error("forge_host takes no `choose` with a `variant`: the cube is the whole product of a two-player draft."));
        if (settings.seats !== 2 || (event.pod !== undefined && event.pod !== 2)) return Promise.reject(new Error(`forge_host with the variant ${event.variant} takes 2 seats.`));
        const table = (TABLE_VARIANTS as readonly string[]).includes(event.variant);
        if (table && ai > 0) return Promise.reject(new Error(`forge_host with the variant ${event.variant} takes no AI seat: Forge's AI drafts from packs alone.`));
        if (table && (event.timer ?? 0) > 0) return Promise.reject(new Error(`forge_host takes no \`timer\` with a \`variant\`: a ${event.variant} draft has no clock.`));
        // Forge's pick names a card and no place in the pack, and the same pack comes back to a seat. So a pick that
        // arrives after the clock's would be taken as the seat's next pick from it.
        if ((event.timer ?? 0) > 0) return Promise.reject(new Error("forge_host takes no `timer` with a `variant`: the same pack comes back to a seat, and a pick that reaches the host after its clock has picked is taken as the seat's next pick from it."));
      }
      if (event.pod !== undefined && event.pod < settings.seats) return Promise.reject(new Error(`forge_host with a pod of ${event.pod} cannot seat ${settings.seats} players.`));
    }
    // An event is played in a Limited lobby.
    const hosted = event ? { ...settings, limited: true } : settings;
    this.settings = hosted;
    this.starting = this.launch(hosted, timeoutMs).finally(() => (this.starting = undefined));
    return this.starting;
  }

  private async launch(settings: HostSettings, timeoutMs: number): Promise<HostState> {
    const jar = this.opts.jar ?? forgeJar();
    const bridgeJar = this.opts.bridgeJar ?? defaultBridgeJar();
    const problem = !jar || !bridgeJar ? `This server cannot start a host. ${SETUP_HINT}` : versionMismatch(jar, bridgeJar);
    if (problem || !jar || !bridgeJar) {
      this.settings = undefined;
      throw new Error(problem);
    }
    let access: CopilotAccess | undefined;
    let copilotPort = 0;
    if (settings.copilot !== undefined) {
      try {
        copilotPort = await (this.opts.freePort ?? freeLoopbackPort)();
      } catch (e) {
        this.settings = undefined;
        throw e;
      }
      access = { seat: settings.copilot, url: `http://127.0.0.1:${copilotPort}/copilot`, token: randomBytes(32).toString("hex") };
    }
    let rules: string[] = [];
    if (settings.event?.variant !== undefined) {
      try {
        rules = ["--rules", draftRules(settings.event.variant)];
      } catch (e) {
        this.settings = undefined;
        throw e;
      }
    }
    const args = [
      "-Djava.awt.headless=true",
      "-Dfile.encoding=UTF-8",
      "-Dio.netty.tryReflectionSetAccessible=true",
      "-Xmx2048m",
      "-cp",
      [bridgeJar, jar].join(delimiter),
      "forge.agent.MatchHost",
      "--port",
      String(settings.port),
      "--seats",
      String(settings.seats),
      ...(settings.games !== 1 ? ["--games", String(settings.games)] : []),
      ...(settings.ai ? ["--ai", String(settings.ai), ...(settings.aiDecks ?? []).flatMap((file) => ["--ai-deck", file])] : []),
      // An event makes the lobby a Limited one by itself. A MatchHost before 0.1.12 refuses --ai with --limited,
      // and without the flag it comes up and is told apart by its ready line.
      ...(settings.limited && !settings.event ? ["--limited"] : []),
      ...(settings.event ? eventArgs(settings.event) : []),
      ...(settings.tables ? ["--tables", String(settings.tables)] : []),
      ...rules,
      ...(access ? ["--copilot", access.seat, "--copilot-port", String(copilotPort)] : []),
      "--exit-with-parent",
    ];
    const cwd = this.opts.cwd ?? process.env.FORGE_HOME ?? process.cwd();
    // The token goes by environment, so it is not in the process list.
    const env = access ? { ...process.env, FORGE_COPILOT_TOKEN: access.token } : process.env;
    const child = (this.opts.spawn ?? spawn)("java", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    this.access = access;
    return new Promise<HostState>((resolve, reject) => {
      let errors = "";
      let output = "";
      let ready = false;
      // A product name may hold a character whose bytes arrive in two chunks.
      const outText = new StringDecoder("utf8");
      const errText = new StringDecoder("utf8");
      const fail = (message: string) => {
        clearTimeout(timer);
        if (this.child === child) this.stop();
        reject(new Error(message));
      };
      const timer = setTimeout(() => fail("The Forge host did not come up in time."), timeoutMs);
      child.stdout?.on("data", (d: Buffer) => {
        process.stderr.write(`[forge-host] ${d}`);
        if (ready) return;
        output = (output + outText.write(d)).slice(-2000);
        // Java ends the line with a carriage return and a line feed on Windows, and "." stops at the first.
        const whole = new RegExp(`${READY}[^\\n]*\\n`).exec(output)?.[0];
        if (whole === undefined) return;
        ready = true;
        // The watched seat's name ends the line and is the player's own text, so the fields are read before it.
        const line = whole.split(" copilot=")[0];
        // A MatchHost before 0.1.11 ignores --games and does not name the games in this line.
        if (settings.games !== 1 && !line.includes(` games=${settings.games}`)) {
          return fail(`forge_host with games ${settings.games} needs forge-agent-bridge 0.1.11 or later. The host was stopped.`);
        }
        // A MatchHost before 0.1.11 ignores --ai too, and every slot of its lobby is open.
        if (settings.ai && !new RegExp(` ai=${settings.ai}\\b`).test(line)) {
          return fail(`forge_host with ai ${settings.ai} needs forge-agent-bridge 0.1.11 or later. The host was stopped.`);
        }
        // A MatchHost before 0.1.11 ignores --copilot and names no copilot port in this line.
        if (access && !line.includes(` copilotPort=${copilotPort}`)) {
          return fail("forge_host with copilot needs forge-agent-bridge 0.1.11 or later. The host was stopped.");
        }
        // A MatchHost before 0.1.12 ignores the event's arguments and opens a plain Limited lobby.
        if (settings.event && !line.includes(` event=${settings.event.format}`)) {
          return fail(settings.event.variant !== undefined ? needsVariant(settings.event.variant) : "forge_host with an event needs forge-agent-bridge 0.1.12 or later. The host was stopped.");
        }
        // A MatchHost that does not know --tables ignores it and names none in this line.
        if (settings.tables && !new RegExp(` tables=${settings.tables}\\b`).test(line)) {
          return fail("forge_host with tables needs a forge-agent-bridge later than 0.1.12-rc.1. The host was stopped.");
        }
        if (settings.ai) {
          this.aiSeats = [...output.matchAll(AI_SEAT)].map((m) => ({ slot: Number(m[1]), name: m[2], deck: m[3] }));
        }
        if (settings.event) {
          const m = EVENT.exec(output);
          this.event = {
            format: settings.event.format,
            ...(m && { id: m[2], ...(m[3] !== undefined && { pod: Number(m[3]), timer: Number(m[4]) }), ...(m[5] !== undefined && { variant: m[5] }), product: m[6] }),
          };
          // A MatchHost that does not know --variant ignores it and runs a booster draft from the cube.
          if (settings.event.variant !== undefined && this.event.variant !== settings.event.variant) {
            return fail(needsVariant(settings.event.variant));
          }
        }
        clearTimeout(timer);
        resolve(this.state());
      });
      child.stderr?.on("data", (d: Buffer) => {
        process.stderr.write(`[forge-host] ${d}`);
        errors += errText.write(d);
        // The host's reason for a refusal is its last line, and it can be longer than the rest is worth keeping.
        const reason = errors.lastIndexOf("[match-host] ");
        errors = errors.slice(Math.max(0, Math.min(errors.length - 2000, reason < 0 ? errors.length : reason), errors.length - 20_000));
      });
      child.on("error", (e) => fail(`The Forge host could not be started: ${e.message}`));
      child.on("exit", (code) => {
        if (this.child !== child) return;
        const missing = errors.includes("ClassNotFoundException") ? " The bridge jar has no MatchHost; it needs forge-agent-bridge 0.1.7 or later." : "";
        const inUse = errors.includes("BindException") ? ` Port ${settings.port} is in use.` : "";
        // The host says why it refuses its arguments, an AI deck it cannot find among them.
        const said = code === 2 ? (/\[match-host\] (.*?)\s*$/.exec(errors)?.[1] ?? "") : "";
        fail(`The Forge host exited with code ${code}.${missing}${inUse}${said && ` ${said}`}`);
      });
    });
  }

  stop(): HostState {
    const child = this.child;
    this.child = undefined;
    this.settings = undefined;
    this.aiSeats = undefined;
    this.event = undefined;
    this.access = undefined;
    child?.kill();
    return this.state();
  }
}

let shared: LobbyHost | undefined;

/** One host per process, whatever the number of server instances. */
export function sharedHost(): LobbyHost {
  return (shared ??= new LobbyHost());
}
