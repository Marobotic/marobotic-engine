// Inside captcha.html (web Vault only): loads Google's reCAPTCHA v3 with the site key in the address's
// #fragment and answers the parent page's { id, action } with { id, token }. Only Vault's own page, on
// this same origin, is answered. It tells the parent { ready: true } once Google's script is up, or
// { ready: false, error } when the script can't load (blocked by an ad blocker, Shields, or the network).
type G = { ready(cb: () => void): void; execute(key: string, o: { action: string }): Promise<string> };
const key = decodeURIComponent(location.hash.slice(1));
const parentWin = window.parent;
const g = () => (globalThis as { grecaptcha?: G }).grecaptcha;

if (key && parentWin !== window) {
  const s = document.createElement("script");
  s.src = `https://www.google.com/recaptcha/api.js?render=${encodeURIComponent(key)}`;
  s.async = true;
  s.onload = () => {
    if (!g()) return parentWin.postMessage({ ready: false, error: "Google's reCAPTCHA script loaded empty (something in the browser blocked it)." }, location.origin);
    g()!.ready(() => parentWin.postMessage({ ready: true }, location.origin));
  };
  s.onerror = () => parentWin.postMessage({ ready: false, error: "Google's reCAPTCHA script was blocked. An ad blocker or Brave Shields may be stopping it on vault.marobotic.dev." }, location.origin);
  document.head.append(s);
  addEventListener("message", (e: MessageEvent) => {
    const d = e.data as { id?: number; action?: string };
    if (e.source !== parentWin || e.origin !== location.origin || typeof d?.id !== "number" || !/^[a-z_]{1,32}$/.test(d.action ?? "")) return;
    g()!.ready(() => {
      g()!.execute(key, { action: d.action! }).then(
        (token) => parentWin.postMessage({ id: d.id, token }, location.origin),
        (err) => parentWin.postMessage({ id: d.id, error: String(err?.message || err || "reCAPTCHA failed") }, location.origin),
      );
    });
  });
}
