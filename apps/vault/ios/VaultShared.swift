// Shared by Vault's app and its AutoFill extension (both targets compile this file).
//
// The app hands over the same list Android's autofill gets (ui/main.ts refreshAutofill, AutofillStore.kt).
// Two copies stay in the Keychain group the app and the extension share (keychain-access-groups has one
// entry, so it is the default group of both):
//  - "hints": names, usernames, sites, code names and passkey accounts only - no password, code secret or
//    passkey key - readable once the iPhone has been unlocked since it started, for the lists in the
//    extension and the QuickType bar;
//  - "index": the full list, behind Face ID (or the iPhone's passcode). Reading it is the Face ID prompt.
// A third item, "pending", holds passkeys the extension made for a site until the app takes them into the
// vault (ui/main.ts takeAndroidSaves), the same way Android hands its new passkeys over.
// Matching follows AutofillStore.kt (registrable domain, the multi-part suffixes and same-sign-in groups
// from domains.ts that come in `rules`). Passkeys are made and used like src/passkeys.ts and Passkeys.kt:
// ES256, the "synced" flags, counter 0, Vault's AAGUID, so one made here works everywhere else.
import AuthenticationServices
import CryptoKit
import Foundation
import LocalAuthentication
import Security

// ------------------------------------------------------------------ bytes
func b64url(_ d: Data) -> String {
  d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
}

func unb64url(_ s: String) -> Data? {
  var t = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
  while t.count % 4 != 0 { t += "=" }
  return Data(base64Encoded: t)
}

func base32(_ s: String) -> Data {
  let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")
  var bits = 0, value = 0
  var out = Data()
  for ch in s.uppercased() where ch != "=" && ch != " " && ch != "-" {
    guard let i = alphabet.firstIndex(of: ch) else { continue }
    value = (value << 5) | i
    bits += 5
    if bits >= 8 {
      out.append(UInt8((value >> (bits - 8)) & 0xff))
      bits -= 8
    }
  }
  return out
}

// ------------------------------------------------------------------ what the vault hands over
struct VaultOtp {
  let secret: String
  let digits: Int
  let period: Int
  let algorithm: String

  init?(_ j: Any?) {
    guard let o = j as? [String: Any], let secret = o["secret"] as? String, !secret.isEmpty else { return nil }
    self.secret = secret
    digits = o["digits"] as? Int ?? 6
    period = max(1, o["period"] as? Int ?? 30)
    algorithm = (o["algorithm"] as? String ?? "SHA1").uppercased()
  }

  /** The code right now (RFC 6238), the same as packages/otp totp(). */
  func code(at date: Date = Date()) -> String {
    let key = SymmetricKey(data: base32(secret))
    var counter = UInt64(date.timeIntervalSince1970 / Double(period)).bigEndian
    let msg = Data(bytes: &counter, count: 8)
    let mac: [UInt8]
    switch algorithm {
    case "SHA256": mac = Array(HMAC<SHA256>.authenticationCode(for: msg, using: key))
    case "SHA512": mac = Array(HMAC<SHA512>.authenticationCode(for: msg, using: key))
    default: mac = Array(HMAC<Insecure.SHA1>.authenticationCode(for: msg, using: key))
    }
    let off = Int(mac[mac.count - 1] & 0x0f)
    let bin = (UInt32(mac[off]) & 0x7f) << 24 | UInt32(mac[off + 1]) << 16 | UInt32(mac[off + 2]) << 8 | UInt32(mac[off + 3])
    var mod: UInt32 = 1
    for _ in 0..<min(max(digits, 1), 9) { mod *= 10 }
    let n = String(bin % mod)
    return String(repeating: "0", count: max(0, digits - n.count)) + n
  }
}

struct VaultLogin {
  let id: String
  let name: String
  let username: String
  let email: String
  let password: String
  let hosts: [String]
  let uses: Int
  let hasOtp: Bool
  let otp: VaultOtp?
  /** What the list shows big and what fills the sign-in name: the email when there is one, else the username. */
  var who: String { !email.isEmpty ? email : (!username.isEmpty ? username : name) }
  var signInName: String { !email.isEmpty ? email : username }
}

/** A 2FA code on its own (not part of a login), or a login's code: one row in the codes list. */
struct VaultCode {
  let record: String       // "code:<id>" or "otp:<login id>": the QuickType identity's record id
  let title: String
  let account: String
  let hosts: [String]
  let otp: VaultOtp?
}

struct VaultPasskey {
  let id: String
  let rpId: String
  let credentialId: String   // base64url
  let userHandle: String     // base64url
  let username: String
  let privateKeyPkcs8: String  // base64url; empty in the hints
  var record: String { "pk:" + id }
}

struct VaultIndex {
  let logins: [VaultLogin]
  let codes: [VaultCode]
  let passkeys: [VaultPasskey]
  let multi: Set<String>
  let groups: [String: String]

  init(json: [String: Any], secrets: Bool) {
    let rules = json["rules"] as? [String: Any] ?? [:]
    multi = Set(rules["multi"] as? [String] ?? [])
    var g: [String: String] = [:]
    for group in rules["groups"] as? [[String]] ?? [] {
      guard let first = group.first else { continue }
      for site in group { g[site] = first }
    }
    groups = g
    let ls: [VaultLogin] = (json["logins"] as? [[String: Any]] ?? []).compactMap { l in
      guard let id = l["id"] as? String else { return nil }
      return VaultLogin(
        id: id, name: l["name"] as? String ?? "", username: l["username"] as? String ?? "",
        email: l["email"] as? String ?? "", password: secrets ? (l["password"] as? String ?? "") : "",
        hosts: l["hosts"] as? [String] ?? [], uses: l["uses"] as? Int ?? 0,
        hasOtp: l["otp"] != nil || (l["hasOtp"] as? Bool ?? false), otp: secrets ? VaultOtp(l["otp"]) : nil)
    }
    logins = ls
    var cs: [VaultCode] = (json["codes"] as? [[String: Any]] ?? []).compactMap { c in
      guard let id = c["id"] as? String else { return nil }
      return VaultCode(record: "code:" + id, title: c["issuer"] as? String ?? "", account: c["account"] as? String ?? "",
                       hosts: c["hosts"] as? [String] ?? [], otp: secrets ? VaultOtp(c["otp"]) : nil)
    }
    for l in ls where l.hasOtp {
      cs.append(VaultCode(record: "otp:" + l.id, title: l.name, account: l.who, hosts: l.hosts, otp: l.otp))
    }
    codes = cs
    passkeys = (json["passkeys"] as? [[String: Any]] ?? []).compactMap { VaultIndex.passkey($0, secrets: secrets) }
  }

  static func passkey(_ p: [String: Any], secrets: Bool) -> VaultPasskey? {
    guard let id = p["id"] as? String ?? p["credentialId"] as? String, let rp = p["rpId"] as? String,
          let cred = p["credentialId"] as? String else { return nil }
    return VaultPasskey(id: id, rpId: rp, credentialId: cred, userHandle: p["userHandle"] as? String ?? "",
                        username: p["username"] as? String ?? "", privateKeyPkcs8: secrets ? (p["privateKeyPkcs8"] as? String ?? "") : "")
  }

  // ---------------------------------------------------------------- matching (AutofillStore.kt)
  func registrable(_ host: String) -> String {
    var h = host.lowercased()
    while h.hasSuffix(".") { h.removeLast() }
    if h.hasPrefix("www.") { h.removeFirst(4) }
    let parts = h.split(separator: ".").map(String.init)
    if parts.count < 2 || parts.allSatisfy({ Int($0) != nil }) { return h }
    let last2 = parts.suffix(2).joined(separator: ".")
    return parts.count > 2 && multi.contains(last2) ? parts.suffix(3).joined(separator: ".") : last2
  }

  func siteKey(_ host: String) -> String {
    let r = registrable(host)
    return groups[r] ?? r
  }

  /** The logins for a site, best first (most used, then the exact host). */
  func logins(for domain: String) -> [VaultLogin] {
    let key = siteKey(domain)
    var host = domain.lowercased()
    if host.hasPrefix("www.") { host.removeFirst(4) }
    return logins.filter { l in l.hosts.contains { siteKey($0) == key } }
      .sorted { a, b in a.uses != b.uses ? a.uses > b.uses : (a.hosts.contains(host) && !b.hosts.contains(host)) }
  }

  func codes(for domain: String) -> [VaultCode] {
    let key = siteKey(domain)
    return codes.filter { c in c.hosts.contains { siteKey($0) == key } }
  }

  /** The sites a list of hosts is offered for in the QuickType bar: each host and its registrable domain. */
  func sites(_ hosts: [String]) -> Set<String> {
    var s = Set<String>()
    for h in hosts where !h.isEmpty && !h.contains(" ") {
      s.insert(h.lowercased())
      s.insert(registrable(h))
    }
    return s
  }
}

/** The site a request is for: a domain as it comes, or the host of a URL. */
func vaultDomain(_ id: ASCredentialServiceIdentifier) -> String {
  if id.type == .URL, let host = URL(string: id.identifier)?.host { return host.lowercased() }
  if id.type == .URL, let host = URL(string: "https://" + id.identifier)?.host { return host.lowercased() }
  return id.identifier.lowercased()
}

// ------------------------------------------------------------------ passkeys (src/passkeys.ts, Passkeys.kt)
enum VaultPasskeys {
  /** Vault's authenticator model id (passkeys.ts AAGUID). */
  static let aaguid = Data([0xdc, 0xa3, 0xe0, 0xbd, 0xa9, 0xb2, 0x42, 0x9e, 0x80, 0x7c, 0xb6, 0xaf, 0x9e, 0x3b, 0x9b, 0x4a])

  indirect enum Cbor {
    case int(Int), text(String), bytes(Data), map([(Cbor, Cbor)])
  }

  private static func head(_ major: UInt8, _ n: Int) -> Data {
    let m = major << 5
    if n < 24 { return Data([m | UInt8(n)]) }
    if n < 0x100 { return Data([m | 24, UInt8(n)]) }
    if n < 0x10000 { return Data([m | 25, UInt8(n >> 8), UInt8(n & 0xff)]) }
    return Data([m | 26, UInt8((n >> 24) & 0xff), UInt8((n >> 16) & 0xff), UInt8((n >> 8) & 0xff), UInt8(n & 0xff)])
  }

  static func cbor(_ v: Cbor) -> Data {
    switch v {
    case .int(let n): return n >= 0 ? head(0, n) : head(1, -1 - n)
    case .text(let s): let b = Data(s.utf8); return head(3, b.count) + b
    case .bytes(let b): return head(2, b.count) + b
    case .map(let pairs):
      var out = head(5, pairs.count)
      for (k, x) in pairs { out += cbor(k); out += cbor(x) }
      return out
    }
  }

  /** UP UV BE BS, plus AT when a new credential is attached; counter 0. */
  static func authData(_ rpId: String, attested: Data? = nil) -> Data {
    let flags: UInt8 = 0x01 | 0x04 | 0x08 | 0x10 | (attested != nil ? 0x40 : 0)
    var d = Data(SHA256.hash(data: Data(rpId.utf8)))
    d.append(contentsOf: [flags, 0, 0, 0, 0])
    if let attested { d.append(attested) }
    return d
  }

  /** WebCrypto and Java keep passkeys as PKCS#8; CryptoKit's DER is PKCS#8 too, but a bare SEC1 key is wrapped. */
  static func pkcs8(_ der: Data) -> Data {
    if der.count > 2, der[der.startIndex] == 0x30, der[der.startIndex + 1] == 0x77 {
      let prefix: [UInt8] = [0x30, 0x81, 0x87, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
                             0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x04, 0x6d]
      return Data(prefix) + der
    }
    return der
  }

  struct Signed { let authenticatorData: Data; let signature: Data }

  /** Signs a sign-in: ES256 over authenticatorData || clientDataHash, DER signature. */
  static func sign(_ p: VaultPasskey, clientDataHash: Data) throws -> Signed {
    guard let der = unb64url(p.privateKeyPkcs8) else { throw NSError(domain: "Vault", code: 1) }
    let key = try P256.Signing.PrivateKey(derRepresentation: der)
    let ad = authData(p.rpId)
    let sig = try key.signature(for: ad + clientDataHash)
    return Signed(authenticatorData: ad, signature: sig.derRepresentation)
  }

  struct Made { let item: [String: Any]; let credentialID: Data; let attestationObject: Data }

  /** A new passkey: the vault item (as the app stores it) and the attestation ("none") for the site. */
  static func create(rpId: String, userName: String, userHandle: Data) -> Made {
    let key = P256.Signing.PrivateKey()
    let raw = key.publicKey.rawRepresentation    // x || y, 32 bytes each
    let x = raw.prefix(32), y = raw.suffix(32)
    let cose = cbor(.map([(.int(1), .int(2)), (.int(3), .int(-7)), (.int(-1), .int(1)), (.int(-2), .bytes(Data(x))), (.int(-3), .bytes(Data(y)))]))
    var credId = Data(count: 16)
    _ = credId.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 16, $0.baseAddress!) }
    let attested = aaguid + Data([UInt8(credId.count >> 8), UInt8(credId.count & 0xff)]) + credId + cose
    let ad = authData(rpId, attested: attested)
    let att = cbor(.map([(.text("fmt"), .text("none")), (.text("attStmt"), .map([])), (.text("authData"), .bytes(ad))]))
    let item: [String: Any] = [
      "type": "passkey", "rpId": rpId, "credentialId": b64url(credId), "userHandle": b64url(userHandle),
      "username": userName, "displayName": "", "rpName": rpId, "created": Int(Date().timeIntervalSince1970 * 1000),
      "counter": 0, "privateKeyPkcs8": b64url(pkcs8(key.derRepresentation)),
    ]
    return Made(item: item, credentialID: credId, attestationObject: att)
  }
}

// ------------------------------------------------------------------ the Keychain copies
enum VaultStore {
  static let service = "dev.marobotic.vault.autofill"
  static let hintsAccount = "hints"
  static let indexAccount = "index"
  static let pendingAccount = "pending"
  static let mailAccount = "mail"   // the marobotic session, for Letterbox's emailed codes (readable without Face ID, this device only)

  private static func item(_ account: String) -> [String: Any] {
    [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
  }

  @discardableResult
  private static func write(_ account: String, _ data: Data, sealed: Bool) -> OSStatus {
    SecItemDelete(item(account) as CFDictionary)
    var add = item(account)
    add[kSecValueData as String] = data
    if sealed {
      guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, .userPresence, nil) else { return errSecParam }
      add[kSecAttrAccessControl as String] = access
    } else {
      add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    }
    return SecItemAdd(add as CFDictionary, nil)
  }

  /** `prompt` nil: never shows Face ID (the item must be readable without it). */
  private static func read(_ account: String, prompt: String?) -> (Data?, OSStatus) {
    var q = item(account)
    q[kSecReturnData as String] = true
    q[kSecMatchLimit as String] = kSecMatchLimitOne
    if let prompt {
      let ctx = LAContext()
      ctx.localizedReason = prompt
      q[kSecUseAuthenticationContext as String] = ctx
    }
    var out: CFTypeRef?
    let status = SecItemCopyMatching(q as CFDictionary, &out)
    return (status == errSecSuccess ? out as? Data : nil, status)
  }

  private static func json(_ data: Data?) -> [String: Any]? {
    guard let data else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
  }

  /** From the app: the vault is open, here is the list (ui/main.ts refreshAutofill): logins (with their 2FA
   *  code), codes and passkeys. Rewritten only when it changed, then the QuickType bar's list is refreshed. */
  static func save(payload: Data) -> Bool {
    guard let full = json(payload) else { return false }
    if let s = full["mailSession"] as? String, !s.isEmpty, mailSession() != s { write(mailAccount, Data(s.utf8), sealed: false) }
    let logins = (full["logins"] as? [[String: Any]] ?? []).map { l -> [String: Any] in
      var o: [String: Any] = ["id": l["id"] ?? "", "name": l["name"] ?? "", "username": l["username"] ?? "", "email": l["email"] ?? "",
                              "password": l["password"] ?? "", "hosts": l["hosts"] ?? [], "uses": l["uses"] ?? 0]
      if let otp = l["otp"] { o["otp"] = otp }
      return o
    }
    let codes = (full["codes"] as? [[String: Any]] ?? []).map { c -> [String: Any] in
      ["id": c["id"] ?? "", "issuer": c["issuer"] ?? "", "account": c["account"] ?? "", "hosts": c["hosts"] ?? [String](), "otp": c["otp"] ?? [String: Any]()]
    }
    let passkeys = (full["passkeys"] as? [[String: Any]] ?? []).map { p -> [String: Any] in
      ["id": p["id"] ?? "", "rpId": p["rpId"] ?? "", "credentialId": p["credentialId"] ?? "", "userHandle": p["userHandle"] ?? "",
       "username": p["username"] ?? "", "privateKeyPkcs8": p["privateKeyPkcs8"] ?? ""]
    }
    let rules = full["rules"] as? [String: Any] ?? [:]
    let keptRules: [String: Any] = ["multi": rules["multi"] ?? [], "groups": rules["groups"] ?? []]
    let whole: [String: Any] = ["rules": keptRules, "logins": logins, "codes": codes, "passkeys": passkeys]
    guard let index = try? JSONSerialization.data(withJSONObject: whole, options: [.sortedKeys]) else { return false }
    let sum = SHA256.hash(data: index).map { String(format: "%02x", $0) }.joined()
    let hintLogins = logins.map { l -> [String: Any] in
      var h = l
      h.removeValue(forKey: "password")
      if h.removeValue(forKey: "otp") != nil { h["hasOtp"] = true }
      return h
    }
    let hintCodes = codes.map { c -> [String: Any] in var h = c; h.removeValue(forKey: "otp"); return h }
    let hintPasskeys = passkeys.map { p -> [String: Any] in var h = p; h.removeValue(forKey: "privateKeyPkcs8"); return h }
    let hintsObj: [String: Any] = ["rules": keptRules, "logins": hintLogins, "codes": hintCodes, "passkeys": hintPasskeys, "sum": sum]
    guard let hints = try? JSONSerialization.data(withJSONObject: hintsObj, options: [.sortedKeys]) else { return false }
    if (json(read(hintsAccount, prompt: nil).0)?["sum"] as? String) == sum, present(indexAccount) { refreshIdentities(); return true }
    guard write(indexAccount, index, sealed: true) == errSecSuccess else { return false }
    guard write(hintsAccount, hints, sealed: false) == errSecSuccess else { return false }
    refreshIdentities()
    return true
  }

  /** Whether an item is there, without opening it (no Face ID). */
  static func present(_ account: String) -> Bool {
    var q = item(account)
    q[kSecReturnAttributes as String] = true
    let ctx = LAContext()
    ctx.interactionNotAllowed = true
    q[kSecUseAuthenticationContext as String] = ctx
    var out: CFTypeRef?
    let status = SecItemCopyMatching(q as CFDictionary, &out)
    return status == errSecSuccess || status == errSecInteractionNotAllowed
  }

  static func hints() -> VaultIndex? {
    guard let j = json(read(hintsAccount, prompt: nil).0) else { return nil }
    return VaultIndex(json: j, secrets: false)
  }

  enum Opened { case ok(VaultIndex), cancelled, missing, failed(String) }

  /** The full list: one Face ID check, then the item read with that same check (like vault_quick_unlock_open).
   *  iOS cuts the check short while the AutoFill sheet is still coming up (systemCancel / appCancel /
   *  notInteractive): that is tried again here, so only the person's own Cancel counts as cancelled
   *  (Maro 2026-12-16: a QuickType suggestion gave a black sheet for a second, then nothing).
   *  Blocks, so never on the main thread. */
  static func open(prompt: String) -> Opened {
    for attempt in 1...4 {
      let ctx = LAContext()
      ctx.localizedReason = prompt
      let done = DispatchSemaphore(value: 0)
      var ok = false
      var err: NSError?
      ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: prompt) { success, error in
        ok = success
        err = error as NSError?
        done.signal()
      }
      done.wait()
      if !ok {
        let code = LAError.Code(rawValue: err?.code ?? 0)
        if (code == .systemCancel || code == .appCancel || code == .notInteractive) && attempt < 4 {
          Thread.sleep(forTimeInterval: 0.5)
          continue
        }
        if code == .userCancel || code == .userFallback { return .cancelled }
        return .failed("Face ID \(err?.code ?? 0)")
      }
      var q = item(indexAccount)
      q[kSecReturnData as String] = true
      q[kSecMatchLimit as String] = kSecMatchLimitOne
      q[kSecUseAuthenticationContext as String] = ctx
      var out: CFTypeRef?
      let status = SecItemCopyMatching(q as CFDictionary, &out)
      switch status {
      case errSecSuccess: return json(out as? Data).map { .ok(VaultIndex(json: $0, secrets: true)) } ?? .missing
      case errSecUserCanceled: return .cancelled
      case errSecItemNotFound: return .missing
      default: return .failed("Keychain \(status)")
      }
    }
    return .failed("Face ID kept being stopped by iOS")
  }

  // ---------------------------------------------------------------- passkeys made in the extension
  /** The passkeys made here that the app hasn't taken into the vault yet (full items, keys included). */
  static func pending() -> [[String: Any]] {
    guard let d = read(pendingAccount, prompt: nil).0 else { return [] }
    return (try? JSONSerialization.jsonObject(with: d)) as? [[String: Any]] ?? []
  }

  static func addPending(_ entry: [String: Any]) {
    let all = pending() + [entry]
    guard let d = try? JSONSerialization.data(withJSONObject: all) else { return }
    SecItemDelete(item(pendingAccount) as CFDictionary)
    var add = item(pendingAccount)
    add[kSecValueData as String] = d
    add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    SecItemAdd(add as CFDictionary, nil)
  }

  /** For the app: the pending passkeys as JSON, and the list emptied (they are in the vault from now on). */
  static func takePending() -> String {
    let all = pending()
    if !all.isEmpty { SecItemDelete(item(pendingAccount) as CFDictionary) }
    guard let d = try? JSONSerialization.data(withJSONObject: all) else { return "[]" }
    return String(data: d, encoding: .utf8) ?? "[]"
  }

  static func mailSession() -> String? {
    guard let d = read(mailAccount, prompt: nil).0, let s = String(data: d, encoding: .utf8), !s.isEmpty else { return nil }
    return s
  }

  /** Signed out of Vault on this iPhone: nothing is kept for autofill any more. */
  static func forget() {
    SecItemDelete(item(indexAccount) as CFDictionary)
    SecItemDelete(item(hintsAccount) as CFDictionary)
    SecItemDelete(item(mailAccount) as CFDictionary)
    ASCredentialIdentityStore.shared.removeAllCredentialIdentities(nil)
  }

  /** The QuickType bar's lists (no secrets in them): logins per site, passkeys per site, 2FA codes per site.
   *  Only when Vault is on. */
  static func refreshIdentities() {
    guard let index = hints() else { return }
    let extra = pending().compactMap { VaultIndex.passkey($0, secrets: false) }
    let store = ASCredentialIdentityStore.shared
    store.getState { state in
      guard state.isEnabled else { return }
      var passwords: [ASPasswordCredentialIdentity] = []
      for l in index.logins {
        for s in index.sites(l.hosts) {
          let id = ASPasswordCredentialIdentity(serviceIdentifier: ASCredentialServiceIdentifier(identifier: s, type: .domain), user: l.who, recordIdentifier: l.id)
          id.rank = l.uses
          passwords.append(id)
        }
      }
      guard #available(iOS 17.0, *) else {
        store.replaceCredentialIdentities(with: passwords, completion: nil)
        return
      }
      var all: [any ASCredentialIdentity] = passwords
      for p in index.passkeys + extra {
        guard let cred = unb64url(p.credentialId) else { continue }
        all.append(ASPasskeyCredentialIdentity(relyingPartyIdentifier: p.rpId, userName: p.username, credentialID: cred,
                                               userHandle: unb64url(p.userHandle) ?? Data(), recordIdentifier: p.record))
      }
      if #available(iOS 18.0, *) {
        for c in index.codes {
          for s in index.sites(c.hosts) {
            all.append(ASOneTimeCodeCredentialIdentity(serviceIdentifier: ASCredentialServiceIdentifier(identifier: s, type: .domain),
                                                       label: c.account.isEmpty ? c.title : "\(c.title) (\(c.account))", recordIdentifier: c.record))
          }
        }
        // Every site Vault has a login for: "Code from your email" over its code fields (VaultMail, Letterbox).
        if mailSession() != nil {
          for s in index.sites(index.logins.flatMap(\.hosts)) {
            all.append(ASOneTimeCodeCredentialIdentity(serviceIdentifier: ASCredentialServiceIdentifier(identifier: s, type: .domain),
                                                       label: "Code from your email", recordIdentifier: VaultMail.record))
          }
        }
      }
      store.replaceCredentialIdentities(all, completion: nil)
    }
  }
}

// ------------------------------------------------------------------ codes from the person's email (Letterbox)
/** One emailed sign-in code (Letterbox's GET /api/codes, read from the last 15 minutes of Inbox mail). */
struct VaultMailCode {
  let key: String
  let domain: String   // the sender's host
  let code: String
  let time: Date
}

/** Sign-in codes from new mail, for the site being filled: Letterbox finds them in any site's mail; a code
 *  belongs to a site when its sender is that site (siteKey, the same as logins). Same as vault/src/mailcodes.ts. */
enum VaultMail {
  static let record = "mail:"
  static let base = "https://marobotic.dev/letterbox/api/codes"

  static func fetch(_ done: @escaping ([VaultMailCode]) -> Void) {
    guard let session = VaultStore.mailSession(), let url = URL(string: base) else { return done([]) }
    var req = URLRequest(url: url, timeoutInterval: 8)
    req.setValue("Bearer \(session)", forHTTPHeaderField: "Authorization")
    URLSession.shared.dataTask(with: req) { data, res, _ in
      var out: [VaultMailCode] = []
      if (res as? HTTPURLResponse)?.statusCode == 200, let data,
         let list = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["codes"] as? [[String: Any]] {
        for c in list {
          guard let key = c["key"] as? String, let code = c["code"] as? String, !code.isEmpty else { continue }
          out.append(VaultMailCode(key: key, domain: c["domain"] as? String ?? "", code: code,
                                   time: Date(timeIntervalSince1970: (c["time"] as? Double ?? 0) / 1000)))
        }
      }
      DispatchQueue.main.async { done(out.sorted { $0.time > $1.time }) }
    }.resume()
  }

  /** Letterbox stops offering it; `done` runs when it answered or after a few seconds, whichever is first. */
  static func used(_ key: String, _ done: @escaping () -> Void) {
    guard let session = VaultStore.mailSession(), let url = URL(string: base + "/used"),
          let body = try? JSONSerialization.data(withJSONObject: ["key": key]) else { return done() }
    var req = URLRequest(url: url, timeoutInterval: 3)
    req.httpMethod = "POST"
    req.httpBody = body
    req.setValue("Bearer \(session)", forHTTPHeaderField: "Authorization")
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.setValue("1", forHTTPHeaderField: "x-letterbox")
    var once = false
    let finish = { DispatchQueue.main.async { if !once { once = true; done() } } }
    URLSession.shared.dataTask(with: req) { _, _, _ in finish() }.resume()
    DispatchQueue.main.asyncAfter(deadline: .now() + 3) { finish() }
  }

  static func spaced(_ c: String) -> String { c.count == 6 ? "\(c.prefix(3)) \(c.suffix(3))" : c }
  static func ago(_ t: Date) -> String {
    let m = max(0, Int(Date().timeIntervalSince(t) / 60))
    return m < 1 ? "just now" : "\(m) min ago"
  }
}
