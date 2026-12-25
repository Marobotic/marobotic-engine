// An app, not a page in a browser (Maro, 2026-12-25): what a web view does by itself and an app doesn't. Text boxes keep
// their own editing. Only preventDefault, never stopPropagation: the apps open their own menus and drags from these events.
// The iPhone's part is native: ios/app_shell.rs.
const typingIn = (t: EventTarget | null) => {
  const el = t instanceof Element ? t : t instanceof Node ? t.parentElement : null;
  return !!el?.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])");
};

/** `readable`: what may still be selected and copied (a recovery kit, a letter). */
export function appShell(readable = "") {
  const free = (t: EventTarget | null) => typingIn(t) || !!(readable && t instanceof Node && (t instanceof Element ? t : t.parentElement)?.closest(readable));
  addEventListener("contextmenu", (e) => { if (!free(e.target)) e.preventDefault(); });
  addEventListener("selectstart", (e) => { if (!free(e.target)) e.preventDefault(); });
  // pictures and links; an app's own drags are on elements marked draggable
  addEventListener("dragstart", (e) => { if (!(e.target as Element | null)?.closest?.("[draggable=true]") && !free(e.target)) e.preventDefault(); });
  for (const name of ["gesturestart", "gesturechange"]) document.addEventListener(name, (e) => e.preventDefault(), { passive: false });
  // reload, print, find, save, view source, zoom, back and forward
  addEventListener("keydown", (e) => {
    const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
    if (k === "f5" || k === "f3" || k === "f7" || (mod && ["r", "p", "g", "f", "s", "u", "j", "+", "-", "=", "0"].includes(k)) || (e.altKey && (k === "arrowleft" || k === "arrowright"))) e.preventDefault();
  });
  addEventListener("wheel", (e) => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
}
