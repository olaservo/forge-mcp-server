import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer, type ServerCapabilities } from "@modelcontextprotocol/server";
import { Bridge } from "./bridge.js";
import type { DeckLibrary } from "./decks/library.js";
import type { SearchIo } from "./decks/search.js";
import { EventLog } from "./event-log.js";
import { registerEvents } from "./events.js";
import { type ActivityLog, fileLog, stderrLog } from "./log.js";
import type { LobbyHost } from "./host.js";
import type { GetText } from "./names.js";
import { YOUR_MOVE } from "./seat-events.js";
import { type Skills, loadSkillFolders } from "./skills.js";
import { registerTools } from "./tools/index.js";
import { seatStatus } from "./tools/lobby.js";
import type { WebhookHub } from "./webhooks.js";

/** `package.json` sits next to `dist/` (or `src/`), like `skills/`. */
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

export const SERVER_INFO = { name: "forge-mcp-server", version };

/** Resource that changes on every bridge revision; transports push `notifications/resources/updated` for it. */
export const STATUS_URI = "forge://status";

let skillsPromise: Promise<Skills> | undefined;

/**
 * Loads `skills/` next to `dist/` (or `src/`) once; every server instance shares the catalog.
 * `FORGE_SKILLS_DIR` names a folder of personal skills that are served with them.
 * Undefined with `FORGE_SKILLS=0`, for a host that has the skills as local files.
 */
export function skillCatalog(env: NodeJS.ProcessEnv = process.env): Promise<Skills | undefined> {
  if (env.FORGE_SKILLS === "0") return Promise.resolve(undefined);
  const toFile = fileLog(env.FORGE_MCP_LOG);
  const log = (line: string) => {
    stderrLog(line);
    toFile?.(line);
  };
  skillsPromise ??= loadSkillFolders({ bundled: fileURLToPath(new URL("../skills", import.meta.url)), personal: env.FORGE_SKILLS_DIR, log });
  return skillsPromise;
}

export interface CreateServerOptions {
  bridge?: Bridge;
  skills?: Skills;
  /** Shared across server instances so every request polls the same log. */
  events?: EventLog;
  /** Whether this process serves `/mcp` over HTTP, where a client can poll `events`. Default: it does not. */
  servesHttp?: () => boolean;
  /** The URL of that endpoint, once the process listens. */
  httpUrl?: () => string | undefined;
  /** The process's registry file, which holds a token for that endpoint. */
  registryFile?: () => string | undefined;
  /** Webhook subscriptions, shared like `events`. Without it the event types offer poll only. */
  webhooks?: WebhookHub;
  /** The authenticated caller of the request this instance serves. */
  principal?: string;
  /** Receives one line per finished tool call and per poll that returns events. */
  log?: ActivityLog;
  /** Forge's deck folders. Default: the ones FORGE_HOME and the user's Forge folder point to. */
  decks?: DeckLibrary;
  /** Fetches the name generator's answer. Default: an HTTP GET. */
  names?: GetText;
  /** Reaches the deck sites for forge_deck_search. Default: HTTPS requests to the sites. */
  deckSearch?: SearchIo;
  /** The windowless host behind forge_host. Default: one per process. */
  host?: LobbyHost;
}

export function createServer(opts: CreateServerOptions = {}): McpServer {
  const bridge = opts.bridge ?? new Bridge();
  const events = opts.events ?? new EventLog();
  const personal = opts.skills?.personal() ?? [];
  const server = new McpServer(SERVER_INFO, {
    // subscribe: lets subscriptions/listen honour resourceSubscriptions for forge://status
    // extensions: MCP Events (SEP-3415), declared through extension negotiation
    // events: the same, under the key the design sketch used; the ChatGPT client reads this one
    capabilities: {
      resources: { subscribe: true, listChanged: true },
      extensions: { "io.modelcontextprotocol/events": {} },
      events: {},
    } as ServerCapabilities,
    instructions:
      "Forge (Card-Forge) seat for an agent. Tools drive one headless Forge client that joins a host's online lobby, " +
      "drafts and plays. Start with forge_status, then forge_connect. With no host to join, forge_host starts one on this machine. Before playing, read the forge-player skill, " +
      (opts.skills ? "which is the MCP resource skill://forge/forge-player/SKILL.md on this server, " : "") +
      "and forge-drafter before drafting. forge_decks lists the decks the seat can bring to a lobby; load forge-deck " +
      "before choosing one or importing a new one. " +
      (process.env.FORGE_EVENT_SEAT === "1"
        ? "This launcher seat receives move and chat events. When waiting, end your turn immediately. Do not poll. "
        : "While the seat has nothing to do, wait in one of two ways. " +
      "If your client starts a turn for you when forge.your_move fires (an MCP Events client, or Claude Code with the " +
      "mcp-events mod), end your turn after acting. forge_wait is refused for such a client, and the refusal says so. " +
      "A client with no event subscription calls forge_wait instead of polling, or subscribes to forge://status through subscriptions/listen. ") +
      "To advise a person who plays a seat themselves, host with forge_host and `copilot`, and load forge-copilot. " +
      "To report a problem with the server or its skills, load forge-feedback." +
      (personal.length ? ` The owner of this machine added skills of their own: ${personal.join(", ")}. Read each one whose description fits what you are about to do.` : ""),
  });

  const eventsInfo = () => {
    const url = opts.httpUrl?.();
    const registry = opts.registryFile?.();
    return { source: events.source, http: opts.servesHttp?.() ?? false, ...(url && { url }), ...(registry && { registry }) };
  };
  registerTools(server, { bridge, log: opts.log, decks: opts.decks, names: opts.names, deckSearch: opts.deckSearch, host: opts.host, events: eventsInfo, isStreaming: () => events.streaming(YOUR_MOVE) });
  registerEvents(server, events, opts.webhooks && { hub: opts.webhooks, principal: opts.principal }, opts.log);

  server.registerResource(
    "status",
    STATUS_URI,
    {
      title: "Forge seat status",
      description: "Same payload as forge_status. Updated on every bridge revision; subscribe to it to replace forge_wait polling.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await seatStatus(bridge, eventsInfo)) }],
    }),
  );
  server.registerResource(
    "game-log",
    "forge://game/log",
    { title: "Game log", description: "All game log lines of the current match", mimeType: "text/plain" },
    async (uri) => {
      const { log } = await bridge.get<{ log: string[] }>("/game/log", { since: 0 });
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text: log.join("\n") }] };
    },
  );
  server.registerResource(
    "draft-pool",
    "forge://draft/pool",
    { title: "Drafted pool", description: "The pool delivered at the end of the draft", mimeType: "application/json" },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await bridge.get("/draft/pool")) }],
    }),
  );

  opts.skills?.catalog.attach(server);
  return server;
}
