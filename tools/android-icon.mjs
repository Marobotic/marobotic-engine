// Fits an Android app's adaptive launcher icon: the same size in every Marobotic app, never zoomed,
// never shrunk twice, never a white rim.
//
//   node tools/android-icon.mjs <res dir> [<res dir> ...] [--check]
//
// <res dir> is the app's Android `res` folder (e.g. src-tauri/gen/android/app/src/main/res).
//
// `tauri icon` writes ic_launcher_foreground.png at full bleed and a white background colour, and a
// launcher shows only the middle two thirds of an adaptive icon, so the art comes out zoomed. The
// art differs per app (a whole dark tile, a tile with its own padding, a bare glyph), so one fixed
// inset is wrong for some of them. This measures the glyph itself - the coloured pixels, not the
// dark tile or the transparency around it - and writes:
//   drawable/ic_launcher_foreground_inset.xml  an <inset> that makes the glyph GLYPH of the icon
//   mipmap-anydpi-v26/ic_launcher*.xml         foreground = that inset drawable
//   values/ic_launcher_background.xml          the tile's own colour, so the tile's edges vanish
// --check only reports, and exits 1 if anything would change.
//
// Run it after every `tauri icon` / `tauri android init` and before every Android build.
// Pure Node (zlib), no Python: house rule.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { inflateSync } from 'node:zlib';

// The glyph's longer side as a share of the 108 dp icon. Tasks and Tether, which Maro signed off
// on, sit at 47%.
const GLYPH = 0.47;
// A pixel is part of the glyph when it is opaque and brighter than the dark tile.
const BRIGHT = 60;
const FALLBACK_BG = '#121212';

function decodePng(file) {
  const buf = readFileSync(file);
  let pos = 8;
  let w = 0, h = 0, depth = 0, type = 0, interlace = 0;
  let palette = null, trns = null;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const kind = buf.toString('latin1', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (kind === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; type = data[9]; interlace = data[12];
    } else if (kind === 'PLTE') palette = data;
    else if (kind === 'tRNS') trns = data;
    else if (kind === 'IDAT') idat.push(data);
    else if (kind === 'IEND') break;
    pos += 12 + len;
  }
  if (depth !== 8 || interlace) throw new Error(`${file}: only 8-bit, non-interlaced PNGs are read`);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  if (!channels) throw new Error(`${file}: PNG colour type ${type} isn't read`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = px.subarray(y * stride, (y + 1) * stride);
    const up = y ? px.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? out[i - channels] : 0;
      const b = up ? up[i] : 0;
      const c = up && i >= channels ? up[i - channels] : 0;
      let v = src[i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[i] = v & 255;
    }
  }
  const rgba = (x, y) => {
    const i = (y * w + x) * channels;
    if (type === 6) return [px[i], px[i + 1], px[i + 2], px[i + 3]];
    if (type === 2) return [px[i], px[i + 1], px[i + 2], 255];
    if (type === 4) return [px[i], px[i], px[i], px[i + 1]];
    if (type === 0) return [px[i], px[i], px[i], 255];
    const k = px[i];
    return [palette[k * 3], palette[k * 3 + 1], palette[k * 3 + 2], trns && k < trns.length ? trns[k] : 255];
  };
  return { w, h, rgba };
}

/** The glyph's box and the tile's colour (the commonest opaque dark pixel, if there is a tile). */
function measure(file) {
  const { w, h, rgba } = decodePng(file);
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  const dark = new Map();
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = rgba(x, y);
      if (a < 128) continue;
      if (Math.max(r, g, b) > BRIGHT) {
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      } else if (a === 255) {
        const key = (r << 16) | (g << 8) | b;
        dark.set(key, (dark.get(key) || 0) + 1);
      }
    }
  }
  if (x1 < 0) throw new Error(`${file}: no glyph found (nothing brighter than the tile)`);
  let bg = FALLBACK_BG, most = 0;
  for (const [key, n] of dark) {
    if (n > most) { most = n; bg = '#' + key.toString(16).padStart(6, '0').toUpperCase(); }
  }
  // A handful of dark pixels is antialiasing, not a tile.
  if (most < w * h * 0.05) bg = FALLBACK_BG;
  return { w, h, glyph: [x0, y0, x1 + 1, y1 + 1], bg };
}

const XML = '<?xml version="1.0" encoding="utf-8"?>\n';

function plan(res) {
  const fg = path.join(res, 'mipmap-xxxhdpi', 'ic_launcher_foreground.png');
  if (!existsSync(fg)) throw new Error(`${fg} is missing`);
  const m = measure(fg);
  const side = Math.max(m.glyph[2] - m.glyph[0], m.glyph[3] - m.glyph[1]) / m.w;
  // The glyph is centred in the art (tauri icon centres it), so a uniform inset scales it about the
  // middle: scale = 1 - 2 * inset. A negative inset would mean the art is already too small.
  const inset = Math.max(0, Math.round(((1 - GLYPH / side) / 2) * 1000) / 10);
  const files = new Map();
  files.set(path.join(res, 'drawable', 'ic_launcher_foreground_inset.xml'),
    XML +
    `<!-- Written by marobotic-engine/tools/android-icon.mjs: the glyph is ${(side * 100).toFixed(0)}% of the art,\n` +
    `     inset to ${GLYPH * 100}% of the icon so every launcher mask shows all of it, the same size in every app. -->\n` +
    '<inset xmlns:android="http://schemas.android.com/apk/res/android"\n' +
    '    android:drawable="@mipmap/ic_launcher_foreground"\n' +
    `    android:inset="${inset}%" />\n`);
  const anydpi = path.join(res, 'mipmap-anydpi-v26');
  const adaptive = XML +
    '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n' +
    '  <foreground android:drawable="@drawable/ic_launcher_foreground_inset"/>\n' +
    '  <background android:drawable="@color/ic_launcher_background"/>\n' +
    '</adaptive-icon>\n';
  const names = existsSync(anydpi) ? readdirSync(anydpi).filter((n) => /^ic_launcher(_round)?\.xml$/.test(n)) : [];
  for (const n of names.length ? names : ['ic_launcher.xml']) files.set(path.join(anydpi, n), adaptive);
  files.set(path.join(res, 'values', 'ic_launcher_background.xml'),
    XML + '<resources>\n' + `  <color name="ic_launcher_background">${m.bg}</color>\n` + '</resources>\n');
  return { m, side, inset, files };
}

const args = process.argv.slice(2);
const check = args.includes('--check');
const dirs = args.filter((a) => a !== '--check');
if (!dirs.length) {
  console.error('usage: node tools/android-icon.mjs <res dir> [<res dir> ...] [--check]');
  process.exit(2);
}
let stale = false;
for (const res of dirs) {
  const p = plan(res);
  console.log(`${res}\n  glyph ${(p.side * 100).toFixed(0)}% of the art -> inset ${p.inset}%, background ${p.m.bg}`);
  for (const [file, text] of p.files) {
    const now = existsSync(file) ? readFileSync(file, 'utf8') : null;
    if (now === text) continue;
    stale = true;
    console.log(`  ${check ? 'would write' : 'wrote'} ${path.relative(res, file)}`);
    if (!check) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
  }
}
if (check && stale) process.exit(1);
