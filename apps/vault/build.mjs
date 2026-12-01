// Builds Vault's window into dist/: one bundled script (and the QR picker's, snip.html), the Marochy kit and the shared font.
// The Tauri shell loads dist/ as its frontend; `node build.mjs` is all it needs.
import { build } from "esbuild";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const dist = here("./dist/");
const { version } = JSON.parse(readFileSync(here("./package.json"), "utf8"));   // shown when the window has no app around it (a browser preview)
// Empty dist/ rather than delete it: a window or server holding the folder open must not break a build.
mkdirSync(dist, { recursive: true });
for (const f of readdirSync(dist)) rmSync(`${dist}${f}`, { recursive: true, force: true });
for (const name of ["main", "snip", "fill", "captcha-frame"]) await build({
  entryPoints: [here(`./ui/${name}.ts`)],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  minify: true,
  outfile: here(`./dist/${name}.js`),
  logLevel: "warning",
  define: { VAULT_VERSION: JSON.stringify(version) },
  // The shared packages straight from packages/: some shells can't follow node_modules' junctions.
  alias: Object.fromEntries(["crypto", "otp", "importers"].map((p) => [`@marobotic/${p}`, here(`../../packages/${p}/src/index.ts`)])),
});
for (const f of ["index.html", "snip.html", "fill.html", "fill.css", "captcha.html", "vault.css", "manifest.json"]) cpSync(here(`./ui/${f}`), here(`./dist/${f}`));
// The home-screen icons for web Vault (manifest.json, apple-touch-icon): the opaque iOS ones, since a phone
// draws transparent corners black or white.
mkdirSync(here("./dist/icons"), { recursive: true });
cpSync(here("./src-tauri/icons/ios/AppIcon-60x60@3x.png"), here("./dist/icons/icon-180.png"));
cpSync(here("./src-tauri/icons/ios/AppIcon-512@2x.png"), here("./dist/icons/icon-1024.png"));
for (const f of ["marochy.css", "engine.css", "fonts"]) cpSync(here(`../../packages/ui/${f}`), here(`./dist/${f}`), { recursive: true });
console.log("built apps/vault/dist");
