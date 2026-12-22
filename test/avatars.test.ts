import { readFileSync } from "node:fs";
import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";
import { avatarPage, avatarSetting, avatarTiles } from "../src/avatars.js";
import { avatarSheet, connect, fakeBridge } from "./helpers.js";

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
    const lobby = (avatar: number) => ({ mySlot: 1, slots: [{ index: 0, type: "LOCAL", name: "Host", avatar: 12 }, { index: 1, type: "REMOTE", name: "Agent", avatar }] });
    process.env.FORGE_AVATAR = "31";
    try {
      const set = fakeBridge({ "GET /health": { ok: true }, "POST /connect": { revision: 4, lobby: lobby(12) }, "GET /status": { revision: 5, lobby: lobby(31) }, "POST /lobby/avatar": {}, "GET /wait": {} });
      const client = await connect(set.bridge);
      const res = await client.callTool({ name: "forge_connect", arguments: { host: "127.0.0.1", port: 36999, name: "Agent" } });
      expect(res.isError).toBeFalsy();
      expect(set.calls.find((c) => c.path === "/lobby/avatar")?.body).toEqual({ index: 31 });
      expect((res.structuredContent as { lobby: { slots: { avatar: number }[] } }).lobby.slots[1]!.avatar).toBe(31);
      await client.close();

      const refused = fakeBridge({ "GET /health": { ok: true }, "POST /connect": { revision: 4, lobby: lobby(12) }, "GET /status": { revision: 5, lobby: lobby(12) } });
      const other = await connect(refused.bridge);
      const joined = await other.callTool({ name: "forge_connect", arguments: { host: "127.0.0.1", port: 36999, name: "Agent" } });
      expect(joined.isError).toBeFalsy();
      expect((joined.structuredContent as { lobby: { slots: { avatar: number }[] } }).lobby.slots[1]!.avatar).toBe(12);
      await other.close();
    } finally {
      delete process.env.FORGE_AVATAR;
    }
  });
});
