// Shared by Vault's app and its AutoFill extension (both targets compile this file).
//
// The app hands over the same list Android's autofill gets (ui/main.ts refreshAutofill, AutofillStore.kt).
// Two copies stay in the Keychain group the app and the extension share (keychain-access-groups has one
// entry, so it is the default group of both):
//  - "hints": names, usernames and sites only - no password - readable once the iPhone has been unlocked
//    since it started, for the list in the extension and the QuickType bar;
//  - "index": the full list, behind Face ID (or the iPhone's passcode). Reading it is the Face ID prompt.
// Matching follows AutofillStore.kt (registrable domain, the multi-part suffixes and same-sign-in groups
// from domains.ts that come in `rules`).
import AuthenticationServices
import CryptoKit
import Foundation
import LocalAuthentication
import Security

struct VaultLogin {
  let id: String
  let name: String
  let username: String
  let email: String
  let password: String
  let hosts: [String]
  let uses: Int
  /** What the list shows big and what fills the sign-in name: the email when there is one, else the username. */
  var who: String { !email.isEmpty ? email : (!username.isEmpty ? username : name) }
  var signInName: String { !email.isEmpty ? email : username }
}

struct VaultIndex {
  let logins: [VaultLogin]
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
    logins = (json["logins"] as? [[String: Any]] ?? []).compactMap { l in
      guard let id = l["id"] as? String else { return nil }
      return VaultLogin(
        id: id, name: l["name"] as? String ?? "", username: l["username"] as? String ?? "",
        email: l["email"] as? String ?? "", password: secrets ? (l["password"] as? String ?? "") : "",
        hosts: l["hosts"] as? [String] ?? [], uses: l["uses"] as? Int ?? 0)
    }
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
}

/** The site a request is for: a domain as it comes, or the host of a URL. */
func vaultDomain(_ id: ASCredentialServiceIdentifier) -> String {
  if id.type == .URL, let host = URL(string: id.identifier)?.host { return host.lowercased() }
  if id.type == .URL, let host = URL(string: "https://" + id.identifier)?.host { return host.lowercased() }
  return id.identifier.lowercased()
}

enum VaultStore {
  static let service = "dev.marobotic.vault.autofill"
  static let hintsAccount = "hints"
  static let indexAccount = "index"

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

  /** From the app: the vault is open, here is the list (ui/main.ts refreshAutofill). Only logins are kept;
   *  rewritten only when it changed, then the QuickType bar's list is refreshed. */
  static func save(payload: Data) -> Bool {
    guard let full = json(payload) else { return false }
    let logins = (full["logins"] as? [[String: Any]] ?? []).map { l -> [String: Any] in
      ["id": l["id"] ?? "", "name": l["name"] ?? "", "username": l["username"] ?? "", "email": l["email"] ?? "",
       "password": l["password"] ?? "", "hosts": l["hosts"] ?? [], "uses": l["uses"] ?? 0]
    }
    let rules = full["rules"] as? [String: Any] ?? [:]
    let keptRules: [String: Any] = ["multi": rules["multi"] ?? [], "groups": rules["groups"] ?? []]
    guard let index = try? JSONSerialization.data(withJSONObject: ["rules": keptRules, "logins": logins], options: [.sortedKeys]) else { return false }
    let sum = SHA256.hash(data: index).map { String(format: "%02x", $0) }.joined()
    let hintLogins = logins.map { l -> [String: Any] in var h = l; h.removeValue(forKey: "password"); return h }
    guard let hints = try? JSONSerialization.data(withJSONObject: ["rules": keptRules, "logins": hintLogins, "sum": sum], options: [.sortedKeys]) else { return false }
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

  enum Opened { case ok(VaultIndex), cancelled, missing, failed(OSStatus) }

  /** The full list: brings up Face ID. Blocks, so never on the main thread. */
  static func open(prompt: String) -> Opened {
    let (data, status) = read(indexAccount, prompt: prompt)
    switch status {
    case errSecSuccess: return json(data).map { .ok(VaultIndex(json: $0, secrets: true)) } ?? .missing
    case errSecUserCanceled, errSecAuthFailed: return .cancelled
    case errSecItemNotFound: return .missing
    default: return .failed(status)
    }
  }

  /** Signed out of Vault on this iPhone: nothing is kept for autofill any more. */
  static func forget() {
    SecItemDelete(item(indexAccount) as CFDictionary)
    SecItemDelete(item(hintsAccount) as CFDictionary)
    ASCredentialIdentityStore.shared.removeAllCredentialIdentities(nil)
  }

  /** The QuickType bar's list (no passwords in it): one entry per login and site. Only when Vault is on. */
  static func refreshIdentities() {
    guard let index = hints() else { return }
    let store = ASCredentialIdentityStore.shared
    store.getState { state in
      guard state.isEnabled else { return }
      var ids: [ASPasswordCredentialIdentity] = []
      for l in index.logins {
        var sites = Set<String>()
        for h in l.hosts where !h.isEmpty && !h.contains(" ") {
          sites.insert(h.lowercased())
          sites.insert(index.registrable(h))
        }
        for s in sites {
          let id = ASPasswordCredentialIdentity(serviceIdentifier: ASCredentialServiceIdentifier(identifier: s, type: .domain), user: l.who, recordIdentifier: l.id)
          id.rank = l.uses
          ids.append(id)
        }
      }
      store.replaceCredentialIdentities(with: ids, completion: nil)
    }
  }
}
