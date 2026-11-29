// Web Vault on this PC, the way vault.marobotic.dev serves it: dist/ over HTTPS with the site's
// Content-Security-Policy, the real vault server (server/server.ts) behind it, and a stand-in
// account server (one account, test@example.com / password123; no reCAPTCHA). Mailed codes are
// printed and readable at GET /__code (preview only).
//
//   node build.mjs
//   openssl req -x509 -newkey rsa:2048 -nodes -days 7 -subj /CN=localhost -keyout key.pem -out cert.pem
//   node --import tsx tools/web-preview.ts <cert dir> [port 8443]
// then open https://localhost:8443 (accept the self-signed certificate).
import { createServer as http, request, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as https } from "node:https";
import { readFileSync, existsSync, statSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { createVaultServer } from "../server/server.ts";

const [certDir = ".", portArg = "8443"] = process.argv.slice(2);
const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const CSP_APP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://marobotic.dev; font-src 'self'; connect-src 'self' https://marobotic.dev; frame-src 'self'; media-src 'self' blob: mediastream:; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const CSP_CAPTCHA = "default-src 'none'; script-src 'self' https://www.google.com/recaptcha/ https://www.gstatic.com/recaptcha/; frame-src https://www.google.com/recaptcha/ https://recaptcha.google.com/recaptcha/; connect-src https://www.google.com/recaptcha/; img-src https://www.gstatic.com https://www.google.com data:; style-src 'unsafe-inline' https://www.gstatic.com; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".ttf": "font/ttf", ".svg": "image/svg+xml", ".png": "image/png" };

// The stand-in account server.
const sessions = new Set<string>();
let n = 0;
const read = (req: IncomingMessage) => new Promise<string>((ok) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => ok(b)); });
const account = http(async (req, res) => {
  const b = await read(req);
  const bearer = (req.headers.authorization ?? "").replace("Bearer ", "");
  const send = (s: number, o: unknown) => res.writeHead(s, { "content-type": "application/json" }).end(JSON.stringify(o));
  if (req.url === "/auth/config") return send(200, { recaptcha: process.env.PREVIEW_SITE_KEY || null });
  if (req.url === "/account") return sessions.has(bearer) ? send(200, { account: { email: "test@example.com" } }) : send(401, {});
  if (req.url === "/auth/logout") { sessions.delete(bearer); return send(200, { ok: true }); }
  if (req.url === "/auth/login" || req.url === "/auth/register") {
    const { email, password } = JSON.parse(b || "{}");
    if (email !== "test@example.com" || password !== "password123") return send(401, { error: "invalid email or password" });
    const s = `preview-${++n}`; sessions.add(s);
    return send(200, { ok: true, session: s, account: { email } });
  }
  if (req.url === "/auth/forgot") return send(200, { ok: true });
  send(404, {});
});
await new Promise<void>((ok) => account.listen(0, "127.0.0.1", ok));

let lastCode = "";
const vault = createVaultServer({
  dataDir: mkdtempSync(join(tmpdir(), "vault-preview-")),
  accountUrl: `http://127.0.0.1:${(account.address() as AddressInfo).port}`,
  iconSource: async () => null,
  sendCode: async (m) => { lastCode = m.code; console.log(`code for ${m.to}: ${m.code}`); },
});
await new Promise<void>((ok) => vault.listen(0, "127.0.0.1", ok));
const vaultPort = (vault.address() as AddressInfo).port;

function proxy(req: IncomingMessage, res: ServerResponse) {
  const headers = { ...req.headers, "x-vault-site": "web", "x-real-ip": req.socket.remoteAddress ?? "" };
  const p = request({ host: "127.0.0.1", port: vaultPort, path: req.url, method: req.method, headers }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
  req.pipe(p);
}

https({ key: readFileSync(join(certDir, "key.pem")), cert: readFileSync(join(certDir, "cert.pem")) }, (req, res) => {
  const path = new URL(req.url ?? "/", "https://x").pathname;
  if (path === "/__code") return res.writeHead(200, { "content-type": "text/plain" }).end(lastCode);
  if (/^\/(auth|api|icon)\//.test(path) || path === "/health") return proxy(req, res);
  const file = normalize(join(dist, path === "/" ? "index.html" : path));
  if (!file.startsWith(normalize(dist)) || !existsSync(file) || statSync(file).isDirectory()) return res.writeHead(404).end();
  res.writeHead(200, {
    "content-type": TYPES[extname(file)] ?? "application/octet-stream",
    "content-security-policy": path === "/captcha.html" ? CSP_CAPTCHA : CSP_APP,
    "x-content-type-options": "nosniff",
    "cache-control": "no-cache",
  });
  res.end(readFileSync(file));
}).listen(Number(portArg), "127.0.0.1", () => console.log(`web Vault preview on https://localhost:${portArg}`));
