#!/usr/bin/env node

const transportName = process.argv[2] ?? "stdio";

switch (transportName) {
  case "copilot":
    await import("./transports/copilot.js");
    break;
  case "copilot-chat":
    await import("./copilot-chat-cli.js");
    break;
  case "stdio":
    await import("./transports/stdio.js");
    break;
  case "streamableHttp":
  case "http":
    await import("./transports/streamableHttp.js");
    break;
  default:
    console.error(`Unknown transport: ${transportName}. Use stdio, streamableHttp, copilot or copilot-chat.`);
    process.exit(1);
}
