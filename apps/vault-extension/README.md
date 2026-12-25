# Vault for Chrome, Brave and Edge

Vault in the browser, on its own: it signs in to the marobotic account, keeps the sealed vault from
marobotic.dev and opens it in the browser, exactly like the Vault app on the PC and the phone. Each one
syncs with the server by itself, so the app doesn't need to be running.

- **Fills** logins, 2FA codes and **passkeys**: suggestions open under username, password and code fields
  on the site they belong to (arrow keys + Enter work), and `Ctrl+Shift+L` fills the best match.
- **Saves** a login after you sign in with one Vault doesn't know (or **updates** a changed password),
  and **saves passkeys** when a site makes one. Sites see Vault as a synced passkey provider.
- **Suggests** a strong password in sign-up and change-password fields.
- **Replaces the browser's password manager** (its "Save password?" is turned off).
- **Popup**: *This site* (its logins, codes and passkeys) or *All items* with Logins / 2FA / Passkeys
  filters and search. Login details are the editor: change name, username, email, password (reveal,
  copy or generate), websites and notes, then Save (enabled only after a change). Pin, fill and
  one-confirm Delete stay close. 2FA codes can be copied, edited and deleted; passkeys can be viewed,
  copied and deleted (there is no passkey-edit message). **Open in a tab** keeps the same UI open
  when you click elsewhere, with the list beside the editor at 900px and wider; smaller windows show
  one screen at a time. The toolbar popup keeps its size. **Settings** covers suggestions, passkeys,
  saving, auto-lock, the shortcut, never-save sites, sync, lock and sign out. Picking a login only fills;
  the separate per-login automatic sign-in option is unchanged.

The **Vault app bridge** uses native messaging (`vault-host.exe`) to open with the running desktop
app's key. A locked/sign-in screen shows **Open with the Vault app (email)** when the app is unlocked,
and tries it automatically once per popup opening. `fromApp` explicitly clears a manual lock, asks
the app again and reports a readable error if the app, server copy or key is unavailable. Manual Lock
and Sign out keep page suggestions locked until the user opens the popup again; the app can stay
logged in throughout. A vault opened by the app follows its locks/sign-out/exit; a vault signed in by
hand in the extension stays independent. Only the app's unlocked status and email reach the popup's
`state` reply, never its key or server session.

## Security

- The vault key lives in memory and in `chrome.storage.session` (memory only, cleared when the browser
  closes) so the background worker can restart without asking again. Only the sealed vault is written
  to disk. Auto-lock: when the browser closes, or after 5 min to 4 h without use.
- Logins and codes are offered only on their own site (`src/domains.ts` in the app: registrable domain
  plus a short list of sites that share a sign-in), only over https (or the local network), and only
  for the address the browser reports for that frame; never for a look-alike.
- Passkeys: `inject.js` (the page's world) hands `navigator.credentials` calls to Vault; Vault answers
  only after a real click in its own panel (a closed shadow root the page can't reach), only in the top
  frame, and only for an `rpId` that is the page's own site. Passkeys are offered on their whole domain (one made
  on `webtest.example.com` works on `example.com`), always signed for the page that asked. "Use another device or key" goes to the
  browser's own passkey flow (its QR code). A site Vault has no passkey for gets Vault's panel too, saying so.

## Build and install

```sh
npm run build -w apps/vault-extension     # -> apps/vault-extension/dist
```

`brave://extensions` (or `chrome://`, `edge://`) > **Developer mode** > **Load unpacked** > `dist`. The
manifest `key` keeps the ID fixed (`dhonkedgjnngkclmpofnejkddphdbnkp`); its private key is in
`~/.marobotic/keys/vault-extension.pem`, never in the repo. Then click the Vault icon and sign in.

## End-to-end check

`node build.mjs --e2e` builds the same extension against an in-memory account (`e2e/mock-account.ts`,
password `test-pass`) into `e2e/dist`. `e2e/cdp.mjs` serves `e2e/page.html` (a login form, a 2FA field,
passkey buttons that verify the signature) and drives a throwaway Edge/Brave profile over DevTools:
`serve`, `launch <exe>`, `open`, `eval`, `click`, `key`, `type`, `shot` (run with `--experimental-websocket`).

After an e2e build, `node e2e/popup.test.mjs <browser.exe>` runs the popup/manager checks in a disposable
headless browser profile (Node with WebSocket support). It checks editing through a code rollover,
copy/generate/pin/save, responsive layout and Back/Esc, 2FA edit/delete, fill without submitting, the
manual-lock guard and app reopening/failure messages. Native app replies and fetch failures are mocked;
the UI, storage, encryption and background messages are real. It closes its browser and removes its
profile, and saves screenshots in `e2e/` for review. Run builds and these checks on the test laptop.
