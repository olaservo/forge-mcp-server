import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createCopilotServer } from "../copilot-client.js";

void serveStdio(() => createCopilotServer());
