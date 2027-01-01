// What differs per device: where the other half of the PIN lives, fingerprint or face, and saving outside the app.
// Android: MainActivity.kt's bridge. iPhone: src-tauri/src/lib.rs. A browser: marobotic.dev keeps the half, and a passkey
// (from Vault, the phone, Windows Hello, a security key) can stand in for both the password and the PIN.
import { fromBase64, openText, seal, toBase64 } from "@marobotic/crypto";
import { inApp, isAndroid, isIos } from "../../vault/ui/platform.ts";
import { ApiError, type Api } from "../src/api.ts";

type Bridge = {
  pinSet(verifier: string, share: string): void; pinOpen(verifier: string): string; pinClear(): void;
  bioState(): string; bioSave(id: number, secret: string): void; bioOpen(id: number): void; bioClear(): void;
  screen?(on: boolean, bare: boolean): void;
  saveBegin(name: string, type: string): string; saveChunk(b64: string): boolean; saveEnd(ok: boolean): void;
};
const droid = (globalThis as { VaultFilesAndroid?: Bridge }).VaultFilesAndroid;
const tauri = (globalThis as { __TAURI__?: { core: { invoke<T>(cmd: string, args?: object): Promise<T> } } }).__TAURI__?.core;
/** The iPhone's side says what went wrong as plain text; everybody here reads an Error's message. */
const invoke = <T>(cmd: string, args?: object): Promise<T> => tauri!.invoke<T>(cmd, args).catch((e) => { throw e instanceof Error ? e : new Error(String(e)); });
export const ios = inApp && isIos, android = inApp && isAndroid && !!droid;

/** A wrong PIN (`left` tries), or `left` 0: the half is gone and only the password opens it now. */
export class WrongPin extends Error { left: number; constructor(left: number) { super(left ? "Wrong PIN" : "Too many wrong PINs"); this.left = left; } }

const answers = new Map<number, (d: { ok?: string; error?: string }) => void>();
let asked = 0;
addEventListener("vf-native", (e) => { const d = (e as CustomEvent).detail; answers.get(d.id)?.(d); answers.delete(d.id); });
const ask = (go: (id: number) => void) => new Promise<string>((ok, no) => { const id = ++asked; answers.set(id, (d) => (d.error ? no(new Error(d.error)) : ok(d.ok ?? ""))); go(id); });

export const half = {
  async set(net: Api, device: string, verifier: string, share: string) {
    if (android) droid!.pinSet(verifier, share);
    else if (ios) await invoke("pin_set", { verifier, share });
    else await net.pinSet(device, verifier, share);
  },
  async open(net: Api, device: string, verifier: string): Promise<string> {
    if (android || ios) {
      const r = JSON.parse(android ? droid!.pinOpen(verifier) : await invoke<string>("pin_open", { verifier })) as { share?: string; left?: number };
      if (r.share) return r.share;
      throw new WrongPin(r.left ?? 0);
    }
    try { return (await net.pinOpen(device, verifier)).share; }
    catch (e) {
      if (e instanceof ApiError && e.status === 403) throw new WrongPin(Number(e.body.left));
      if (e instanceof ApiError && e.status === 410) throw new WrongPin(0);
      throw e;
    }
  },
  async clear(net: Api, device: string) {
    if (android) droid!.pinClear();
    else if (ios) await invoke("pin_clear");
    else await net.pinClear(device);
  },
};

const rnd = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const SALT = new TextEncoder().encode("vault-files passkey v1");
const prfKey = async (c: PublicKeyCredential) => {
  const out = c.getClientExtensionResults().prf?.results?.first;
  return out ? new Uint8Array(await crypto.subtle.digest("SHA-256", out as ArrayBuffer)) : null;
};
const url64 = (b: ArrayBuffer) => toBase64(new Uint8Array(b));
const here = () => `${/Edg\//.test(navigator.userAgent) ? "Edge" : /Firefox/.test(navigator.userAgent) ? "Firefox" : /Chrome/.test(navigator.userAgent) ? "Chrome" : "Safari"} on ${/iPhone|iPad/.test(navigator.userAgent) ? "iPhone" : /Android/.test(navigator.userAgent) ? "Android" : /Windows/.test(navigator.userAgent) ? "Windows" : /Mac/.test(navigator.userAgent) ? "Mac" : "Linux"}`;

/** A passkey signs in, and through WebAuthn's PRF extension gives a key nobody else can make, marobotic.dev included. The
 *  account's file key is kept there sealed with it. */
export const passkey = {
  supported: !inApp && location.protocol === "https:" && !!globalThis.PublicKeyCredential,
  async make(net: Api, email: string, box: Uint8Array, have: string[]) {
    const made = (await navigator.credentials.create({ publicKey: {
      challenge: rnd(32), rp: { name: "Vault-Files", id: location.hostname }, user: { id: rnd(16), name: email, displayName: email },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }], excludeCredentials: have.map((id) => ({ type: "public-key", id: fromBase64(id) as Uint8Array<ArrayBuffer> })),
      authenticatorSelection: { userVerification: "required", residentKey: "required", requireResidentKey: true }, extensions: { prf: { eval: { first: SALT } } } } })) as PublicKeyCredential;
    // some give the key only when the passkey is used
    const key = (await prfKey(made)) ?? (made.getClientExtensionResults().prf?.enabled === false ? null : await navigator.credentials.get({ publicKey: {
      challenge: rnd(32), rpId: location.hostname, allowCredentials: [{ type: "public-key", id: made.rawId }], userVerification: "required", extensions: { prf: { eval: { first: SALT } } } } }).then((c) => prfKey(c as PublicKeyCredential)));
    const pub = (made.response as AuthenticatorAttestationResponse).getPublicKey();
    if (!key || !pub) throw new Error("Whatever made that passkey can't protect files with it. If it was Vault, update the Vault extension; otherwise save the passkey somewhere else.");
    await net.passkeyAdd({ id: url64(made.rawId), key: url64(pub), name: here(), sealed: seal(key, JSON.stringify({ email, box: toBase64(box) }), "passkey") });
  },
  async use(net: Api): Promise<{ email: string; session: string; box: Uint8Array }> {
    const { challenge } = await net.passkeyBegin();
    const c = (await navigator.credentials.get({ publicKey: { challenge: fromBase64(challenge) as Uint8Array<ArrayBuffer>, rpId: location.hostname, userVerification: "required", extensions: { prf: { eval: { first: SALT } } } } })) as PublicKeyCredential;
    const a = c.response as AuthenticatorAssertionResponse, r = await net.passkeyLogin({ id: url64(c.rawId), client: url64(a.clientDataJSON), auth: url64(a.authenticatorData), sig: url64(a.signature) });
    const key = await prfKey(c);
    if (!key) throw new Error("This browser didn't get the key from that passkey. Sign in with your password instead.");
    const o = JSON.parse(openText(key, r.sealed, "passkey")) as { email: string; box: string };
    return { email: o.email, session: r.session, box: fromBase64(o.box) };
  },
};

/** Fingerprint or face in the phone apps. What `save` returns is kept with the account on this device and given to `open`. */
export const bio = {
  name: isIos ? "Face ID" : "Fingerprint",
  available: () => ios || (android && droid!.bioState() !== "unavailable"),
  async save(_email: string, box: Uint8Array): Promise<string> {
    if (android) await ask((id) => droid!.bioSave(id, toBase64(box))); else await invoke("bio_save", { secret: toBase64(box) });
    return "native";
  },
  async open(_saved: string): Promise<Uint8Array> { return fromBase64(android ? await ask((id) => droid!.bioOpen(id)) : await invoke<string>("bio_open")); },
  async clear() { if (android) droid!.bioClear(); else if (ios) await invoke("bio_clear"); },
};

/** A photo or a video has the whole screen (`on`); `bare`: its controls are hidden, so the phone's clock and buttons go too. */
export function wholeScreen(on: boolean, bare: boolean) {
  if (android) droid!.screen?.(on, bare); else if (ios) void invoke("bare", { on: on && bare }).catch(() => {});
}

/** A readable copy outside the app: Downloads, or the iPhone's share sheet. */
export async function saveOutside(blob: Blob, name: string): Promise<string> {
  if (android) {
    const err = droid!.saveBegin(name, blob.type || "application/octet-stream");
    if (err) throw new Error(err);
    const step = 768 * 1024;   // a multiple of 3: the pieces of base64 join up
    try {
      for (let at = 0; at < blob.size; at += step) {
        const url = await new Promise<string>((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result as string); r.onerror = () => no(r.error); r.readAsDataURL(blob.slice(at, at + step)); });
        if (!droid!.saveChunk(url.slice(url.indexOf(",") + 1))) throw new Error("The phone couldn't save it.");
      }
    } catch (e) { droid!.saveEnd(false); throw e; }
    droid!.saveEnd(true);
    return "Saved in Downloads";
  }
  if (ios) {
    const file = new File([blob], name, { type: blob.type });
    try { await navigator.share({ files: [file] }); } catch (e) { if ((e as Error).name !== "AbortError") throw e; }
    return "";
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  return "";
}
