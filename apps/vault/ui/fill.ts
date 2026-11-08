// The list Vault shows next to a sign-in box in another Windows app (fill.html). It never takes the
// focus from that app - the window is created with WS_EX_NOACTIVATE and only ever filled through UI
// Automation's ValuePattern - so a click here cannot move the caret out of the field.
type Row = { id: string; title: string; sub: string };
type Payload = { rows: Row[]; save: boolean; mode: "fill" | "save" };

const tauri = (globalThis as {
  __TAURI__?: {
    core?: { invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
    event?: { listen?: (event: string, cb: (e: { payload: unknown }) => void) => Promise<unknown> };
  };
}).__TAURI__;
const invoke = (cmd: string, args?: Record<string, unknown>) => tauri?.core?.invoke?.(cmd, args);

const rowsEl = document.getElementById("rows")!;

const MARK = `<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path fill="currentColor" d="M7 10V7a5 5 0 0 1 10 0v3h1.2A1.8 1.8 0 0 1 20 11.8v8.4a1.8 1.8 0 0 1-1.8 1.8H5.8A1.8 1.8 0 0 1 4 20.2v-8.4A1.8 1.8 0 0 1 5.8 10H7Zm2 0h6V7a3 3 0 0 0-6 0v3Z"/></svg>`;
const ARROW = `<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path fill="currentColor" d="M11 5h2v10.2l3.6-3.6L18 13l-6 6-6-6 1.4-1.4L11 15.2V5Z"/></svg>`;

function button(row: Row, kind: "login" | "save" | "quiet"): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = `row ${kind === "login" ? "" : kind}`;
  b.innerHTML = `<span class="mark">${kind === "save" ? ARROW : MARK}</span><span class="txt"><b></b><span></span></span>`;
  b.querySelector("b")!.textContent = row.title;
  const sub = b.querySelector(".txt span");
  if (sub) sub.textContent = row.sub;
  b.onclick = () => {
    if (row.id === "__save") void invoke("appfill_save");
    else if (row.id === "__quiet") void invoke("appfill_hide");
    else void invoke("appfill_pick", { id: row.id });
  };
  return b;
}

function render(p: Payload) {
  const out: HTMLElement[] = p.rows.map((r) => button(r, r.id === "__save" ? "save" : "login"));
  // Something was typed and Vault has no login for it yet: one row to keep it.
  if (p.mode === "fill" && p.save) {
    out.push(button({ id: "__save", title: "Save this login to Vault", sub: "For this app as well as its website" }, "save"));
  }
  // A typed sign-in the vault doesn't have: one row to keep it, one to leave it.
  if (p.mode === "save") out.push(button({ id: "__quiet", title: "Not now", sub: "Vault won't ask again for this sign-in" }, "quiet"));
  rowsEl.replaceChildren(...out);
}

void tauri?.event?.listen?.("fill-rows", (e) => render(e.payload as Payload));
addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    void invoke("appfill_hide");
  }
});
// Loading is hidden until the first list arrives.
