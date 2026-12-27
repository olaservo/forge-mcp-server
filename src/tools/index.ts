import type { CallToolResult, McpServer, ToolCallback } from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { Bridge } from "../bridge.js";
import { sharedLibrary, type DeckLibrary } from "../decks/library.js";
import type { SearchIo } from "../decks/search.js";
import type { ActivityLog } from "../log.js";
import { sharedHost, type LobbyHost } from "../host.js";
import type { GetText } from "../names.js";
import type { RegisterTool, ToolConfig } from "./common.js";
import { registerDeckTools } from "./decks.js";
import { registerDraftTools } from "./draft.js";
import { registerGameTools } from "./game.js";
import { registerHostTools } from "./host.js";
import { registerChatTool, registerLobbyTools, registerWaitTool, type EventsInfo } from "./lobby.js";
import { registerNameTools } from "./names.js";

export interface ToolOptions {
  bridge: Bridge;
  /** Receives one line per finished tool call. */
  log?: ActivityLog;
  /** Forge's deck folders. Default: the ones FORGE_HOME and the user's Forge folder point to. */
  decks?: DeckLibrary;
  /** Fetches the name generator's answer. Default: an HTTP GET. */
  names?: GetText;
  /** Reaches the deck sites for forge_deck_search. Default: HTTPS requests to the sites. */
  deckSearch?: SearchIo;
  /** The windowless host behind forge_host. Default: one per process. */
  host?: LobbyHost;
  events?: EventsInfo;
  /** Whether a client has a forge.your_move stream open. */
  isStreaming?: () => boolean;
}

export function registerTools(server: McpServer, { bridge, log, decks = sharedLibrary(), names, deckSearch, host = sharedHost(), events, isStreaming }: ToolOptions): void {
  /** Registers a tool and logs each call. */
  const tool: RegisterTool = <In extends z.ZodType>(name: string, config: ToolConfig<In>, handler: (args: z.output<In>) => Promise<CallToolResult>) => {
    const timed = async (args: z.output<In>) => {
      const started = Date.now();
      try {
        return await handler(args);
      } finally {
        log?.(`tool ${name} started ${new Date(started).toISOString()} took ${Date.now() - started} ms`);
      }
    };
    server.registerTool(name, config, timed as ToolCallback<In>);
  };

  // Clients show the tools in the order they are registered in.
  registerLobbyTools(tool, bridge, host, decks, events);
  registerDeckTools(tool, decks, deckSearch);
  registerNameTools(tool, names);
  registerHostTools(tool, host, decks, bridge);
  registerChatTool(tool, bridge);
  registerDraftTools(tool, bridge);
  registerGameTools(tool, bridge);
  // This dedicated launcher process always subscribes. Ordinary servers may serve polling and streaming clients.
  if (process.env.FORGE_EVENT_SEAT !== "1") registerWaitTool(tool, bridge, isStreaming);
}
