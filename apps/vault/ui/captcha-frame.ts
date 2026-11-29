// Inside captcha.html (web Vault only): loads Google's reCAPTCHA v3 with the site key in the address's
// #fragment and answers the parent page's { id, action } with { id, token }. Only Vault's own page, on
// this same origin, is answered.
type G = { ready(cb: () => void): void; execute(key: string, o: { action: string }): Promise<string> };
const key = decodeURIComponent(location.hash.slice(1));
const parentWin = window.parent;
const g = () => (globalThis as { grecaptcha?: G }).grecaptcha;

if (key && parentWin !== window) {
  const s = document.createElement("script");
  s.src = `https://www.google.com/recaptcha/api.js?render=${encodeURIComponent(key)}`;
  s.async = true;
  s.onload = () => g()!.ready(() => parentWin.postMessage({ ready: true }, location.origin));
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
