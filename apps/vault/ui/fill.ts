// The list beside a sign-in field in another Windows app. It mirrors the extension popup while
// remaining non-activating: appfill_win.rs forwards navigation keys and keeps focus in the target.
import { entryIcon } from "./widgets.ts";

type Row = { id: string; title: string; sub: string; site: string };
type Payload = { rows: Row[]; save: boolean; mode: "fill" | "save" };

const tauri = (globalThis as {
  __TAURI__?: {
    core?: { invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
    event?: { listen?: (event: string, cb: (e: { payload: unknown }) => void) => Promise<unknown> };
  };
}).__TAURI__;
const invoke = (cmd: string, args?: Record<string, unknown>) => tauri?.core?.invoke?.(cmd, args);

const rowsEl = document.getElementById("rows")!;
const updateDpi = () => {
  const scale = Math.max(window.devicePixelRatio || 1, 1);
  document.documentElement.style.setProperty("--fill-unit", `${1 / scale}px`);
};
updateDpi();
window.addEventListener("resize", updateDpi, { passive: true });
const ARROW = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M11 5h2v10.2l3.6-3.6L18 13l-6 6-6-6 1.4-1.4L11 15.2V5Z"/></svg>`;
const CLOSE = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="m18.3 7.1-1.4-1.4L12 10.6 7.1 5.7 5.7 7.1l4.9 4.9-4.9 4.9 1.4 1.4 4.9-4.9 4.9 4.9 1.4-1.4-4.9-4.9z"/></svg>`;

let buttons: HTMLButtonElement[] = [];
let selected = -1;

function choose(row: Row) {
  if (row.id === "__save") void invoke("appfill_save");
  else if (row.id === "__quiet") void invoke("appfill_hide");
  else void invoke("appfill_pick", { id: row.id });
}

function select(index: number) {
  if (!buttons.length) return;
  selected = (index + buttons.length) % buttons.length;
  buttons.forEach((button, i) => {
    const active = i === selected;
    button.classList.toggle("selected", active);
    button.setAttribute("aria-selected", String(active));
  });
  rowsEl.setAttribute("aria-activedescendant", buttons[selected]!.id);
}

function navigate(key: "up" | "down" | "enter") {
  if (!buttons.length) return;
  if (key === "enter") {
    const index = selected < 0 ? 0 : selected;
    buttons[index]!.click();
  } else if (key === "down") {
    select(selected + 1);
  } else {
    select(selected < 0 ? buttons.length - 1 : selected - 1);
  }
}

function button(row: Row, kind: "login" | "save" | "quiet", index: number): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.id = `fill-option-${index}`;
  b.className = `row ${kind === "login" ? "" : kind}`;
  b.setAttribute("role", "option");
  b.setAttribute("aria-selected", "false");
  b.innerHTML = `<span class="tile-slot"></span><span class="txt"><b></b><span></span></span>`;
  const title = b.querySelector("b")!;
  const sub = b.querySelector(".txt span")!;
  title.textContent = row.title;
  sub.textContent = row.sub;

  const slot = b.querySelector(".tile-slot")!;
  if (kind === "login" || row.site) {
    slot.replaceWith(entryIcon(row.title, row.site));
  } else {
    const mark = document.createElement("span");
    mark.className = "tile mark";
    mark.innerHTML = kind === "save" ? ARROW : CLOSE;
    slot.replaceWith(mark);
  }
  b.onpointermove = () => select(index);
  b.onclick = () => {
    select(index);
    choose(row);
  };
  return b;
}

function render(payload: Payload) {
  const site = payload.rows.find((row) => row.site)?.site ?? "";
  const rows: { row: Row; kind: "login" | "save" | "quiet" }[] = payload.rows.map((row) => ({
    row,
    kind: row.id === "__save" ? "save" : "login",
  }));
  if (payload.mode === "fill" && payload.save) {
    rows.push({
      row: { id: "__save", title: "Save this login to Vault", sub: "For this app and its website", site },
      kind: "save",
    });
  }
  if (payload.mode === "save") {
    rows.push({ row: { id: "__quiet", title: "Not now", sub: "Vault won't ask again for this sign-in", site }, kind: "quiet" });
  }
  selected = -1;
  buttons = rows.map(({ row, kind }, index) => button(row, kind, index));
  rowsEl.removeAttribute("aria-activedescendant");
  rowsEl.replaceChildren(...buttons);
}

void tauri?.event?.listen?.("fill-rows", (event) => render(event.payload as Payload));
void tauri?.event?.listen?.("fill-nav", (event) => {
  const key = Number(event.payload);
  if (key === 1) navigate("up");
  else if (key === 2) navigate("down");
  else if (key === 3) navigate("enter");
});

addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    void invoke("appfill_hide");
  } else if (event.key === "ArrowUp" || event.key === "ArrowDown" || event.key === "Enter") {
    event.preventDefault();
    navigate(event.key === "ArrowUp" ? "up" : event.key === "ArrowDown" ? "down" : "enter");
  }
});
