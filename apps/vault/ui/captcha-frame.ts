// Inside captcha.html (web Vault only): loads Google's reCAPTCHA v3 with the site key in the address's
// #fragment and answers the parent page's { id, action } with { id, token }. Only Vault's own page, on
// this same origin, is answered. It tells the parent { ready: true } once Google's script is up, or
// { ready: false, error } when it can't load.
// The script comes from www.google.com, or, when that fails or hangs (some mobile networks block or filter
// google.com), from www.recaptcha.net: Google's own second address for reCAPTCHA, the same key and tokens.
type G = { ready(cb: () => void): void; execute(key: string, o: { action: string }): Promise<string> };
const key = decodeURIComponent(location.hash.slice(1));
const parentWin = window.parent;
const g = () => (globalThis as { grecaptcha?: G }).grecaptcha;
const HOSTS = ["https://www.google.com", "https://www.recaptcha.net"];
// What happened in here, for the parent's failure report (it reads this; same origin): each step with its
// time, and anything the frame's Content-Security-Policy blocked.
const t0 = Date.now();
const diag = { steps: [] as string[], blocked: [] as string[] };
(globalThis as { vbDiag?: typeof diag }).vbDiag = diag;
const step = (s: string) => { if (diag.steps.length < 30) diag.steps.push(`${Date.now() - t0}ms ${s}`); };
addEventListener("securitypolicyviolation", (e) => { if (diag.blocked.length < 20) diag.blocked.push(`${e.effectiveDirective} ${String(e.blockedURI).slice(0, 80)}`); });

function load(i: number) {
  let settled = false;
  const next = (why: string) => {
    if (settled) return;
    settled = true;
    if (i + 1 < HOSTS.length) return load(i + 1);
    parentWin.postMessage({ ready: false, error: why }, location.origin);
  };
  const s = document.createElement("script");
  s.src = `${HOSTS[i]}/recaptcha/api.js?render=${encodeURIComponent(key)}`;
  step(`load ${HOSTS[i]}`);
  s.async = true;
  const stall = setTimeout(() => next("Google's reCAPTCHA didn't load from google.com or recaptcha.net. Something on this network or browser is blocking it."), 8000);
  s.onload = () => {
    if (!g()) { clearTimeout(stall); return next("Google's reCAPTCHA script loaded empty (something in the browser blocked it)."); }
    g()!.ready(() => {
      clearTimeout(stall);
      if (settled) return;
      settled = true;
      step("ready");
      parentWin.postMessage({ ready: true }, location.origin);
    });
  };
  s.onerror = () => { step(`script error ${HOSTS[i]}`); clearTimeout(stall); next("Google's reCAPTCHA script was blocked on google.com and recaptcha.net. An ad blocker, Brave Shields or the network may be stopping it."); };
  document.head.append(s);
}

// Google's badge carries its reCAPTCHA frame. Brave Shields (and blockers using the same lists) hide
// `.grecaptcha-badge`, and on iPhone a hidden cross-site frame is throttled, so the token never comes
// ("didn't answer"). The badge gets a class of its own as soon as it appears, which no list hides, and
// stays in view in the sign-in form.
new MutationObserver(() => {
  for (const b of document.querySelectorAll(".grecaptcha-badge")) { b.classList.remove("grecaptcha-badge"); b.classList.add("vb-mark"); }
}).observe(document.documentElement, { childList: true, subtree: true });

if (key && parentWin !== window) {
  load(0);
  addEventListener("message", (e: MessageEvent) => {
    const d = e.data as { id?: number; action?: string };
    if (e.source !== parentWin || e.origin !== location.origin || typeof d?.id !== "number" || !/^[a-z_]{1,32}$/.test(d.action ?? "")) return;
    if (!g()) return parentWin.postMessage({ id: d.id, error: "reCAPTCHA isn't loaded. Press Retry under the form." }, location.origin);
    step(`execute ${d.action}`);
    g()!.ready(() => {
      g()!.execute(key, { action: d.action! }).then(
        (token) => { step("token"); parentWin.postMessage({ id: d.id, token }, location.origin); },
        (err) => { step(`execute error ${String(err?.message || err).slice(0, 80)}`); parentWin.postMessage({ id: d.id, error: String(err?.message || err || "reCAPTCHA failed") }, location.origin); },
      );
    });
  });
}
