// Builds Vault-Files into dist/: the screens, the worker, the PDF viewer (loaded when a PDF is opened), the Marochy 2 kit.
// The web and both phone apps use the same dist/.
import { build } from "esbuild";
import { cpSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url)), dist = here("./dist/");
mkdirSync(dist, { recursive: true });
for (const f of readdirSync(dist)) rmSync(`${dist}${f}`, { recursive: true, force: true });
const common = { bundle: true, platform: "browser", target: "es2022", minify: true, logLevel: "warning", alias: { "@marobotic/crypto": here("../../packages/crypto/src/index.ts") }, define: { VAULT_VERSION: '""', VF_BASE: JSON.stringify(process.env.VF_BASE || "https://files.marobotic.dev") } };
await build({ ...common, format: "iife", entryPoints: { main: here("./ui/main.ts"), worker: here("./src/worker.ts"), service: here("./src/service.ts"), "captcha-frame": here("../vault/ui/captcha-frame.ts") }, outdir: dist });
await build({ ...common, format: "esm", entryPoints: { pdf: here("./ui/pdf.ts") }, outdir: dist });
cpSync(createRequire(import.meta.url).resolve("pdfjs-dist/legacy/build/pdf.worker.min.mjs"), `${dist}pdf.worker.js`);
for (const f of ["index.html", "app.css", "manifest.json"]) cpSync(here(`./ui/${f}`), `${dist}${f}`);
cpSync(here("../vault/ui/captcha.html"), `${dist}captcha.html`);
for (const f of ["marochy.css", "fonts.css", "fonts"]) cpSync(here(`../../packages/ui/marochy2/${f}`), `${dist}${f}`, { recursive: true });
mkdirSync(`${dist}icons`, { recursive: true });
cpSync(here("./src-tauri/icons/ios/AppIcon-60x60@3x.png"), `${dist}icons/icon-180.png`);
cpSync(here("./src-tauri/icons/ios/AppIcon-512@2x.png"), `${dist}icons/icon-1024.png`);
console.log("built apps/vault-files/dist");
