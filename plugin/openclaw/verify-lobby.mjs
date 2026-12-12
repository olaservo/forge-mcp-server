import process from 'node:process';
import console from 'node:console';
import { URL } from 'node:url';
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(path.resolve(process.env.FORGE_SERVER_ROOT, "package.json"));
const { Client, StreamableHTTPClientTransport } = require("@modelcontextprotocol/client");
const [endpoint, portrait, lobbyPort] = process.argv.slice(2);
const client = new Client({ name: "forge-seat-check", version: "1" }, { versionNegotiation: { mode: "auto" } });
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: "Bearer " + process.env.FORGE_SEAT_TOKEN } },
  }));
  const result = await client.callTool({ name: "forge_status", arguments: {} });
  const { connection, lobby } = result.structuredContent ?? {};
  const slot = lobby?.slots?.find(candidate => candidate.index === lobby.mySlot);
  if (result.isError || !connection?.connected || connection.port !== Number(lobbyPort)
      || slot?.name !== "OpenClaw" || slot.avatar !== Number(portrait) || slot.ready !== false) {
    throw new Error("Forge could not confirm the unready OpenClaw seat with the wizard in the requested lobby.");
  }
  console.log(JSON.stringify({ slot: slot.index, name: slot.name, avatar: slot.avatar, ready: slot.ready }));
} finally {
  await client.close();
}
