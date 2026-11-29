// Web Vault's reCAPTCHA v3 tokens for sign-in, account creation and reset mails. Google's script never
// runs on Vault's own page: it lives in captcha.html, a hidden frame made on the sign-in screen and
// removed as soon as the token is in (before any vault is opened). The page itself only allows its own
// scripts (Content-Security-Policy script-src 'self'). The apps (Tauri) and local previews skip it all:
// the account server checks app sign-ins its own way.
import { isWeb } from "./platform.ts";

export type CaptchaAction = "login" | "register" | "forgot" | "reset";

let siteKey: Promise<string | null> | null = null;
let frame: HTMLIFrameElement | null = null;
let ready: Promise<HTMLIFrameElement> | null = null;
let asked = 0;

/** The site key the account server hands out, or null (reCAPTCHA off). Asked once per page. */
function key(): Promise<string | null> {
  return (siteKey ??= fetch("/auth/config", { cache: "no-store" })
    .then((r) => r.json() as Promise<{ recaptcha?: string | null }>)
    .then((o) => (typeof o.recaptcha === "string" && o.recaptcha ? o.recaptcha : null))
    .catch(() => { siteKey = null; return null; }));
}

/** Made ahead on the sign-in screen so Google's script is loaded by the time the form is sent. */
export function warm(): void {
  if (!isWeb || ready) return;
  ready = key().then((k) => new Promise<HTMLIFrameElement>((done, fail) => {
    if (!k) return fail(new Error("off"));
    const f = document.createElement("iframe");
    f.src = `captcha.html#${encodeURIComponent(k)}`;
    f.title = "reCAPTCHA";
    f.setAttribute("aria-hidden", "true");
    f.tabIndex = -1;
    f.style.cssText = "position:fixed;left:-10000px;top:0;width:300px;height:100px;border:0;opacity:0;pointer-events:none";
    const t = setTimeout(() => fail(new Error("reCAPTCHA didn't load. Check your connection and try again.")), 20000);
    const on = (e: MessageEvent) => {
      if (e.source !== f.contentWindow || e.origin !== location.origin || (e.data as { ready?: boolean })?.ready !== true) return;
      removeEventListener("message", on);
      clearTimeout(t);
      done(f);
    };
    addEventListener("message", on);
    frame = f;
    document.body.append(f);
  }));
  ready.catch(() => {});
}

/** Removes the frame and with it Google's script. */
export function drop(): void {
  frame?.remove();
  frame = null;
  ready = null;
}

/** A fresh token for `action`, or undefined when reCAPTCHA is off here. Minted at submit (it lasts two
 *  minutes and works once); the frame goes away afterwards. */
export async function token(action: CaptchaAction): Promise<string | undefined> {
  if (!isWeb || !(await key())) return undefined;
  warm();
  let f: HTMLIFrameElement;
  try { f = await ready!; }
  catch (e) { drop(); throw new Error((e as Error).message === "off" ? "reCAPTCHA is unavailable." : (e as Error).message); }
  const id = ++asked;
  try {
    return await new Promise<string>((done, fail) => {
      const t = setTimeout(() => { removeEventListener("message", on); fail(new Error("reCAPTCHA didn't answer. Try again.")); }, 15000);
      function on(e: MessageEvent) {
        const d = e.data as { id?: number; token?: string; error?: string };
        if (e.source !== f.contentWindow || e.origin !== location.origin || d?.id !== id) return;
        removeEventListener("message", on);
        clearTimeout(t);
        if (d.token) done(d.token); else fail(new Error(d.error || "reCAPTCHA failed. Reload the page and try again."));
      }
      addEventListener("message", on);
      f.contentWindow!.postMessage({ id, action }, location.origin);
    });
  } finally {
    drop();
  }
}
