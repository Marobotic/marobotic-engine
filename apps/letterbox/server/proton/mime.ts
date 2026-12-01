// Just enough MIME to read a decrypted PGP/MIME body (Proton MIMEType "multipart/mixed"): headers, nested
// multiparts, base64 and quoted-printable, charsets, and filenames. Proton's own clients parse these themselves too.

export type Part = {
  headers: Record<string, string>;
  type: string;                       // lower case, e.g. "text/html"
  params: Record<string, string>;     // content-type parameters (lower-case names)
  disposition: string;                // "inline", "attachment" or ""
  filename: string;
  cid: string;                        // Content-ID without <>
  body: Buffer;                       // decoded (transfer encoding undone)
  parts: Part[];
};

// =?charset?B|Q?text?= in headers (RFC 2047).
export function decodeWords(s: string): string {
  return s.replace(/\?=\s+=\?/g, "?==?").replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (m, cs: string, enc: string, text: string) => {
    try {
      const bytes = enc.toUpperCase() === "B" ? Buffer.from(text, "base64") : qp(text.replace(/_/g, " "));
      return charset(bytes, cs);
    } catch { return m; }
  });
}

export function charset(bytes: Buffer, cs = "utf-8"): string {
  try { return new TextDecoder(cs.trim().toLowerCase() || "utf-8").decode(bytes); } catch { return bytes.toString("utf8"); }
}

function qp(s: string): Buffer {
  const out: number[] = [];
  const t = s.replace(/=\r?\n/g, "");
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (c === "=" && /^[0-9A-Fa-f]{2}$/.test(t.slice(i + 1, i + 3))) { out.push(parseInt(t.slice(i + 1, i + 3), 16)); i += 2; }
    else out.push(t.charCodeAt(i) & 0xff);
  }
  return Buffer.from(out);
}

// %XX escapes into the bytes they stand for (RFC 2231 values).
const pct = (s: string) => Buffer.from(s.replace(/%([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))), "latin1");

/** `value; a=b; c="d"` into the value and its parameters, with RFC 2231 `name*=utf-8''...` and `name*0=` joined. */
export function headerParams(h: string): { value: string; params: Record<string, string> } {
  const [value = "", ...rest] = h.match(/(?:[^;"]|"(?:[^"\\]|\\.)*")+/g) ?? [""];
  const params: Record<string, string> = {};
  const pieces: Record<string, string[]> = {};
  for (const p of rest) {
    const eq = p.indexOf("=");
    if (eq < 0) continue;
    let name = p.slice(0, eq).trim().toLowerCase();
    let v = p.slice(eq + 1).trim();
    if (v.startsWith('"')) v = v.slice(1, -1).replace(/\\(.)/g, "$1");
    const cont = /^(.+?)\*(\d+)\*?$/.exec(name);
    if (cont) { (pieces[cont[1]!] ??= [])[Number(cont[2])] = v; continue; }
    if (name.endsWith("*")) {
      name = name.slice(0, -1);
      const m = /^([^']*)'[^']*'(.*)$/.exec(v);
      if (m) v = charset(pct(m[2]!), m[1] || "utf-8");
    }
    params[name] = v;
  }
  for (const [name, list] of Object.entries(pieces)) {
    const joined = list.join("");
    const m = /^([^']*)'[^']*'(.*)$/.exec(joined);
    params[name] = m ? charset(pct(m[2]!), m[1] || "utf-8") : joined;
  }
  return { value: value.trim().toLowerCase(), params };
}

export function parseMime(raw: Buffer): Part {
  const text = raw.toString("latin1");
  const split = /\r?\n\r?\n/.exec(text);
  const head = split ? text.slice(0, split.index) : text;
  const bodyStart = split ? split.index + split[0].length : text.length;
  const headers: Record<string, string> = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const c = line.indexOf(":");
    if (c > 0) headers[line.slice(0, c).trim().toLowerCase()] ??= line.slice(c + 1).trim();
  }
  const ct = headerParams(headers["content-type"] ?? "text/plain");
  const cd = headerParams(headers["content-disposition"] ?? "");
  const rawBody = raw.subarray(Buffer.byteLength(text.slice(0, bodyStart), "latin1"));
  const part: Part = {
    headers, type: ct.value || "text/plain", params: ct.params, disposition: cd.value,
    filename: decodeWords(cd.params.filename ?? ct.params.name ?? ""),
    cid: (headers["content-id"] ?? "").replace(/^\s*<|>\s*$/g, ""), body: Buffer.alloc(0), parts: [],
  };
  if (part.type.startsWith("multipart/") && ct.params.boundary) {
    const b = ct.params.boundary;
    const lines = rawBody.toString("latin1").split(/\r?\n/);
    let cur: string[] | null = null;
    for (const line of lines) {
      if (line.startsWith(`--${b}`)) {
        if (cur) part.parts.push(parseMime(Buffer.from(cur.join("\r\n"), "latin1")));
        if (line.startsWith(`--${b}--`)) break;
        cur = [];
        continue;
      }
      cur?.push(line);
    }
    return part;
  }
  const cte = (headers["content-transfer-encoding"] ?? "").toLowerCase().trim();
  part.body = cte === "base64" ? Buffer.from(rawBody.toString("latin1").replace(/[^A-Za-z0-9+/=]/g, ""), "base64")
    : cte === "quoted-printable" ? qp(rawBody.toString("latin1"))
    : rawBody;
  return part;
}

/** Every leaf part, depth first, in the order they come. */
export function leaves(p: Part): Part[] {
  return p.parts.length || p.type.startsWith("multipart/") ? p.parts.flatMap(leaves) : [p];
}

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
export const textToHtml = (s: string) => `<div style="white-space:pre-wrap">${escapeHtml(s)}</div>`;

/** The readable body of a MIME tree: its first HTML part, else its first text part, plus which leaves those were. */
export function mimeBody(root: Part): { html: string; used: Set<Part> } {
  const all = leaves(root).filter((p) => p.disposition !== "attachment" && !p.filename);
  const html = all.find((p) => p.type === "text/html");
  const plain = all.find((p) => p.type === "text/plain");
  const used = new Set<Part>();
  if (html) {
    used.add(html);
    if (plain) used.add(plain);   // its alternative
    return { html: charset(html.body, html.params.charset), used };
  }
  if (plain) {
    used.add(plain);
    return { html: textToHtml(charset(plain.body, plain.params.charset)), used };
  }
  return { html: "", used };
}
