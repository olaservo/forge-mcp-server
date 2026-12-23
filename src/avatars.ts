import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { PNG } from "pngjs";
import type { Bridge } from "./bridge.js";

/** Forge's avatar sheet is a grid of 100 px tiles. */
const TILE = 100;
const COLUMNS = 6;
const ROWS = 5;
const LABEL = 16;
const SCALE = 2;
export const AVATARS_PER_PAGE = COLUMNS * ROWS;

/** 3x5 digits, one row per string. */
const DIGITS = [
  ["111", "101", "101", "101", "111"],
  ["010", "110", "010", "010", "111"],
  ["111", "001", "111", "100", "111"],
  ["111", "001", "111", "001", "111"],
  ["101", "101", "111", "001", "001"],
  ["111", "100", "111", "001", "111"],
  ["111", "100", "111", "101", "111"],
  ["111", "001", "001", "001", "001"],
  ["111", "101", "111", "101", "111"],
  ["111", "101", "111", "001", "111"],
];

/** `FORGE_AVATARS`, or the default skin's sheet under `FORGE_HOME`. */
export function avatarSheetPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.FORGE_AVATARS) return env.FORGE_AVATARS;
  const home = env.FORGE_HOME;
  return home ? join(home, "res", "skins", "default", "sprite_avatars.png") : undefined;
}

/**
 * Tile origins in avatar-index order. Follows `FSkin.assembleAvatars`: row by row,
 * skipping the first tile and any tile whose centre pixel is fully transparent.
 */
export function avatarTiles(sheet: PNG): { x: number; y: number }[] {
  const tiles: { x: number; y: number }[] = [];
  for (let y = 0; y + TILE <= sheet.height; y += TILE) {
    for (let x = 0; x + TILE <= sheet.width; x += TILE) {
      if (x === 0 && y === 0) continue;
      const alpha = sheet.data[((y + TILE / 2) * sheet.width + x + TILE / 2) * 4 + 3];
      if (alpha !== 0) tiles.push({ x, y });
    }
  }
  return tiles;
}

function fill(png: PNG, x0: number, y0: number, w: number, h: number, rgb: [number, number, number]): void {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const i = (y * png.width + x) * 4;
      png.data[i] = rgb[0];
      png.data[i + 1] = rgb[1];
      png.data[i + 2] = rgb[2];
      png.data[i + 3] = 255;
    }
  }
}

function label(png: PNG, text: string, x0: number, y0: number): void {
  [...text].forEach((ch, n) => {
    DIGITS[Number(ch)]!.forEach((row, r) => {
      [...row].forEach((bit, c) => {
        if (bit === "1") fill(png, x0 + (n * 4 + c) * SCALE, y0 + r * SCALE, SCALE, SCALE, [255, 255, 255]);
      });
    });
  });
}

export interface AvatarPage {
  png: Buffer;
  count: number;
  page: number;
  pages: number;
  first: number;
  last: number;
}

/** One page of the avatar sheet as a PNG, each tile with its index underneath. */
export async function avatarPage(path: string, page: number): Promise<AvatarPage> {
  const sheet = PNG.sync.read(await readFile(path));
  const tiles = avatarTiles(sheet);
  const pages = Math.max(1, Math.ceil(tiles.length / AVATARS_PER_PAGE));
  if (page >= pages) throw new Error(`page ${page} is past the last page (${pages - 1})`);
  const first = page * AVATARS_PER_PAGE;
  const shown = tiles.slice(first, first + AVATARS_PER_PAGE);
  const rows = Math.max(1, Math.ceil(shown.length / COLUMNS));
  const out = new PNG({ width: COLUMNS * TILE, height: rows * (TILE + LABEL) });
  fill(out, 0, 0, out.width, out.height, [24, 24, 24]);
  shown.forEach((tile, n) => {
    const x = (n % COLUMNS) * TILE;
    const y = Math.floor(n / COLUMNS) * (TILE + LABEL);
    for (let ty = 0; ty < TILE; ty++) {
      for (let tx = 0; tx < TILE; tx++) {
        const src = ((tile.y + ty) * sheet.width + tile.x + tx) * 4;
        if (sheet.data[src + 3] === 0) continue;
        const dst = ((y + ty) * out.width + x + tx) * 4;
        // Five bits a channel: no visible change at this size, and the page is about a third smaller.
        for (let c = 0; c < 3; c++) out.data[dst + c] = sheet.data[src + c]! & 0xf8;
      }
    }
    label(out, String(first + n), x + 4, y + TILE + 3);
  });
  return { png: PNG.sync.write(out, { colorType: 2 }), count: tiles.length, page, pages, first, last: first + shown.length - 1 };
}

/**
 * The avatar `FORGE_AVATAR` asks for: its index, or with `random` one from the sheet that no slot in `taken` shows.
 * Undefined when it is not set, is no index, or `random` has no sheet to count.
 */
export async function avatarSetting(taken: number[], env: NodeJS.ProcessEnv = process.env, random: () => number = Math.random): Promise<number | undefined> {
  const setting = env.FORGE_AVATAR?.trim();
  if (!setting) return undefined;
  if (/^\d+$/.test(setting)) return Number(setting);
  const path = setting === "random" ? avatarSheetPath(env) : undefined;
  if (!path) return undefined;
  const count = await readFile(path).then((file) => avatarTiles(PNG.sync.read(file)).length, () => 0);
  const free = Array.from({ length: count }, (_, i) => i).filter((i) => !taken.includes(i));
  return free[Math.floor(random() * free.length)];
}

type Lobby = { mySlot?: number | null; slots?: { index?: number | null; avatar?: number | null }[] | null };
const mine = (lobby: Lobby | null | undefined) => lobby?.slots?.find((slot) => slot.index === lobby.mySlot);

/** The picture `FORGE_AVATAR` last gave each bridge's seat. */
const given = new WeakMap<Bridge, number>();
/** The call that is giving a bridge's seat its picture now. */
const giving = new WeakMap<Bridge, Promise<unknown>>();

async function giveAvatar(bridge: Bridge): Promise<unknown> {
  const read = async () => (await bridge.get<{ lobby?: Lobby | null }>("/status")).lobby ?? undefined;
  let lobby = await read();
  for (let i = 0; i < 30 && !mine(lobby); i++) {
    await sleep(100);
    lobby = await read();
  }
  const slot = mine(lobby);
  if (!slot) return undefined;
  // The join was seen before, and the slot shows what it was given then.
  if (typeof slot.avatar === "number" && slot.avatar === given.get(bridge)) return lobby;
  const index = await avatarSetting((lobby?.slots ?? []).flatMap((other) => (typeof other.avatar === "number" ? [other.avatar] : [])));
  if (index === undefined) return undefined;
  await bridge.post("/lobby/avatar", { index });
  given.set(bridge, index);
  for (let i = 0; i < 20 && mine(lobby)?.avatar !== index; i++) {
    await sleep(100);
    lobby = await read();
  }
  return lobby;
}

/**
 * Gives the seat the picture `FORGE_AVATAR` asks for, with no tool call. The bridge answers a join before the lobby
 * has arrived, so this waits up to 3 seconds for the seat's slot, and then up to 2 for the host to show the picture.
 * Returns the lobby with it, or undefined when nothing was set. forge_connect and the seat's watcher can both see
 * one join: they share one call, and a later call for the same join sets nothing.
 */
export function avatarOnJoin(bridge: Bridge): Promise<unknown> {
  if (!process.env.FORGE_AVATAR?.trim()) return Promise.resolve(undefined);
  let run = giving.get(bridge);
  if (!run) {
    run = giveAvatar(bridge).finally(() => giving.delete(bridge));
    giving.set(bridge, run);
  }
  return run;
}

/** The picture `FORGE_AVATAR` gave the seat, while its slot in `lobby` shows it. */
export function avatarGiven(bridge: Bridge, lobby: unknown): number | undefined {
  const index = given.get(bridge);
  return index !== undefined && mine(lobby as Lobby | null | undefined)?.avatar === index ? index : undefined;
}
