// Letterbox's icons: the Marochy set, plus the mail ones it lacks, drawn on the same grid (24 px, square caps).
import { icon as kit } from "../../../packages/ui/marochy2/icons.js";

const MAIL: Record<string, string> = {
  mail: '<path d="M3.5 5.5h17v13h-17z M3.5 6l8.5 7 8.5-7"/>',
  "mail-open": '<path d="M3.5 9.5v10h17v-10L12 3.5z M3.5 9.5l8.5 6 8.5-6"/>',
  inbox: '<path d="M6 4.5h12l2.5 8.5v6.5h-17V13z M3.5 13h5l1.5 3h4l1.5-3h5"/>',
  reply: '<path d="M10 5.5L4 11.5l6 6 M4.5 11.5h9a6 6 0 0 1 6 6v1.5"/>',
  forward: '<path d="M14 5.5l6 6-6 6 M19.5 11.5h-9a6 6 0 0 0-6 6v1.5"/>',
  ban: '<circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/>',
  archive: '<path d="M3.5 4.5h17v4.5h-17z M5 9v10.5h14V9 M10 13h4"/>',
  menu: '<path d="M4 6.5h16 M4 12h16 M4 17.5h16"/>',
  signout: '<path d="M14 4.5H5.5v15H14 M10 12h10 M16 8l4 4-4 4"/>',
  accounts: '<path d="M7 9.5h13.5v10H7z M7 10l6.75 5.5L20.5 10 M4 15.5v-10h12.5"/>',
  tag: '<path d="M3.5 3.5h8l9 9-8 8-9-9z"/><path class="f" d="M7.5 7.5h2v2h-2z"/>',
  "eye-off": '<path d="M9.5 6a9 9 0 0 1 2.5-.5C18 5.5 21.5 12 21.5 12a17 17 0 0 1-3 3.8 M6 7.8A17 17 0 0 0 2.5 12S6 18.5 12 18.5a9 9 0 0 0 4-1 M4 4l16 16"/>',
};
export function icon(name: string, cls = ""): SVGSVGElement {
  const e = kit(name, cls);
  if (MAIL[name]) e.innerHTML = MAIL[name]!;
  return e;
}

/** Someone without a photo: a figure in the squares Letterbox's envelope is drawn in. Never an initial (Maro, 2026-12-27). */
export function figure(): SVGSVGElement {
  const e = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  e.setAttribute("viewBox", "0 0 9 9");
  e.setAttribute("class", "figure");
  e.setAttribute("aria-hidden", "true");
  e.innerHTML = '<path fill="var(--gold)" d="M3 1h3v3H3z"/><path fill="var(--accent)" d="M2 5h5v1h1v3H1V6h1z"/>';
  return e;
}

/** Puts `name`'s icon in front of (or in place of) what `node` says. */
export function label(node: HTMLElement, name: string, text = ""): void {
  node.replaceChildren(icon(name), ...(text ? [document.createTextNode(text)] : []));
}

/** Every <i data-i="name"> in the page becomes that icon. */
export function drawIcons(root: ParentNode = document): void {
  for (const i of root.querySelectorAll<HTMLElement>("i[data-i]")) {
    const e = icon(i.dataset.i!, i.className);
    if (i.id) e.id = i.id;
    i.replaceWith(e);
  }
}

// Where a mailbox is from: each provider's own logo, from its own site (icons/mail), only ever to name the provider.
export function mark(provider: string): HTMLElement {
  const box = document.createElement("span");
  box.className = `mark ${provider}`;
  const img = new Image();
  img.alt = "";
  img.src = `icons/mail/${provider}.svg`;
  box.append(img);
  return box;
}
