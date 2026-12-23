// src/canvas.js — the renderer behind .couplepp. The v1.4.47 ship added the
// command but never this module, so every render died with "cannot find
// module .../src/src/canvas.js" on Render (the owner's field report of 23
// Dec). Pure JavaScript, zero native dependencies: the picture is drawn into
// an RGB pixel buffer and encoded as PNG with Node's built-in zlib — no
// node-canvas, no sharp, nothing to compile. Deterministic per name: the
// same name always renders the same picture, and the two renders of a set
// share one layout language so they read as a matching couple.
import zlib from "node:zlib";

const W = 720;
const H = 720;

// ---- colour helpers ---------------------------------------------------------

function hsl(h, s, l) {
  h = ((h % 360) + 360) % 360;
  const a = s * Math.min(l, 1 - l);
  const f = n => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)))));
  };
  return [f(0), f(8), f(4)];
}

function mix(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t)
  ];
}

function hashName(name) {
  let x = 0;
  for (const ch of String(name)) {
    x = (x * 31 + ch.codePointAt(0)) >>> 0;
  }
  return x;
}

// ---- the pixel buffer -------------------------------------------------------

function makeCanvas() {
  const px = new Uint8Array(W * H * 3);
  const set = (x, y, rgb) => {
    x |= 0; y |= 0;
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 3;
    px[i] = rgb[0]; px[i + 1] = rgb[1]; px[i + 2] = rgb[2];
  };
  const blend = (x, y, rgb, alpha) => {
    x |= 0; y |= 0;
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 3;
    px[i] = Math.round(px[i] * (1 - alpha) + rgb[0] * alpha);
    px[i + 1] = Math.round(px[i + 1] * (1 - alpha) + rgb[1] * alpha);
    px[i + 2] = Math.round(px[i + 2] * (1 - alpha) + rgb[2] * alpha);
  };
  const fillCircle = (cx, cy, r, rgb, alpha = 1) => {
    for (let y = Math.floor(cy - r); y <= cy + r; y++) {
      for (let x = Math.floor(cx - r); x <= cx + r; x++) {
        const dx = x - cx, dy = y - cy;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d <= r) blend(x, y, rgb, alpha * Math.min(1, (r - d) + 1));
        else if (d <= r + 1.5) blend(x, y, rgb, alpha * 0.35); // one soft edge ring
      }
    }
  };
  const fillRect = (x0, y0, x1, y1, rgb, alpha = 1) => {
    for (let y = Math.max(0, y0 | 0); y <= Math.min(H - 1, y1 | 0); y++) {
      for (let x = Math.max(0, x0 | 0); x <= Math.min(W - 1, x1 | 0); x++) {
        blend(x, y, rgb, alpha);
      }
    }
  };
  const fillTriangle = (p1, p2, p3, rgb, alpha = 1) => {
    const minX = Math.floor(Math.min(p1[0], p2[0], p3[0]));
    const maxX = Math.ceil(Math.max(p1[0], p2[0], p3[0]));
    const minY = Math.floor(Math.min(p1[1], p2[1], p3[1]));
    const maxY = Math.ceil(Math.max(p1[1], p2[1], p3[1]));
    const sign = (a, b, c) => (a[0] - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (a[1] - c[1]);
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const p = [x, y];
        const d1 = sign(p, p1, p2), d2 = sign(p, p2, p3), d3 = sign(p, p3, p1);
        const neg = d1 < 0 || d2 < 0 || d3 < 0;
        const pos = d1 > 0 || d2 > 0 || d3 > 0;
        if (!(neg && pos)) blend(x, y, rgb, alpha);
      }
    }
  };
  // A fat little heart — two circles and a triangle, the classic cheat.
  const heart = (cx, cy, s, rgb, alpha = 1) => {
    fillCircle(cx - s * 0.45, cy - s * 0.3, s * 0.5, rgb, alpha);
    fillCircle(cx + s * 0.45, cy - s * 0.3, s * 0.5, rgb, alpha);
    fillTriangle([cx - s * 0.93, cy - s * 0.05], [cx + s * 0.93, cy - s * 0.05], [cx, cy + s * 0.95], rgb, alpha);
  };
  const diamond = (cx, cy, s, rgb, alpha = 1) => {
    for (let y = -s; y <= s; y++) {
      const w = s - Math.abs(y);
      for (let x = -w; x <= w; x++) blend(cx + x, cy + y, rgb, alpha);
    }
  };
  return { px, set, blend, fillCircle, fillRect, fillTriangle, heart, diamond };
}

// ---- the tiny font ----------------------------------------------------------
// Classic 5×7 block font (rows of X and .) — matches the chunky Free-Fire
// aesthetic of the cover art. Uppercase only, scaled up at draw time.
const GLYPHS = {
  A: [".XXX.", "X...X", "X...X", "XXXXX", "X...X", "X...X", "X...X"],
  B: ["XXXX.", "X...X", "X...X", "XXXX.", "X...X", "X...X", "XXXX."],
  C: [".XXX.", "X...X", "X....", "X....", "X....", "X...X", ".XXX."],
  D: ["XXXX.", "X...X", "X...X", "X...X", "X...X", "X...X", "XXXX."],
  E: ["XXXXX", "X....", "X....", "XXXX.", "X....", "X....", "XXXXX"],
  F: ["XXXXX", "X....", "X....", "XXXX.", "X....", "X....", "X...."],
  G: [".XXX.", "X...X", "X....", "X.XXX", "X...X", "X...X", ".XXX."],
  H: ["X...X", "X...X", "X...X", "XXXXX", "X...X", "X...X", "X...X"],
  I: ["XXXXX", "..X..", "..X..", "..X..", "..X..", "..X..", "XXXXX"],
  J: ["..XXX", "...X.", "...X.", "...X.", "...X.", "X..X.", ".XX.."],
  K: ["X...X", "X..X.", "X.X..", "XX...", "X.X..", "X..X.", "X...X"],
  L: ["X....", "X....", "X....", "X....", "X....", "X....", "XXXXX"],
  M: ["X...X", "XX.XX", "X.X.X", "X.X.X", "X...X", "X...X", "X...X"],
  N: ["X...X", "XX..X", "X.X.X", "X..XX", "X...X", "X...X", "X...X"],
  O: [".XXX.", "X...X", "X...X", "X...X", "X...X", "X...X", ".XXX."],
  P: ["XXXX.", "X...X", "X...X", "XXXX.", "X....", "X....", "X...."],
  Q: [".XXX.", "X...X", "X...X", "X...X", "X.X.X", "X..X.", ".XX.X"],
  R: ["XXXX.", "X...X", "X...X", "XXXX.", "X.X..", "X..X.", "X...X"],
  S: [".XXXX", "X....", "X....", ".XXX.", "....X", "....X", "XXXX."],
  T: ["XXXXX", "..X..", "..X..", "..X..", "..X..", "..X..", "..X.."],
  U: ["X...X", "X...X", "X...X", "X...X", "X...X", "X...X", ".XXX."],
  V: ["X...X", "X...X", "X...X", "X...X", "X...X", ".X.X.", "..X.."],
  W: ["X...X", "X...X", "X...X", "X.X.X", "X.X.X", "XX.XX", "X...X"],
  X: ["X...X", "X...X", ".X.X.", "..X..", ".X.X.", "X...X", "X...X"],
  Y: ["X...X", "X...X", ".X.X.", "..X..", "..X..", "..X..", "..X.."],
  Z: ["XXXXX", "....X", "...X.", "..X..", ".X...", "X....", "XXXXX"],
  "0": [".XXX.", "X...X", "X..XX", "X.X.X", "XX..X", "X...X", ".XXX."],
  "1": ["..X..", ".XX..", "..X..", "..X..", "..X..", "..X..", "XXXXX"],
  "2": [".XXX.", "X...X", "....X", "...X.", "..X..", ".X...", "XXXXX"],
  "3": ["XXXX.", "....X", "....X", ".XXX.", "....X", "....X", "XXXX."],
  "4": ["...X.", "..XX.", ".X.X.", "X..X.", "XXXXX", "...X.", "...X."],
  "5": ["XXXXX", "X....", "XXXX.", "....X", "....X", "X...X", ".XXX."],
  "6": [".XXX.", "X....", "X....", "XXXX.", "X...X", "X...X", ".XXX."],
  "7": ["XXXXX", "....X", "...X.", "..X..", ".X...", ".X...", ".X..."],
  "8": [".XXX.", "X...X", "X...X", ".XXX.", "X...X", "X...X", ".XXX."],
  "9": [".XXX.", "X...X", "X...X", ".XXXX", "....X", "....X", ".XXX."],
  " ": [".....", ".....", ".....", ".....", ".....", ".....", "....."],
  "-": [".....", ".....", ".....", "XXXXX", ".....", ".....", "....."],
  "!": ["..X..", "..X..", "..X..", "..X..", "..X..", ".....", "..X.."],
  "&": [".XX..", "X..X.", "X..X.", ".XX..", "X.X.X", "X..X.", ".XX.X"],
  "+": [".....", "..X..", "..X..", "XXXXX", "..X..", "..X..", "....."]
};

function drawText(cv, text, cx, baselineY, scale, rgb) {
  const glyphs = String(text).toUpperCase().split("");
  const charW = 5 * scale + scale; // glyph + one-column gap
  const total = glyphs.length * charW - scale;
  let x = Math.round(cx - total / 2);
  for (const g of glyphs) {
    const rows = GLYPHS[g] || GLYPHS["?"] || GLYPHS["!"];
    for (let ry = 0; ry < 7; ry++) {
      for (let rx = 0; rx < 5; rx++) {
        if (rows[ry][rx] === "X") {
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              cv.set(x + rx * scale + sx, baselineY + ry * scale + sy, rgb);
            }
          }
        }
      }
    }
    x += charW;
  }
}

// ---- PNG encoding -----------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([head, body, tail]);
}

function encodePng(px) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 2;   // colour type: truecolour RGB
  const raw = Buffer.alloc(H * (1 + W * 3));
  for (let y = 0; y < H; y++) {
    const row = y * (1 + W * 3);
    raw[row] = 0; // filter: none
    Buffer.from(px.buffer, y * W * 3, W * 3).copy(raw, row + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

// ---- the picture ------------------------------------------------------------

// The signature the command imports: one matching-half profile picture for a
// name. Same name → same bytes, always.
export function renderFfGirl({ name = "Aurora" } = {}) {
  const cv = makeCanvas();
  const hue = hashName(name) % 360;
  const top = hsl(hue, 0.62, 0.30);
  const bottom = hsl(hue + 26, 0.70, 0.16);
  const glow = hsl(hue + 14, 0.75, 0.62);
  const hair = hsl(hue + 10, 0.45, 0.22);
  const dress = hsl(hue, 0.68, 0.52);
  const skin = [255, 217, 192];
  const accent = [255, 95, 158]; // the pink stays fixed across a set
  const dark = [16, 20, 46];

  // backdrop: vertical gradient + a soft glow behind the character
  for (let y = 0; y < H; y++) {
    const row = mix(top, bottom, y / H);
    for (let x = 0; x < W; x++) cv.set(x, y, row);
  }
  cv.fillCircle(360, 330, 300, glow, 0.16);
  cv.fillCircle(360, 330, 240, glow, 0.14);
  // halo ring
  for (let a = 0; a < 360; a += 0.5) {
    const rad = a * Math.PI / 180;
    for (const r of [252, 253, 254]) {
      cv.blend(360 + Math.cos(rad) * r, 312 + Math.sin(rad) * r, glow, 0.75);
    }
  }

  // the character — a chibi portrait cropped like a profile picture
  cv.fillCircle(212, 340, 62, hair);           // twintails
  cv.fillCircle(508, 340, 62, hair);
  cv.fillCircle(360, 292, 150, hair);          // hair mass
  cv.fillCircle(360, 330, 112, skin);          // face
  cv.fillCircle(360, 250, 118, hair);          // fringe over the face
  cv.fillCircle(360, 470, 16, skin);           // neck
  cv.fillCircle(360, 620, 152, dress);         // shoulders / dress
  cv.fillCircle(360, 352, 13, dark);           // eyes
  cv.fillCircle(440, 352, 13, dark);
  cv.fillCircle(345, 347, 4, [255, 255, 255]); // eye glints
  cv.fillCircle(425, 347, 4, [255, 255, 255]);
  cv.fillCircle(300, 382, 11, accent, 0.30);   // blush
  cv.fillCircle(480, 382, 11, accent, 0.30);
  cv.fillCircle(390, 392, 8, [214, 69, 90]);   // smile

  // set dressing: hearts and sparkles, mirrored so the pair reads as one
  cv.heart(128, 168, 26, accent, 0.9);
  cv.heart(600, 190, 20, accent, 0.85);
  cv.heart(90, 430, 14, accent, 0.7);
  cv.heart(636, 420, 16, accent, 0.7);
  cv.diamond(160, 520, 9, [255, 255, 255], 0.8);
  cv.diamond(580, 540, 7, [255, 255, 255], 0.8);
  cv.diamond(110, 260, 6, [255, 255, 255], 0.7);
  cv.diamond(622, 300, 8, [255, 255, 255], 0.7);

  // name banner: dark band, the name in block letters, hearts flanking
  cv.fillRect(0, 634, W - 1, H - 1, dark, 0.96);
  cv.fillRect(0, 632, W - 1, 634, accent, 0.9);
  const clean = String(name).trim().slice(0, 12) || "AURORA";
  const scale = clean.length > 8 ? 6 : clean.length > 5 ? 8 : 10;
  drawText(cv, clean, 360, 650, scale, [255, 255, 255]);
  const charW = 5 * scale + scale;
  const total = clean.length * charW - scale;
  cv.heart(360 - total / 2 - 26, 678, 12, accent);
  cv.heart(360 + total / 2 + 26, 678, 12, accent);

  return encodePng(cv.px);
}

export default renderFfGirl;
