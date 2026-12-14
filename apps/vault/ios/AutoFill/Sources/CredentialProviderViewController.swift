// Vault's AutoFill extension: iOS opens it for a password field's key, a suggestion in the QuickType bar,
// "Passwords" in the keyboard, a site asking for a passkey (signing in or making one) and a 2FA code
// field. Every password, passkey and code goes through Face ID (or the passcode): the full list sits in the
// Keychain behind it (VaultShared.swift). The lists here come from the hints (no secrets): what fits the
// site first, then everything with a search.
import AuthenticationServices
import LocalAuthentication
import UIKit

final class CredentialProviderViewController: ASCredentialProviderViewController, UITableViewDataSource, UITableViewDelegate, UISearchBarDelegate {
  private enum Row {
    case login(VaultLogin)
    case passkey(VaultPasskey)
    case code(VaultCode)
  }

  private enum Mode { case passwords, passkeys, codes }

  private var hints: VaultIndex?
  private var mode = Mode.passwords
  private var domain = ""
  private var forSite: [Row] = []
  private var all: [Row] = []
  private var query = ""
  private var clientDataHash = Data()        // the passkey sign-in being answered
  private var allowed: Set<String> = []      // credential ids the site accepts (base64url), empty = any
  private let table = UITableView(frame: .zero, style: .insetGrouped)
  private let search = UISearchBar()
  private let note = UILabel()
  private var busy = false
  private var direct = false   // opened for one QuickType suggestion: no list behind it

  private static let purple = UIColor(red: 0x98 / 255, green: 0x68 / 255, blue: 0xb4 / 255, alpha: 1)

  // ---------------------------------------------------------------- the lists
  override func prepareCredentialList(for serviceIdentifiers: [ASCredentialServiceIdentifier]) {
    load(serviceIdentifiers, mode: .passwords)
  }

  /** A site asking for a passkey (and a password field next to it): its passkeys first, then logins. */
  override func prepareCredentialList(for serviceIdentifiers: [ASCredentialServiceIdentifier], requestParameters: ASPasskeyCredentialRequestParameters) {
    clientDataHash = requestParameters.clientDataHash
    allowed = Set(requestParameters.allowedCredentials.map(b64url))
    domain = requestParameters.relyingPartyIdentifier
    load(serviceIdentifiers, mode: .passkeys)
  }

  /** A 2FA code field: the site's codes first, then every code. */
  @available(iOS 18.0, *)
  override func prepareOneTimeCodeCredentialList(for serviceIdentifiers: [ASCredentialServiceIdentifier]) {
    load(serviceIdentifiers, mode: .codes)
  }

  private func load(_ ids: [ASCredentialServiceIdentifier], mode: Mode) {
    self.mode = mode
    VaultStore.refreshIdentities()
    hints = VaultStore.hints()
    if domain.isEmpty { domain = ids.first.map(vaultDomain) ?? "" }
    if let h = hints {
      switch mode {
      case .passwords, .passkeys:
        var seen = Set<String>()
        let siteLogins = ids.flatMap { h.logins(for: vaultDomain($0)) }.filter { seen.insert($0.id).inserted }
        let keys = mode == .passkeys ? passkeys(h).filter { $0.rpId == domain && (allowed.isEmpty || allowed.contains($0.credentialId)) } : []
        forSite = keys.map(Row.passkey) + siteLogins.map(Row.login)
        all = h.logins.sorted { $0.who.localizedCaseInsensitiveCompare($1.who) == .orderedAscending }.map(Row.login)
      case .codes:
        var seen = Set<String>()
        forSite = ids.flatMap { h.codes(for: vaultDomain($0)) }.filter { seen.insert($0.record).inserted }.map(Row.code)
        all = h.codes.sorted { $0.title.localizedCaseInsensitiveCompare($1.title) == .orderedAscending }.map(Row.code)
      }
    }
    buildList()
  }

  /** The vault's passkeys plus the ones made here that the app hasn't taken in yet. */
  private func passkeys(_ index: VaultIndex) -> [VaultPasskey] {
    let have = Set(index.passkeys.map(\.credentialId))
    return index.passkeys + VaultStore.pending().compactMap { VaultIndex.passkey($0, secrets: false) }.filter { !have.contains($0.credentialId) }
  }

  private func buildList() {
    view.backgroundColor = .systemGroupedBackground
    view.tintColor = Self.purple
    let bar = UINavigationBar()
    let item = UINavigationItem(title: "Vault")
    item.leftBarButtonItem = UIBarButtonItem(barButtonSystemItem: .cancel, target: self, action: #selector(cancel))
    bar.setItems([item], animated: false)
    search.placeholder = mode == .codes ? "Search codes" : "Search logins"
    search.searchBarStyle = .minimal
    search.delegate = self
    table.dataSource = self
    table.delegate = self
    table.keyboardDismissMode = .onDrag
    note.numberOfLines = 0
    note.textAlignment = .center
    note.textColor = .secondaryLabel
    note.font = .preferredFont(forTextStyle: .body)
    note.text = hints == nil ? "Open Vault and sign in once on this iPhone. Your logins, passkeys and codes show here after that." : ""
    note.isHidden = hints != nil
    for v in [bar, search, table, note] as [UIView] {
      v.translatesAutoresizingMaskIntoConstraints = false
      view.addSubview(v)
    }
    let g = view.safeAreaLayoutGuide
    NSLayoutConstraint.activate([
      bar.topAnchor.constraint(equalTo: g.topAnchor), bar.leadingAnchor.constraint(equalTo: view.leadingAnchor), bar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      search.topAnchor.constraint(equalTo: bar.bottomAnchor), search.leadingAnchor.constraint(equalTo: g.leadingAnchor, constant: 8), search.trailingAnchor.constraint(equalTo: g.trailingAnchor, constant: -8),
      table.topAnchor.constraint(equalTo: search.bottomAnchor), table.leadingAnchor.constraint(equalTo: view.leadingAnchor), table.trailingAnchor.constraint(equalTo: view.trailingAnchor), table.bottomAnchor.constraint(equalTo: view.bottomAnchor),
      note.centerYAnchor.constraint(equalTo: g.centerYAnchor), note.leadingAnchor.constraint(equalTo: g.leadingAnchor, constant: 32), note.trailingAnchor.constraint(equalTo: g.trailingAnchor, constant: -32),
    ])
    table.isHidden = hints == nil
    search.isHidden = hints == nil
    table.reloadData()
  }

  private func key(_ r: Row) -> String {
    switch r {
    case .login(let l): return "l:" + l.id
    case .passkey(let p): return p.record
    case .code(let c): return c.record
    }
  }

  private func matches(_ r: Row, _ q: String) -> Bool {
    switch r {
    case .login(let l): return [l.name, l.username, l.email].contains { $0.lowercased().contains(q) } || l.hosts.contains { $0.lowercased().contains(q) }
    case .passkey(let p): return p.username.lowercased().contains(q) || p.rpId.contains(q)
    case .code(let c): return c.title.lowercased().contains(q) || c.account.lowercased().contains(q) || c.hosts.contains { $0.lowercased().contains(q) }
    }
  }

  private var shownAll: [Row] {
    let q = query.trimmingCharacters(in: .whitespaces).lowercased()
    let ids = Set(forSite.map(key))
    if q.isEmpty { return all.filter { !ids.contains(key($0)) } }
    return (forSite.filter { if case .passkey = $0 { return true } else { return false } } + all).filter { matches($0, q) }
  }

  private var showSite: Bool { query.isEmpty && !forSite.isEmpty }

  func numberOfSections(in tableView: UITableView) -> Int { showSite ? 2 : 1 }

  func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
    if showSite && section == 0 { return domain.isEmpty ? "For this site" : "For \(domain)" }
    if !query.isEmpty { return "Found" }
    return mode == .codes ? "All codes" : "All logins"
  }

  func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
    showSite && section == 0 ? forSite.count : shownAll.count
  }

  private func row(at path: IndexPath) -> Row {
    showSite && path.section == 0 ? forSite[path.row] : shownAll[path.row]
  }

  func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
    let cell = tableView.dequeueReusableCell(withIdentifier: "row") ?? UITableViewCell(style: .subtitle, reuseIdentifier: "row")
    let symbol: String
    switch row(at: indexPath) {
    case .login(let l):
      cell.textLabel?.text = l.who
      cell.detailTextLabel?.text = [l.name, l.hosts.first ?? ""].filter { !$0.isEmpty && $0 != l.who }.joined(separator: "  ·  ")
      symbol = "key.fill"
    case .passkey(let p):
      cell.textLabel?.text = p.username.isEmpty ? p.rpId : p.username
      cell.detailTextLabel?.text = "Passkey  ·  \(p.rpId)"
      symbol = "person.badge.key.fill"
    case .code(let c):
      cell.textLabel?.text = c.title.isEmpty ? c.account : c.title
      cell.detailTextLabel?.text = c.title.isEmpty ? "" : c.account
      symbol = "clock.badge.checkmark"
    }
    cell.detailTextLabel?.textColor = .secondaryLabel
    cell.imageView?.image = UIImage(systemName: symbol)
    cell.imageView?.tintColor = Self.purple
    return cell
  }

  func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
    tableView.deselectRow(at: indexPath, animated: true)
    switch row(at: indexPath) {
    case .login(let l): fill(l.id)
    case .passkey(let p): signIn(p.record, credentialId: p.credentialId)
    case .code(let c): fillCode(c.record)
    }
  }

  func searchBar(_ searchBar: UISearchBar, textDidChange searchText: String) {
    query = searchText
    table.reloadData()
  }

  @objc private func cancel() {
    extensionContext.cancelRequest(withError: NSError(domain: ASExtensionErrorDomain, code: ASExtensionError.userCanceled.rawValue))
  }

  private func fail(_ code: ASExtensionError.Code) {
    extensionContext.cancelRequest(withError: NSError(domain: ASExtensionErrorDomain, code: code.rawValue))
  }

  /** Face ID opens the full list (off the main thread), then `use` runs on the main thread with it. */
  private func opened(_ prompt: String, _ use: @escaping (VaultIndex) -> Void) {
    if busy { return }
    busy = true
    DispatchQueue.global(qos: .userInitiated).async {
      let opened = VaultStore.open(prompt: prompt)
      DispatchQueue.main.async {
        self.busy = false
        switch opened {
        case .ok(let index): use(index)
        case .cancelled: if self.direct { self.fail(.userCanceled) }   // straight from QuickType: nothing else to show
        case .missing: self.fail(.credentialIdentityNotFound)
        case .failed: self.fail(.failed)
        }
      }
    }
  }

  // ---------------------------------------------------------------- passwords
  private func fill(_ id: String) {
    opened("Fill your password from Vault") { index in
      guard let l = index.logins.first(where: { $0.id == id }) else { return self.fail(.credentialIdentityNotFound) }
      self.extensionContext.completeRequest(withSelectedCredential: ASPasswordCredential(user: l.signInName, password: l.password), completionHandler: nil)
    }
  }

  // ---------------------------------------------------------------- passkeys: signing in
  private func signIn(_ record: String, credentialId: String) {
    opened("Sign in with your passkey from Vault") { index in
      let made = VaultStore.pending().compactMap { VaultIndex.passkey($0, secrets: true) }
      guard let p = (index.passkeys + made).first(where: { $0.record == record || $0.credentialId == credentialId }),
            let cred = unb64url(p.credentialId) else { return self.fail(.credentialIdentityNotFound) }
      do {
        let s = try VaultPasskeys.sign(p, clientDataHash: self.clientDataHash)
        let answer = ASPasskeyAssertionCredential(userHandle: unb64url(p.userHandle) ?? Data(), relyingParty: p.rpId, signature: s.signature,
                                                  clientDataHash: self.clientDataHash, authenticatorData: s.authenticatorData, credentialID: cred)
        self.extensionContext.completeAssertionRequest(using: answer, completionHandler: nil)
      } catch {
        self.fail(.failed)
      }
    }
  }

  // ---------------------------------------------------------------- 2FA codes
  private func fillCode(_ record: String) {
    opened("Fill your 2FA code from Vault") { index in
      guard let c = index.codes.first(where: { $0.record == record }), let otp = c.otp else { return self.fail(.credentialIdentityNotFound) }
      if #available(iOS 18.0, *) {
        self.extensionContext.completeOneTimeCodeRequest(using: ASOneTimeCodeCredential(code: otp.code()), completionHandler: nil)
      } else {
        self.fail(.failed)
      }
    }
  }

  // ---------------------------------------------------------------- straight from a QuickType suggestion
  /** Never without Face ID, so iOS shows this extension for it. */
  override func provideCredentialWithoutUserInteraction(for credentialRequest: ASCredentialRequest) {
    fail(.userInteractionRequired)
  }

  /** After that: Face ID, then the picked login, passkey or code. */
  override func prepareInterfaceToProvideCredential(for credentialRequest: ASCredentialRequest) {
    view.backgroundColor = .systemGroupedBackground
    direct = true
    let record = credentialRequest.credentialIdentity.recordIdentifier ?? ""
    switch credentialRequest.type {
    case .passkeyAssertion:
      guard let r = credentialRequest as? ASPasskeyCredentialRequest, let id = r.credentialIdentity as? ASPasskeyCredentialIdentity else { return fail(.failed) }
      clientDataHash = r.clientDataHash
      signIn(record, credentialId: b64url(id.credentialID))
    case .password:
      fill(record)
    default:
      if record.hasPrefix("code:") || record.hasPrefix("otp:") { fillCode(record) } else { fail(.failed) }
    }
  }

  // ---------------------------------------------------------------- passkeys: a site making one
  /** "Save a passkey in Vault": Face ID, then a new ES256 passkey; the app takes it into the vault next time it opens. */
  override func prepareInterface(forPasskeyRegistration registrationRequest: ASCredentialRequest) {
    view.backgroundColor = .systemGroupedBackground
    guard let r = registrationRequest as? ASPasskeyCredentialRequest, let id = r.credentialIdentity as? ASPasskeyCredentialIdentity else { return fail(.failed) }
    if !r.supportedAlgorithms.isEmpty && !r.supportedAlgorithms.contains(ASCOSEAlgorithmIdentifier.ES256) { return fail(.failed) }
    let ctx = LAContext()
    ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Save a passkey for \(id.relyingPartyIdentifier) in Vault") { ok, _ in
      DispatchQueue.main.async {
        guard ok else { return self.fail(.userCanceled) }
        let made = VaultPasskeys.create(rpId: id.relyingPartyIdentifier, userName: id.userName, userHandle: id.userHandle)
        VaultStore.addPending(made.item)
        VaultStore.refreshIdentities()
        let answer = ASPasskeyRegistrationCredential(relyingParty: id.relyingPartyIdentifier, clientDataHash: r.clientDataHash,
                                                     credentialID: made.credentialID, attestationObject: made.attestationObject)
        self.extensionContext.completeRegistrationRequest(using: answer, completionHandler: nil)
      }
    }
  }

  /** Turned on under Settings > AutoFill & Passwords: fill the QuickType lists straight away. */
  override func prepareInterfaceForExtensionConfiguration() {
    VaultStore.refreshIdentities()
    extensionContext.completeExtensionConfigurationRequest()
  }
}
