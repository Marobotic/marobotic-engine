import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const [pagePath] = process.argv.slice(2);
if (!pagePath) throw new Error("Pass apps/vault-extension/e2e/page.html.");
const page = readFileSync(pagePath);
let closesRemaining = 2;
const servers = [];
for (const host of ["127.0.0.1", "::1"]) {
  const server = createServer((request, response) => {
    if (request.url === "/__stop") {
      response.end("stopping");
      for (const item of servers) item.close();
    } else if (request.url === "/" || request.url === "/page.html") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(page);
    } else {
      response.writeHead(404);
      response.end("not found");
    }
  });
  server.on("close", () => { if (--closesRemaining === 0) process.exit(0); });
  server.listen(8643, host);
  servers.push(server);
}
console.log("Vault E2E sign-in page is ready at http://localhost:8643/page.html");
