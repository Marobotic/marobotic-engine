// Vault-Files icon: a gold folder with a red keyhole, on the dark tile of Vault, Hourglass and Funnel. Adapted from
// apps/vault/icons.mjs. Writes the files Tauri asks for into src-tauri/icons/, the iPhone set and the Android launcher icons.
//   node icons.mjs
//   #  -> gold (the folder)   o -> red (the keyhole)   . -> empty
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROWS = [
  "#####......",
  "###########",
  "###########",
  "####ooo####",
  "####ooo####",
  "#####o#####",
  "#####o#####",
  "###########",
  "###########",
];
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)).concat(255);
const BG = hex("#121212"), RED = hex("#B14242"), GOLD = hex("#F0BE66");
const W = ROWS[0].length, H = ROWS.length, CELL = 32;
function canvas(size) { return { size, px: new Uint8Array(size * size * 4) }; }
function fillRect(c, x0, y0, x1, y1, [r, g, b, a]) {
  for (let y = Math.max(0, y0); y <= Math.min(c.size - 1, y1); y++)
    for (let x = Math.max(0, x0); x <= Math.min(c.size - 1, x1); x++) c.px.set([r, g, b, a], (y * c.size + x) * 4);
}
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(c) {
  const n = c.size, raw = Buffer.alloc(n * (n * 4 + 1));
  for (let y = 0; y < n; y++) { raw[y * (n * 4 + 1)] = 0; Buffer.from(c.px.buffer, y * n * 4, n * 4).copy(raw, y * (n * 4 + 1) + 1); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(n, 0); ihdr.writeUInt32BE(n, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}
// The tile is drawn 4x supersampled and box-filtered down, so its edge is smooth; the glyph goes on whole pixels.
function png(size, tile = "rounded", cell = CELL) {
  const ss = 4, big = size * ss, acc = new Float64Array(size * size * 4);
  if (tile !== "none") {
    const r = size * ss * 0.225, mid = big / 2;
    for (let y = 0; y < big; y++) for (let x = 0; x < big; x++) {
      let inside;
      if (tile === "full") inside = true;
      else if (tile === "round") inside = (x + 0.5 - mid) ** 2 + (y + 0.5 - mid) ** 2 <= mid * mid;
      else {
        const dx = x + 0.5 < r ? r - x - 0.5 : x + 0.5 > big - r ? x + 0.5 - (big - r) : 0;
        const dy = y + 0.5 < r ? r - y - 0.5 : y + 0.5 > big - r ? y + 0.5 - (big - r) : 0;
        inside = dx * dx + dy * dy <= r * r;
      }
      if (inside) { const o = ((Math.floor(y / ss)) * size + Math.floor(x / ss)) * 4; acc[o] += BG[0]; acc[o + 1] += BG[1]; acc[o + 2] += BG[2]; acc[o + 3] += 255; }
    }
  }
  const c = canvas(size);
  for (let i = 0; i < size * size; i++) {
    const a = acc[i * 4 + 3] / (ss * ss); // coverage, 0..255
    if (a > 0) c.px.set([Math.round(acc[i * 4] / (ss * ss) * 255 / a), Math.round(acc[i * 4 + 1] / (ss * ss) * 255 / a), Math.round(acc[i * 4 + 2] / (ss * ss) * 255 / a), Math.round(a)], i * 4);
  }
  const k = Math.max(1, Math.round((size * cell) / 512));
  const x0 = Math.floor((size - W * k) / 2), y0 = Math.floor((size - H * k) / 2);
  ROWS.forEach((row, r) => [...row].forEach((ch, i) => {
    if (ch !== ".") fillRect(c, x0 + i * k, y0 + r * k, x0 + i * k + k - 1, y0 + r * k + k - 1, ch === "o" ? RED : GOLD);
  }));
  return c;
}
// A .ico whose frames are PNGs.
function encodeIco(frames) {
  const pngs = frames.map(encodePng), head = Buffer.alloc(6 + 16 * frames.length);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(frames.length, 4);
  let off = head.length;
  frames.forEach((f, i) => {
    const e = 6 + i * 16;
    head[e] = f.size >= 256 ? 0 : f.size; head[e + 1] = head[e];
    head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(pngs[i].length, e + 8); head.writeUInt32LE(off, e + 12);
    off += pngs[i].length;
  });
  return Buffer.concat([head, ...pngs]);
}

const out = path.join(HERE, "src-tauri", "icons");
mkdirSync(out, { recursive: true });
const sizes = { "32x32.png": 32, "128x128.png": 128, "128x128@2x.png": 256, "icon.png": 512, "icon-1024.png": 1024 };
for (const [name, size] of Object.entries(sizes)) writeFileSync(path.join(out, name), encodePng(png(size)));
// each drawn on whole pixels, not downscaled
writeFileSync(path.join(out, "icon.ico"), encodeIco([16, 20, 24, 32, 40, 48, 64, 128, 256].map((s) => png(s))));
// the iPhone cuts its own corners: a full tile, and nothing see-through
mkdirSync(path.join(out, "ios"), { recursive: true });
for (const [name, size] of Object.entries({ "20x20@1x": 20, "20x20@2x-1": 40, "20x20@2x": 40, "20x20@3x": 60, "29x29@1x": 29, "29x29@2x-1": 58, "29x29@2x": 58, "29x29@3x": 87, "40x40@1x": 40, "40x40@2x-1": 80, "40x40@2x": 80, "40x40@3x": 120, "512@2x": 1024, "60x60@2x": 120, "60x60@3x": 180, "76x76@1x": 76, "76x76@2x": 152, "83.5x83.5@2x": 167 })) writeFileSync(path.join(out, "ios", `AppIcon-${name}.png`), encodePng(png(size, "full")));
console.log("wrote", readdirSync(out).sort().join(", "));

// Android launcher icons, when the Android project has been generated (src-tauri/gen is not in git):
// the square tile, a round one, and the adaptive foreground (the lock alone, inside the 66/108 safe zone).
const res = path.join(HERE, "src-tauri", "gen", "android", "app", "src", "main", "res");
if (existsSync(res)) {
  for (const [dpi, scale] of Object.entries({ mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 })) {
    const d = path.join(res, `mipmap-${dpi}`);
    mkdirSync(d, { recursive: true });
    writeFileSync(path.join(d, "ic_launcher.png"), encodePng(png(Math.round(48 * scale))));
    writeFileSync(path.join(d, "ic_launcher_round.png"), encodePng(png(Math.round(48 * scale), "round", CELL * 0.85)));
    writeFileSync(path.join(d, "ic_launcher_foreground.png"), encodePng(png(Math.round(108 * scale), "none", CELL * 0.62)));
  }
  console.log("wrote the Android launcher icons");
}
