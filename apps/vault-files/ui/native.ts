// What differs per device: where the other half of the PIN lives, fingerprint or face, and saving outside the app.
// Android: MainActivity.kt's bridge. iPhone: src-tauri/src/lib.rs. A browser: marobotic.dev keeps the half, and
// WebAuthn's PRF extension gives a key only after the fingerprint or face (Windows Hello, Touch ID).
import { fromBase64, open, seal, toBase64 } from "@marobotic/crypto";
import { inApp, isAndroid, isIos } from "../../vault/ui/platform.ts";
import { ApiError, type Api } from "../src/api.ts";

type Bridge = {
  pinSet(verifier: string, share: string): void; pinOpen(verifier: string): string; pinClear(): void;
  bioState(): string; bioSave(id: number, secret: string): void; bioOpen(id: number): void; bioClear(): void;
  saveBegin(name: string, type: string): string; saveChunk(b64: string): boolean; saveEnd(ok: boolean): void;
};
const droid = (globalThis as { VaultFilesAndroid?: Bridge }).VaultFilesAndroid;
const invoke = (globalThis as { __TAURI__?: { core: { invoke<T>(cmd: string, args?: object): Promise<T> } } }).__TAURI__?.core.invoke;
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
    else if (ios) await invoke!("pin_set", { verifier, share });
    else await net.pinSet(device, verifier, share);
  },
  async open(net: Api, device: string, verifier: string): Promise<string> {
    if (android || ios) {
      const r = JSON.parse(android ? droid!.pinOpen(verifier) : await invoke!<string>("pin_open", { verifier })) as { share?: string; left?: number };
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
    else if (ios) await invoke!("pin_clear");
    else await net.pinClear(device);
  },
};

const rnd = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const b64 = (s: string) => fromBase64(s) as Uint8Array<ArrayBuffer>;
const prfKey = async (c: Credential | null) => {
  const out = (c as PublicKeyCredential | null)?.getClientExtensionResults().prf?.results?.first;
  return out ? new Uint8Array(await crypto.subtle.digest("SHA-256", out as ArrayBuffer)) : null;
};
const prfAsk = (cred: string, salt: string) => navigator.credentials.get({ publicKey: {
  challenge: rnd(32), allowCredentials: [{ type: "public-key", id: b64(cred), transports: ["internal"] }], userVerification: "required", extensions: { prf: { eval: { first: b64(salt) } } } } }).then(prfKey);

/** Fingerprint, face or Windows Hello. What `save` returns is kept with the account on this device and given to `open`. */
export const bio = {
  name: isIos ? "Face ID" : isAndroid ? "Fingerprint" : /Windows/.test(navigator.userAgent) ? "Windows Hello" : /Mac/.test(navigator.userAgent) ? "Touch ID" : "Fingerprint",
  async available(): Promise<boolean> {
    if (android) return droid!.bioState() !== "unavailable";
    if (ios) return true;
    return !!globalThis.PublicKeyCredential && location.protocol === "https:" && PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => false);
  },
  async save(email: string, box: Uint8Array): Promise<string> {
    if (android) { await ask((id) => droid!.bioSave(id, toBase64(box))); return "native"; }
    if (ios) { await invoke!("bio_save", { secret: toBase64(box) }); return "native"; }
    const salt = toBase64(rnd(32));
    const made = (await navigator.credentials.create({ publicKey: {
      challenge: rnd(32), rp: { name: "Vault-Files", id: location.hostname }, user: { id: rnd(16), name: email, displayName: email },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "discouraged" }, extensions: { prf: { eval: { first: b64(salt) } } } } })) as PublicKeyCredential;
    const cred = toBase64(new Uint8Array(made.rawId)), key = (await prfKey(made)) ?? (await prfAsk(cred, salt));
    if (!key) throw new Error(`${bio.name} in this browser can't protect a key. The PIN still works.`);
    return JSON.stringify({ cred, salt, sealed: seal(key, box, "bio") });
  },
  async open(saved: string): Promise<Uint8Array> {
    if (android) return fromBase64(await ask((id) => droid!.bioOpen(id)));
    if (ios) return fromBase64(await invoke!<string>("bio_open"));
    const s = JSON.parse(saved) as { cred: string; salt: string; sealed: string }, key = await prfAsk(s.cred, s.salt);
    if (!key) throw new Error("cancelled");
    return open(key, s.sealed, "bio");
  },
  async clear() { if (android) droid!.bioClear(); else if (ios) await invoke!("bio_clear"); },
};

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
