import { readFileSync } from "node:fs";
import { Script, runInNewContext } from "node:vm";
import jsqr from "jsqr";
import { describe, expect, it } from "vitest";

// Node gives the package's `module.exports` as the default import, and its types name the function under `default`.
const jsQR = jsqr.default;

const launcher = (file: string) => readFileSync(new URL(`../launcher/${file}`, import.meta.url), "utf8");

/** `qrMatrix` from launcher/qr.js, loaded the way the page loads it: as a plain script that sets a global. */
function loadEncoder(): (text: string, mask?: number) => boolean[][] {
  const globals: { qrMatrix?: (text: string, mask?: number) => boolean[][] } = {};
  runInNewContext(launcher("qr.js"), globals);
  if (!globals.qrMatrix) throw new Error("launcher/qr.js did not set qrMatrix");
  return globals.qrMatrix;
}
const qrMatrix = loadEncoder();

/** What a QR reader makes of a code drawn 8 pixels a module, dark on white, with a quiet zone of 4 modules. */
function read(rows: boolean[][]) {
  const scale = 8;
  const side = (rows.length + 8) * scale;
  const pixels = new Uint8ClampedArray(side * side * 4).fill(255);
  rows.forEach((row, y) => row.forEach((dark, x) => {
    if (!dark) return;
    for (let py = (y + 4) * scale; py < (y + 5) * scale; py++) {
      for (let px = (x + 4) * scale; px < (x + 5) * scale; px++) pixels.fill(0, (py * side + px) * 4, (py * side + px) * 4 + 3);
    }
  }));
  return jsQR(pixels, side, side, { inversionAttempts: "dontInvert" });
}

/** The mask a code names in its format bits. */
function maskOf(rows: boolean[][]): number {
  const bit = (x: number) => (rows[8][x] ? 1 : 0);
  return ((bit(2) << 2) | (bit(3) << 1) | bit(4)) ^ 0b101;
}

// Byte mode at level M holds 14, 26, 42, 62, 84 and 106 bytes in versions 1 to 6.
const CASES: [string, number][] = [
  ["a", 1],
  ["x".repeat(14), 1],
  ["x".repeat(15), 2],
  ["http://1.2.3.4:1/", 2],
  ["http://10.0.0.234:36745/", 2],
  ["y".repeat(26), 2],
  ["y".repeat(27), 3],
  ["http://192.168.100.200:36745/", 3],
  ["z".repeat(42), 3],
  ["z".repeat(43), 4],
  ["w".repeat(62), 4],
  ["w".repeat(63), 5],
  ["v".repeat(84), 5],
  ["v".repeat(85), 6],
  [`http://example.test/${"u".repeat(86)}`, 6],
];

describe("launcher/qr.js", () => {
  it.each(CASES)("makes a code a reader decodes: %s", (text, version) => {
    const rows = qrMatrix(text);
    expect(rows.length).toBe(17 + 4 * version);
    expect(rows.every((row) => row.length === rows.length)).toBe(true);
    const found = read(rows);
    expect(found?.data).toBe(text);
    expect(found?.version).toBe(version);
  });

  it("chooses more than one mask over these texts", () => {
    expect(new Set(CASES.map(([text]) => maskOf(qrMatrix(text)))).size).toBeGreaterThan(2);
  });

  // The fullest code of each version, and the address.
  it.each(CASES.filter(([text], i) => text.startsWith("http://10.") || CASES[i + 1]?.[1] !== CASES[i][1]))("decodes with each of the eight masks: %s", (text) => {
    const seen = new Set<string>();
    for (let mask = 0; mask < 8; mask++) {
      const rows = qrMatrix(text, mask);
      expect(maskOf(rows)).toBe(mask);
      expect(read(rows)?.data).toBe(text);
      seen.add(JSON.stringify(rows));
    }
    expect(seen.size).toBe(8);
  });

  it("writes a text that is not ASCII as UTF-8", () => {
    const text = "h\u00e9llo \u4e16\u754c";
    expect(read(qrMatrix(text))?.data).toBe(text);
  });

  it("refuses a text too long for version 6", () => {
    expect(() => qrMatrix("x".repeat(107))).toThrow(/107 bytes, too long/);
    // 54 letters of two bytes each.
    expect(() => qrMatrix("\u00e9".repeat(54))).toThrow(/108 bytes, too long/);
  });
});

describe("launcher/page.html", () => {
  const html = launcher("page.html");
  const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];

  it("loads qr.js before its own script", () => {
    expect(scripts.map((s) => s[1].trim())).toEqual(['src="qr.js"', ""]);
  });

  // No test opens the page in a browser. This only shows that its script is JavaScript a browser can read.
  it("has a script that parses", () => {
    expect(() => new Script(scripts[1][2])).not.toThrow();
    expect(scripts[1][2]).toContain("qrMatrix(");
  });
});
