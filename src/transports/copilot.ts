import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createCopilotServer, readSnapshot } from "../copilot-server.js";

void serveStdio(() => createCopilotServer(readSnapshot));
