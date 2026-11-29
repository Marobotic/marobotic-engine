// Web Vault's reCAPTCHA v3 tokens for sign-in, account creation and reset mails. Google's script never
// runs on Vault's own page: it lives in captcha.html, a frame shown in the sign-in form (Google's badge and
// a line saying whether it loaded, with Retry when it didn't), and removed before any vault is opened. The
// page itself only allows its own scripts (Content-Security-Policy script-src 'self'). The apps (Tauri)
// and local previews skip it all: the account server checks app sign-ins its own way.
import { isWeb } from "./platform.ts";

export type CaptchaAction = "login" | "register" | "forgot" | "reset";
type Status = { state: "loading" | "ready" | "error"; text: string };

let siteKey: Promise<string | null> | null = null;
let frame: HTMLIFrameElement | null = null;
let ready: Promise<HTMLIFrameElement> | null = null;
let asked = 0;
let slot: HTMLElement | null = null;   // where the sign-in form shows it

/** The site key the account server hands out, or null (reCAPTCHA off). Asked once per page. */
function key(): Promise<string | null> {
  return (siteKey ??= fetch("/auth/config", { cache: "no-store" })
    .then((r) => r.json() as Promise<{ recaptcha?: string | null }>)
    .then((o) => (typeof o.recaptcha === "string" && o.recaptcha ? o.recaptcha : null))
    .catch(() => { siteKey = null; return null; }));
}

/** The status line under the frame, and Retry when it failed. */
function show(s: Status) {
  if (!slot?.isConnected) return;
  slot.hidden = false;
  slot.dataset.state = s.state;
  const line = slot.querySelector<HTMLElement>(".cap-status");
  if (line) line.textContent = s.text;
  const retry = slot.querySelector<HTMLButtonElement>(".cap-retry");
  if (retry) retry.hidden = s.state !== "error";
}

/** Loads it on the sign-in screen, in `where` (the form's slot), so it is visibly up by the time the form
 *  is sent. Called again (Retry) after a failure, it starts over. */
export function warm(where?: HTMLElement | null): void {
  if (!isWeb) return;
  if (where) {
    slot = where;
    const retry = slot.querySelector<HTMLButtonElement>(".cap-retry");
    if (retry) retry.onclick = () => { drop(); warm(); };
  }
  if (ready) {
    if (frame && slot && frame.parentElement !== slot) slot.prepend(frame);
    return;
  }
  show({ state: "loading", text: "reCAPTCHA is loading…" });
  ready = key().then((k) => new Promise<HTMLIFrameElement>((done, fail) => {
    if (!k) return fail(new Error("off"));
    const f = document.createElement("iframe");
    f.src = `captcha.html#${encodeURIComponent(k)}`;
    f.title = "reCAPTCHA";
    f.className = "cap-frame no-badge";   // folded until Google's badge is seen on view (watchBadge)
    f.tabIndex = -1;
    const t = setTimeout(() => { removeEventListener("message", on); fail(new Error("reCAPTCHA didn't load in 20 seconds. Check your connection, or whether something blocks google.com in this browser.")); }, 20000);
    function on(e: MessageEvent) {
      const d = e.data as { ready?: boolean; error?: string };
      if (e.source !== f.contentWindow || e.origin !== location.origin || typeof d?.ready !== "boolean") return;
      removeEventListener("message", on);
      clearTimeout(t);
      if (d.ready) { done(f); watchBadge(f); } else { f.classList.add("no-badge"); fail(new Error(d.error || "reCAPTCHA didn't load.")); }
    }
    addEventListener("message", on);
    frame = f;
    (slot?.isConnected ? slot : document.body).prepend(f);
  }));
  ready.then(
    () => show({ state: "ready", text: "reCAPTCHA is ready." }),
    (e: Error) => {
      if (e.message === "off") { if (slot) slot.hidden = true; return; }
      show({ state: "error", text: e.message });
    },
  );
}

/** Folds the frame away while Google's badge is hidden (Brave Shields and some blockers hide it a moment after
 *  it appears), and opens it again if it shows. The frame is this origin's, so its page can be looked into. */
function watchBadge(f: HTMLIFrameElement) {
  const look = () => {
    let shown = false;
    try {
      const d = f.contentDocument, b = d?.querySelector(".grecaptcha-badge");
      shown = Boolean(b && d!.defaultView!.getComputedStyle(b).display !== "none");
    } catch { /* gone */ }
    f.classList.toggle("no-badge", !shown);
  };
  for (const ms of [0, 600, 1500, 3000, 6000]) setTimeout(look, ms);
}

/** Removes the frame and with it Google's script. */
export function drop(): void {
  frame?.remove();
  frame = null;
  ready = null;
}

/** A fresh token for `action`, or undefined when reCAPTCHA is off here. Minted at submit (it lasts two
 *  minutes and works once); the frame stays for another try, and goes when a vault opens (drop()). */
export async function token(action: CaptchaAction): Promise<string | undefined> {
  if (!isWeb || !(await key())) return undefined;
  warm();
  let f: HTMLIFrameElement;
  try { f = await ready!; }
  catch (e) {
    const msg = (e as Error).message === "off" ? "reCAPTCHA is unavailable." : (e as Error).message;
    drop();
    show({ state: "error", text: msg });
    throw new Error(msg);
  }
  const id = ++asked;
  try {
    return await new Promise<string>((done, fail) => {
      const t = setTimeout(() => { removeEventListener("message", on); fail(new Error("reCAPTCHA didn't answer. Press Retry under the form, then try again.")); }, 15000);
      function on(e: MessageEvent) {
        const d = e.data as { id?: number; token?: string; error?: string };
        if (e.source !== f.contentWindow || e.origin !== location.origin || d?.id !== id) return;
        removeEventListener("message", on);
        clearTimeout(t);
        if (d.token) done(d.token); else fail(new Error(d.error || "reCAPTCHA failed. Press Retry under the form, then try again."));
      }
      addEventListener("message", on);
      f.contentWindow!.postMessage({ id, action }, location.origin);
    });
  } catch (e) {
    drop();
    show({ state: "error", text: (e as Error).message });
    throw e;
  }
}
