import { readFileSync } from "node:fs";
import { PNG } from "pngjs";
import { describe, expect, it, vi } from "vitest";
import { avatarGiven, avatarOnJoin, avatarPage, avatarSetting, avatarTiles } from "../src/avatars.js";
import { Bridge } from "../src/bridge.js";
import { createSeat } from "../src/seat.js";
import { avatarSheet, connect, fakeBridge } from "./helpers.js";

const lobby = (avatar: number) => ({ mySlot: 1, slots: [{ index: 0, type: "LOCAL", name: "Host", avatar: 12 }, { index: 1, type: "REMOTE", name: "Agent", avatar }] });

/** A bridge whose seat sits in slot 1 while `seated`, with a host that shows the avatar the seat sends. `posts` has what was sent. */
function seatedBridge() {
  const state = { revision: 5, avatar: 12, seated: true, posts: [] as unknown[] };
  const fetchImpl: typeof fetch = async (input, init) => {
    await new Promise((r) => setTimeout(r, 10));
    if (new URL(String(input)).pathname === "/lobby/avatar") {
      const body = JSON.parse(String(init?.body)) as { index: number };
      state.posts.push(body);
      state.avatar = body.index;
      state.revision++;
    }
    const status = { revision: state.revision, game: { inGame: false }, lobby: state.seated ? lobby(state.avatar) : null };
    return new Response(JSON.stringify(status), { headers: { "content-type": "application/json" } });
  };
  return { state, bridge: new Bridge({ baseUrl: "http://bridge.test", fetch: fetchImpl }) };
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("avatars", () => {
  it("indexes tiles the way Forge does: row by row, without the first tile and empty tiles", () => {
    const sheet = PNG.sync.read(readFileSync(avatarSheet(3, 2, [[1, 1]])));
    expect(avatarTiles(sheet)).toEqual([
      { x: 100, y: 0 },
      { x: 200, y: 0 },
      { x: 0, y: 100 },
      { x: 200, y: 100 },
    ]);
  });

  it("renders a page with the index range it shows", async () => {
    const page = await avatarPage(avatarSheet(10, 6), 1);
    expect(page).toMatchObject({ count: 59, page: 1, pages: 2, first: 30, last: 58 });
    const png = PNG.sync.read(page.png);
    expect([png.width, png.height]).toEqual([600, 5 * 116]);
    await expect(avatarPage(avatarSheet(3, 2), 1)).rejects.toThrow("past the last page");
  });

  it("FORGE_AVATAR names an index, or with random one that no slot shows", async () => {
    const sheet = avatarSheet(3, 2);
    expect(await avatarSetting([], {})).toBeUndefined();
    expect(await avatarSetting([7], { FORGE_AVATAR: "7" })).toBe(7);
    expect(await avatarSetting([], { FORGE_AVATAR: "blue" })).toBeUndefined();
    // Five tiles, and the lobby shows 0, 1 and 3.
    expect(await avatarSetting([0, 1, 3], { FORGE_AVATAR: "random", FORGE_AVATARS: sheet }, () => 0)).toBe(2);
    expect(await avatarSetting([0, 1, 3], { FORGE_AVATAR: "random", FORGE_AVATARS: sheet }, () => 0.99)).toBe(4);
    expect(await avatarSetting([0, 1, 2, 3, 4], { FORGE_AVATAR: "random", FORGE_AVATARS: sheet })).toBeUndefined();
    expect(await avatarSetting([], { FORGE_AVATAR: "random", FORGE_AVATARS: "no-such-file.png" })).toBeUndefined();
  });

  it("forge_connect sets the avatar FORGE_AVATAR names, and joins all the same when that fails", async () => {
    process.env.FORGE_AVATAR = "31";
    try {
      const set = fakeBridge({ "GET /health": { ok: true }, "POST /connect": { revision: 4, lobby: lobby(12) }, "GET /status": { revision: 5, lobby: lobby(31) }, "POST /lobby/avatar": {}, "GET /wait": {} });
      const client = await connect(set.bridge);
      const res = await client.callTool({ name: "forge_connect", arguments: { host: "127.0.0.1", port: 36999, name: "Agent" } });
      expect(res.isError).toBeFalsy();
      expect(set.calls.find((c) => c.path === "/lobby/avatar")?.body).toEqual({ index: 31 });
      expect((res.structuredContent as { lobby: { slots: { avatar: number }[] } }).lobby.slots[1]!.avatar).toBe(31);
      expect(res.structuredContent).toMatchObject({ avatarSet: 31 });
      await client.close();

      const refused = fakeBridge({ "GET /health": { ok: true }, "POST /connect": { revision: 4, lobby: lobby(12) }, "GET /status": { revision: 5, lobby: lobby(12) } });
      const other = await connect(refused.bridge);
      const joined = await other.callTool({ name: "forge_connect", arguments: { host: "127.0.0.1", port: 36999, name: "Agent" } });
      expect(joined.isError).toBeFalsy();
      expect((joined.structuredContent as { lobby: { slots: { avatar: number }[] } }).lobby.slots[1]!.avatar).toBe(12);
      expect(joined.structuredContent).not.toHaveProperty("avatarSet");
      await other.close();
    } finally {
      delete process.env.FORGE_AVATAR;
    }
  });

  it("a join that is seen twice is given one avatar, and avatarSet lasts while the slot shows it", async () => {
    const { state, bridge } = seatedBridge();
    process.env.FORGE_AVATAR = "random";
    process.env.FORGE_AVATARS = avatarSheet(3, 2);
    try {
      // forge_connect and the seat's watcher, at once and one after the other.
      const [first, second] = await Promise.all([avatarOnJoin(bridge), avatarOnJoin(bridge)]);
      const third = await avatarOnJoin(bridge);
      expect(state.posts).toHaveLength(1);
      expect(state.avatar).not.toBe(12);
      for (const seen of [first, second, third]) expect(avatarGiven(bridge, seen)).toBe(state.avatar);
      const client = await connect(bridge);
      const given = state.avatar;
      expect((await client.callTool({ name: "forge_status", arguments: {} })).structuredContent).toMatchObject({ avatarSet: given });
      // The seat chooses another picture itself.
      state.avatar = 12;
      expect((await client.callTool({ name: "forge_status", arguments: {} })).structuredContent).not.toHaveProperty("avatarSet");
      await client.close();
    } finally {
      delete process.env.FORGE_AVATAR;
      delete process.env.FORGE_AVATARS;
    }
  });

  it("a seat that auto-joins is given the avatar once each time it sits down", async () => {
    const { state, bridge } = seatedBridge();
    process.env.FORGE_AVATAR = "31";
    process.env.FORGE_AUTO_JOIN = "127.0.0.1:36999";
    const seat = createSeat(undefined, bridge);
    try {
      seat.start(() => {});
      await vi.waitFor(() => expect(state.posts).toEqual([{ index: 31 }]));
      await pause(150);
      // A picture the seat chooses later is left alone.
      state.avatar = 40;
      state.revision++;
      await pause(100);
      expect(state.posts).toHaveLength(1);
      expect(state.avatar).toBe(40);
      // The lobby closes, and the bridge sits down in the next one.
      state.seated = false;
      state.revision++;
      await pause(100);
      state.avatar = 12;
      state.seated = true;
      state.revision++;
      await vi.waitFor(() => expect(state.posts).toEqual([{ index: 31 }, { index: 31 }]));
    } finally {
      seat.stop();
      delete process.env.FORGE_AVATAR;
      delete process.env.FORGE_AUTO_JOIN;
    }
  });

  it("a seat that did not auto-join is left to forge_connect", async () => {
    const { state, bridge } = seatedBridge();
    process.env.FORGE_AVATAR = "31";
    const seat = createSeat(undefined, bridge);
    try {
      seat.start(() => {});
      await pause(150);
      expect(state.posts).toEqual([]);
    } finally {
      seat.stop();
      delete process.env.FORGE_AVATAR;
    }
  });
});
