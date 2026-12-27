# Letterbox

Marobotic's mail client for Zoho Mail, Outlook, Proton Mail and Tuta Mail. Sign in with a marobotic
account, then add any number of mail accounts in Settings (Add account). Inbox, Unread, Important and
search work across all accounts; each account also has its own folders. Compose lets you choose the From
account.

Zoho and Outlook accounts use their providers' OAuth. Proton and Tuta have no public API: Letterbox signs in
to their private web APIs the way their own web clients do, with the email and password typed into
Letterbox once (never kept). The session and the keys derived from the password are kept instead, so the
server decrypts that mail. Every secret (refresh tokens, Proton/Tuta sessions) is sealed with AES-256-GCM in
`accounts.json`; the key is kept separately. Any marobotic account can sign in unless `LETTERBOX_USERS`
limits access.

Live at **https://marobotic.dev/letterbox/**.

```
server/server.ts   HTTP API, sign-in via maro-cache, adding accounts of each kind, and the built page
server/mail.ts     what every provider gives the server: Mailbox, folder names, the password sign-in steps
server/accounts.ts encrypted per-user account store (provider, mailbox id, sealed secret)
server/zoho.ts     Zoho provider (OAuth, token refresh, mail, attachments and send)
server/outlook.ts  Outlook provider (Microsoft Graph: OAuth with rotating refresh tokens, $batch writes, drafts for files)
server/proton.ts   Proton provider (private API: SRP sign-in, 2FA, key unlock, OpenPGP)    + proton-try.ts to test a login.
                   Not offered since 2026-12-27: Proton refuses the sign-in (code 2028). The client links to mail.proton.me
                   instead, in a window of its own in the Linux app (lib.rs open_proton, or `letterbox --proton`)
server/tuta.ts     Tuta provider (private API: KDF sign-in, 2FA, group keys, entity crypto) + tuta-try.ts to test a login
server/push.ts     new-mail pushes to the Android app (FCM)
ui/                the client (Marochy kit from packages/ui), bundled by build.mjs into dist/
src-tauri/         the desktop app for Windows and Linux (Rust + Tauri 2: tray, single-instance, saved session, Downloads)
icons.mjs          draws the pixel envelope icon set into src-tauri/icons/
installer/         Windows setup, standalone uninstaller and build.ps1 (Inno Setup 6)
install-linux.sh   builds and installs the Linux app for this user (~/.local/opt/Letterbox, menu entry, icon)
deploy.sh          build, back up /opt/marobotic-letterbox, upload, npm install the server's packages, pm2 restart
```

Build the Windows app (`Letterbox-<version>-setup.exe` and `Letterbox-Uninstaller.exe` in
`Documents/Project Exports/Letterbox/Windows`):

```powershell
npm run app
```

Run it locally:

```powershell
node apps/letterbox/build.mjs
$env:LETTERBOX_ZOHO_APP = "$PWD/letterbox-zoho-app.json"   # JSON: client_id, client_secret, redirect_uri
$env:LETTERBOX_DATA = "$PWD/.letterbox-data"
$env:LETTERBOX_KEY = "$PWD/.letterbox.key"
$env:LETTERBOX_INSECURE_COOKIE = "1"
$env:MARO_ACCOUNT_URL = "<a maro-cache, or a stand-in>"
node --import tsx apps/letterbox/server/server.ts       # http://127.0.0.1:8970
```

The Zoho app JSON must use redirect URI `https://marobotic.dev/letterbox/oauth/zoho`. `LETTERBOX_DATA` holds `accounts.json` and defaults to `/var/lib/marobotic-letterbox`. `LETTERBOX_KEY`
is created on first start and defaults to `/etc/marobotic/letterbox.key`. Set `LETTERBOX_ZOHO_APP` to
the JSON client config; on the droplet it is `/etc/marobotic/letterbox-zoho-app.json`. The old Self
Client config at `/etc/marobotic/letterbox-zoho.json` can be carried over once to
`mi@marobotic.dev` with `LETTERBOX_CARRY_OVER`.

On the droplet: pm2 `letterbox` (`/opt/node22/bin/node --experimental-strip-types`), 127.0.0.1:8970.
The Zoho app config is `/etc/marobotic/letterbox-zoho-app.json`; account data is in
`/var/lib/marobotic-letterbox`, encrypted with `/etc/marobotic/letterbox.key`. Nginx serves it with
`location ^~ /letterbox/`.

Create the Zoho client at **api-console.zoho.com**: Add Client, choose **Server-based Applications**,
set homepage to `https://marobotic.dev/letterbox/` and redirect URI to
`https://marobotic.dev/letterbox/oauth/zoho`. Then open Settings and turn **Multi-DC** on.

New-mail pushes (`server/push.ts`): the Android app registers its Firebase token at `/api/push/register`
and sleeps. Every 30 seconds the server reads each registered person's unread mail; when it changes, it sends
a high-priority FCM data message and the app wakes to fetch and show it. Tokens are kept in
`LETTERBOX_DATA/push.json`. The Firebase project is `letterbox-75778`; its service-account key is
`/etc/marobotic/letterbox-fcm.json` (`LETTERBOX_FCM`, never in this repo). Without the key, the server
sends no pushes.

Zoho notes: ids are longer than a double, so they stay strings (`parseLong`) and go back as raw JSON
numbers. Not spam is mode `markNotSpam` (the docs also say `moveNotSpam`; `markNotSpam` is the one that
works). Attachment downloads need `Accept: */*`, or Zoho answers 406. The API's unread counts are right
where Zoho's own sidebar badges are not.

## Outlook (Microsoft Graph)

Create the app at **entra.microsoft.com**: App registrations, New registration. Name it `Letterbox`, choose
**Accounts in any organizational directory and personal Microsoft accounts**, and set the redirect URI to the
platform **Web** and `https://marobotic.dev/letterbox/oauth/microsoft`. Then go to Certificates & secrets, New
client secret (24 months), and copy its **Value**. API permissions (Microsoft Graph, delegated): `User.Read`,
`Mail.ReadWrite`, `Mail.Send`, `offline_access`. Personal accounts consent for themselves, so no admin
consent is needed. On the droplet, write `/etc/marobotic/letterbox-microsoft-app.json` (mode 600):

```json
{ "client_id": "<Application (client) ID>", "client_secret": "<secret Value>", "redirect_uri": "https://marobotic.dev/letterbox/oauth/microsoft" }
```

and start the server with `LETTERBOX_MICROSOFT_APP` pointing at it (deploy.sh does). The secret expires:
make a new one before then and replace it in that file. Locally, the redirect URI must match one registered
on the app.

Graph notes: refresh tokens rotate on every refresh, and each new one is saved (`AccountStore.retoken`).
Ids are immutable (`Prefer: IdType="ImmutableId"`), so a message keeps its id when it moves. `$filter` with
`$orderby` only works when `receivedDateTime` comes first in the filter. `$search` takes no `$skip`, so search
pages walk `@odata.nextLink`. Files go on a draft, which only exists at send time, so uploads wait in the
server's memory for up to an hour.
