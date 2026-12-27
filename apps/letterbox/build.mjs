// Builds Letterbox's web client into dist/: one bundled script, the Marochy kit and the shared font.
// The server (server/server.ts) serves dist/; `node build.mjs` is all it needs.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const dist = here("./dist/");
// Empty dist/ rather than delete it: a server holding the folder open must not break a build.
mkdirSync(dist, { recursive: true });
for (const f of readdirSync(dist)) rmSync(`${dist}${f}`, { recursive: true, force: true });
await build({
  entryPoints: [here("./ui/main.ts")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  minify: true,
  outfile: here("./dist/main.js"),
  logLevel: "warning",
});
for (const f of ["index.html", "letterbox.css", "icon.svg", "manifest.json", "icons"]) cpSync(here(`./ui/${f}`), here(`./dist/${f}`), { recursive: true });
for (const f of ["marochy.css", "fonts.css", "fonts"]) cpSync(here(`../../packages/ui/marochy2/${f}`), here(`./dist/${f}`), { recursive: true });
// Cloudflare keeps .js and .css for hours: an address that changes with the content gets every release through at once.
const tag = (f) => createHash("sha256").update(readFileSync(`${dist}${f}`)).digest("hex").slice(0, 10);
const page = readFileSync(`${dist}index.html`, "utf8").replace(/(href|src)="((?:marochy|fonts|letterbox)\.css|main\.js)"/g, (_, a, f) => `${a}="${f}?v=${tag(f)}"`);
if (page.split("?v=").length !== 5) throw new Error("index.html: expected 4 files to tag");
writeFileSync(`${dist}index.html`, page);
console.log("built apps/letterbox/dist");
