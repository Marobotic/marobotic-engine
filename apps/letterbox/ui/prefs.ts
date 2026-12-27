// Letterbox's own settings on this device, kept in localStorage and applied by main.ts the moment they change.
// (On Android the notification settings live in the native app instead; see platform.ts.)

const PREFS_KEY = "letterbox.prefs";
const NOTIFY_KEY = "letterbox.notify";            // "0" turns desktop notifications off; anything else is on
const RULES_KEY = "letterbox.notify.rules";

export const REFRESH_CHOICES: [number, string][] = [[15, "15 seconds"], [30, "30 seconds"], [60, "1 minute"], [300, "5 minutes"]];

export type Prefs = {
  refreshSec: number;                   // how often the open window looks for new mail
  previews: boolean;                    // the snippet after the subject in the list
  compact: boolean;                     // denser rows
  confirmDelete: boolean;               // ask before every delete, not only before deleting for good
  remoteImages: boolean;                // load pictures from the web inside a letter
  proton: boolean;                      // the Proton Mail link in the sidebar
  signatures: Record<string, string>;   // by mailbox id
};

function read<T extends object>(key: string, fallback: T): T {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "{}");
    return { ...fallback, ...(saved && typeof saved === "object" ? saved : {}) };
  } catch {
    return { ...fallback };
  }
}
function write(key: string, value: unknown) {
  try { localStorage.setItem(key, typeof value === "string" ? value : JSON.stringify(value)); } catch { /* private mode: lasts until the page closes */ }
}

export const prefs: Prefs = read<Prefs>(PREFS_KEY, { refreshSec: 30, previews: true, compact: false, confirmDelete: false, remoteImages: true, proton: false, signatures: {} });
if (!REFRESH_CHOICES.some(([s]) => s === prefs.refreshSec)) prefs.refreshSec = 30;
if (!prefs.signatures || typeof prefs.signatures !== "object") prefs.signatures = {};
export const savePrefs = () => write(PREFS_KEY, prefs);

/** The text a mailbox signs with, or "". */
export const signatureOf = (account: string) => (prefs.signatures[account] ?? "").trim();
/** What goes at the end of a message body: the usual "-- " separator line, then the signature. */
export const signatureBlock = (sig: string) => `\n\n-- \n${sig}`;

// The browser's and the Windows app's new-mail notifications.
export type NotifyRules = { on: boolean; quietOn: boolean; quietFrom: string; quietTo: string; muted: string[] };
const rules = read<Omit<NotifyRules, "on">>(RULES_KEY, { quietOn: false, quietFrom: "22:00", quietTo: "07:00", muted: [] });
export const notifyRules: NotifyRules = { ...rules, on: localStorage.getItem(NOTIFY_KEY) !== "0" };
if (!Array.isArray(notifyRules.muted)) notifyRules.muted = [];
export function saveNotifyRules() {
  const { on, ...rest } = notifyRules;
  write(NOTIFY_KEY, on ? "1" : "0");
  write(RULES_KEY, rest);
}

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};
/** Is `now` inside the quiet hours (which may run past midnight)? */
export function inQuietHours(from: string, to: string, now = new Date()): boolean {
  const a = minutes(from), b = minutes(to), t = now.getHours() * 60 + now.getMinutes();
  if (a === b) return false;
  return a < b ? t >= a && t < b : t >= a || t < b;
}
