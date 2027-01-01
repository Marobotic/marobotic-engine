# Vault-Files

Pictures, videos, text and files, encrypted on the device, kept on marobotic.dev, on every device signed in to the same marobotic account. Web: https://files.marobotic.dev. Android and iPhone: Tauri shells around the same pages.

- `src/crypto.ts` how a file is sealed, `src/pace.ts` the upload limit, `src/engine.ts` the queue, list, downloads and opening (in a worker), `src/store.ts` what stays on the device.
- `ui/` the screens; `ui/native.ts` what differs per device (PIN half, fingerprint or face, saving outside).
- `server/server.ts` the server, `deploy/deploy.sh` puts server and web live.
- Signing in is Vault's (`apps/vault/ui/account.ts`, through Vault's server); the PIN is the account's (in its key record, sealed by the file key), and each device makes its own lock from it.

Tests: `node --test apps/vault-files/test/*.test.ts` and, after `node build.mjs`, `PW=<playwright-core> node e2e/run.mjs chromium|webkit`. WebKit on Windows can't keep files; `.github/workflows/vault-files.yml` runs it on a Mac and builds the apps, unsigned.
