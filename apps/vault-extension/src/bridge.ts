// The Vault app on this PC, as the extension sees it: while the app is unlocked, it hands over the vault
// key (through the native messaging host, vault-host.exe), so the extension opens without a second
// sign-in; when the app locks, signs out or quits, the extension locks too. Only a vault the app opened
// is locked by the app - one signed in by hand in the extension is left alone.
export const HOST = "dev.marobotic.vault";

/** What vault-host.exe answers: `app` is whether the Vault app is running at all. */
export type AppState = { app?: boolean; unlocked?: boolean; email?: string; key?: string; session?: string | null; error?: string };

export type Mine = { open: boolean; viaApp: boolean; email: string; suppressed?: boolean };

/** Open with the app's key, lock because the app locked, or do nothing. */
export type Action = "adopt" | "lock" | "none";

export function decide(app: AppState | null, mine: Mine): Action {
  if (!app || app.error) return "none";                         // no host installed / garbled: leave things as they are
  if (app.unlocked && app.key && app.email) {
    if (!mine.open) return mine.suppressed ? "none" : "adopt";
    if (mine.viaApp && mine.email.toLowerCase() !== app.email.toLowerCase()) return "adopt";   // the app switched account
    return "none";
  }
  return mine.open && mine.viaApp ? "lock" : "none";
}

/** Asks the app. null when the host isn't installed (the extension then works on its own, as before). */
export function askApp(): Promise<AppState | null> {
  return new Promise((done) => {
    try {
      chrome.runtime.sendNativeMessage(HOST, { t: "state" }, (answer?: AppState) => {
        void chrome.runtime.lastError;   // "host not found": read so Chrome doesn't log it
        done(answer ?? null);
      });
    } catch { done(null); }
  });
}
