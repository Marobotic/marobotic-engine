// The list Vault shows beside a sign-in or 2FA code box in another Windows app (fill.html), drawn like
// the browser extension's list. It never takes the focus from that app - the window is created with
// WS_EX_NOACTIVATE and the app is only ever filled through UI Automation - so a click here cannot move
// the caret out of the box. appfill_win.rs decides when it shows and where; this only draws and answers.
import { totp, type Algorithm } from "@marobotic/otp";

type Otp = { secret: string; digits?: number; period?: number; algorithm?: Algorithm };
type Row = { kind: "login" | "code" | "save" | "quiet"; id: string; title: string; sub: string; otp?: Otp };
type Payload = { head: string; rows: Row[] };

const tauri = (globalThis as {
  __TAURI__?: {
    core?: { invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
    event?: { listen?: (event: string, cb: (e: { payload: unknown }) => void) => Promise<unknown> };
  };
}).__TAURI__;
const invoke = (cmd: string, args?: Record<string, unknown>) => tauri?.core?.invoke?.(cmd, args);

const box = document.getElementById("box")!;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
let codeRows: { el: HTMLElement; otp: Otp }[] = [];

const entry = (otp: Otp) => ({ secret: otp.secret, digits: otp.digits ?? 6, period: otp.period ?? 30, algorithm: otp.algorithm ?? "SHA1" });

/** The code and how long it has left, redrawn every second while 2FA codes are shown. */
async function paintCodes() {
  for (const { el, otp } of codeRows) {
    const e = entry(otp);
    const t = await totp(e).catch(() => null);
    const code = t?.code ?? "";
    const left = t?.remaining ?? e.period;
    const c = el.querySelector<HTMLElement>(".code")!;
    c.textContent = code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
    c.classList.toggle("low", left <= 5);
    el.querySelector<HTMLElement>(".ring i")!.style.height = `${Math.round((left / e.period) * 100)}%`;
  }
}
setInterval(() => { if (codeRows.length) void paintCodes(); }, 1000);

function item(row: Row): HTMLElement {
  // A real button: screen readers (and UI Automation) can press it like a click.
  const el = document.createElement("button");
  el.type = "button";
  el.className = `it kind-${row.kind}`;
  el.setAttribute("aria-label", row.sub ? `${row.title}, ${row.sub}` : row.title);
  el.innerHTML = `<div class="txt"><b>${esc(row.title)}</b><span>${esc(row.sub)}</span></div>`;
  if (row.kind === "code" && row.otp) {
    el.insertAdjacentHTML("beforeend", `<div class="code"></div><div class="ring"><i></i></div>`);
    codeRows.push({ el, otp: row.otp });
  }
  el.onclick = async () => {
    if (row.kind === "login") void invoke("appfill_pick", { id: row.id });
    else if (row.kind === "save") void invoke("appfill_save");
    else if (row.kind === "quiet") void invoke("appfill_hide");
    else if (row.otp) {
      const t = await totp(entry(row.otp)).catch(() => null);
      if (t?.code) void invoke("appfill_code", { id: row.id, code: t.code });
    }
  };
  return el;
}

function render(p: Payload) {
  codeRows = [];
  box.innerHTML = `<div class="head"><b>&#x1F512;&#xFE0E;</b> Vault · ${esc(p.head)}<button type="button" class="x" title="Close (Esc)" aria-label="Close">&#x2715;</button></div>`;
  box.querySelector<HTMLElement>(".x")!.onclick = () => void invoke("appfill_hide");
  for (const r of p.rows) box.append(item(r));
  if (codeRows.length) void paintCodes();
}

void tauri?.event?.listen?.("fill-rows", (e) => render(e.payload as Payload));
addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    void invoke("appfill_hide");
  }
});
