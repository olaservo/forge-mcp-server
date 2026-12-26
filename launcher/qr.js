// A QR code for the launcher's page, which loads nothing from the network. Byte mode, error correction level M,
// versions 1 to 6. That holds 106 bytes, and an address on the home network is under 40.
// page.html loads this as a plain script and calls qrMatrix. test/launcher-qr.test.ts decodes what it makes.
(function () {
  // For each version at level M: data codewords, error correction codewords in a block, and blocks.
  const VERSIONS = [null, [16, 10, 1], [28, 16, 1], [44, 26, 1], [64, 18, 2], [86, 24, 2], [108, 16, 4]];
  // The eight masks. A module of the data is turned over where its mask says so.
  const MASKS = [
    (x, y) => (x + y) % 2 === 0,
    (x, y) => y % 2 === 0,
    (x) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ];

  // Powers and logarithms in GF(256) with the polynomial x^8 + x^4 + x^3 + x^2 + 1.
  const EXP = [];
  const LOG = [];
  for (let i = 0, x = 1; i < 255; i++) {
    EXP[i] = EXP[i + 255] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 256) x ^= 0x11d;
  }
  const times = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

  // The error correction codewords of one block: what is left when its data is divided by the generator polynomial.
  function correction(data, count) {
    let generator = [1];
    for (let i = 0; i < count; i++) {
      const next = new Array(generator.length + 1).fill(0);
      for (let j = 0; j < generator.length; j++) {
        next[j] ^= generator[j];
        next[j + 1] ^= times(generator[j], EXP[i]);
      }
      generator = next;
    }
    const rest = new Array(count).fill(0);
    for (const byte of data) {
      const factor = byte ^ rest.shift();
      rest.push(0);
      for (let j = 0; j < count; j++) rest[j] ^= times(generator[j + 1], factor);
    }
    return rest;
  }

  function utf8(text) {
    const bytes = [];
    for (const ch of String(text)) {
      const c = ch.codePointAt(0);
      if (c < 0x80) bytes.push(c);
      else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return bytes;
  }

  // Every codeword of the code in the order it is drawn: the blocks' data a codeword from each in turn, then their error correction.
  function codewords(bytes, version) {
    const [dataCount, ecCount, blocks] = VERSIONS[version];
    const bits = [];
    const put = (value, length) => { for (let i = length - 1; i >= 0; i--) bits.push((value >> i) & 1); };
    // Byte mode, the number of bytes, the bytes, and up to four bits of zero to end.
    put(4, 4);
    put(bytes.length, 8);
    for (const b of bytes) put(b, 8);
    put(0, Math.min(4, dataCount * 8 - bits.length));
    while (bits.length % 8) bits.push(0);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
    for (let pad = 0xec; data.length < dataCount; pad ^= 0xfd) data.push(pad);
    // In these versions the blocks of a code are all one size.
    const each = dataCount / blocks;
    const parts = [];
    for (let b = 0; b < blocks; b++) {
      const part = data.slice(b * each, (b + 1) * each);
      parts.push([part, correction(part, ecCount)]);
    }
    const all = [];
    for (let i = 0; i < each; i++) for (const p of parts) all.push(p[0][i]);
    for (let i = 0; i < ecCount; i++) for (const p of parts) all.push(p[1][i]);
    return all;
  }

  // The 15 bits that name level M and the mask, in both of their places, and the module that is always dark.
  function format(size, mask, put) {
    let rest = mask;
    for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >> 9) * 0x537);
    const bits = ((mask << 10) | rest) ^ 0x5412;
    const bit = (i) => ((bits >> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) put(8, i, bit(i));
    put(8, 7, bit(6));
    put(8, 8, bit(7));
    put(7, 8, bit(8));
    for (let i = 9; i < 15; i++) put(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) put(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) put(8, size - 15 + i, bit(i));
    put(8, size - 8, true);
  }

  // The sum of the standard's four penalties for a masked code. The mask with the lowest sum is used.
  function penalty(grid) {
    const size = grid.length;
    let score = 0;
    let dark = 0;
    const lines = [];
    for (let i = 0; i < size; i++) lines.push(grid[i], grid.map((row) => row[i]));
    for (const line of lines) {
      // Five or more in a row of one colour.
      let run = 1;
      for (let i = 1; i <= size; i++) {
        if (i < size && line[i] === line[i - 1]) { run++; continue; }
        if (run >= 5) score += run - 2;
        run = 1;
      }
      // What looks like a finder pattern, with four light modules on one side.
      const text = line.map((on) => (on ? "1" : "0")).join("");
      for (let i = 0; i + 11 <= size; i++) {
        const part = text.slice(i, i + 11);
        if (part === "10111010000" || part === "00001011101") score += 40;
      }
    }
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (grid[y][x]) dark++;
        // A square of four in one colour.
        if (x + 1 < size && y + 1 < size && grid[y][x] === grid[y][x + 1] && grid[y][x] === grid[y + 1][x] && grid[y][x] === grid[y + 1][x + 1]) score += 3;
      }
    }
    // How far the share of dark modules is from half, in steps of 5%.
    return score + Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
  }

  // The code for a text, as rows of booleans from the top, true for a dark module. The quiet zone round it is not included.
  // With a mask, 0 to 7, the code uses that one, for the test. Without, the one with the lowest penalty.
  function qrMatrix(text, mask) {
    const bytes = utf8(text);
    let version = 1;
    while (version <= 6 && bytes.length > VERSIONS[version][0] - 2) version++;
    if (version > 6) throw new RangeError(`The text is ${bytes.length} bytes, too long for this QR code, which holds 106.`);
    const size = 17 + 4 * version;
    const dark = [];
    const fixed = [];
    for (let y = 0; y < size; y++) {
      dark.push(new Array(size).fill(false));
      fixed.push(new Array(size).fill(false));
    }
    const set = (x, y, on) => { dark[y][x] = on; fixed[y][x] = true; };
    // The three finder patterns, each with the light line that separates it from the data.
    for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const x = cx + dx;
          const y = cy + dy;
          const ring = Math.max(Math.abs(dx), Math.abs(dy));
          if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, ring !== 2 && ring !== 4);
        }
      }
    }
    // The timing patterns between them.
    for (let i = 8; i < size - 8; i++) {
      set(i, 6, i % 2 === 0);
      set(6, i, i % 2 === 0);
    }
    // Versions 2 to 6 have one alignment pattern, near the corner with no finder.
    if (version > 1) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) set(size - 7 + dx, size - 7 + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
    // Keeps the data out of the format bits' places. Each mask below writes its own.
    format(size, 0, set);

    // The data goes up and down in columns of two from the bottom right, past what is already drawn.
    const all = codewords(bytes, version);
    let n = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < size; step++) {
        const y = ((right + 1) & 2) === 0 ? size - 1 - step : step;
        for (const x of [right, right - 1]) {
          if (fixed[y][x]) continue;
          // Seven modules are left over in versions 2 to 6, and stay light.
          if (n < all.length * 8) dark[y][x] = ((all[n >> 3] >> (7 - (n & 7))) & 1) === 1;
          n++;
        }
      }
    }

    const masked = (m) => {
      const grid = dark.map((row, y) => row.map((on, x) => (!fixed[y][x] && MASKS[m](x, y)) !== on));
      format(size, m, (x, y, on) => { grid[y][x] = on; });
      return grid;
    };
    if (mask !== undefined) {
      if (!MASKS[mask]) throw new RangeError(`There is no mask ${mask}. The masks are 0 to 7.`);
      return masked(mask);
    }
    let best = null;
    let lowest = Infinity;
    for (let m = 0; m < 8; m++) {
      const grid = masked(m);
      const score = penalty(grid);
      if (score < lowest) { best = grid; lowest = score; }
    }
    return best;
  }

  globalThis.qrMatrix = qrMatrix;
})();
