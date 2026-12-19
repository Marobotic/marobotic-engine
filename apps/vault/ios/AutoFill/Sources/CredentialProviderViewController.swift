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
    case mail(VaultMailCode, Bool)   // an emailed code (Letterbox); true = its sender is this site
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
  private var shown = false    // the sheet is on screen: Face ID only works from then on
  private var whenShown: (() -> Void)?
  private var retry: (() -> Void)?
  private let status = UILabel()
  private let again = UIButton(type: .system)
  private var mail: [Row] = []           // emailed codes, this site's first
  private var mailUntil = Date.distantPast
  private var mailWait = 0
  private var serviceIds: [ASCredentialServiceIdentifier] = []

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
    serviceIds = ids
    buildList()
    if mode == .codes { watchMail() }
  }

  // ---------------------------------------------------------------- codes from the person's email (Letterbox)
  /** Whether an emailed code's sender is the site being filled (its siteKey, like a login's). */
  private func ownSite(_ m: VaultMailCode) -> Bool {
    let rules = hints ?? VaultIndex(json: [:], secrets: false)
    let sender = rules.siteKey(m.domain)
    return !sender.isEmpty && ([domain] + serviceIds.map(vaultDomain)).contains { !$0.isEmpty && rules.siteKey($0) == sender }
  }

  /** Asks Letterbox every few seconds while the sheet is open (up to 3 minutes): a code can still be on its way. */
  private func watchMail(_ onChange: (() -> Void)? = nil) {
    mailUntil = Date().addingTimeInterval(180)
    pollMail(onChange)
  }

  private func pollMail(_ onChange: (() -> Void)?) {
    guard Date() < mailUntil, VaultStore.mailSession() != nil else { return }
    VaultMail.fetch { [weak self] list in
      guard let self else { return }
      let rows = list.map { Row.mail($0, self.ownSite($0)) }.sorted { a, b in
        if case .mail(_, let x) = a, case .mail(_, let y) = b { return x && !y }
        return false
      }
      if rows.map(self.key) != self.mail.map(self.key) {
        self.mail = rows
        if self.direct { onChange?() } else { self.table.reloadData() }
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in self?.pollMail(onChange) }
    }
  }

  /** An emailed code: straight into the field (it is already in the mail, so no Face ID), then Letterbox stops offering it. */
  private func fillMailCode(_ m: VaultMailCode) {
    mailUntil = .distantPast
    VaultMail.used(m.key) {
      if #available(iOS 18.0, *) {
        self.extensionContext.completeOneTimeCodeRequest(using: ASOneTimeCodeCredential(code: m.code), completionHandler: nil)
      } else {
        self.fail(.failed)
      }
    }
  }

  /** "Code from your email" in the QuickType bar: this site's newest emailed code, waited for if it hasn't come yet. */
  private func waitForMailCode() {
    say("Looking for the code \(domain.isEmpty ? "" : "from \(domain) ")in your email", retry: nil)
    let pick = { [weak self] () -> Void in
      guard let self else { return }
      for r in self.mail { if case .mail(let m, true) = r { return self.fillMailCode(m) } }
    }
    mailWait += 1
    let wait = mailWait
    watchMail {
      pick()
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 181) { [weak self] in
      guard let self, self.mailWait == wait, self.mailUntil != .distantPast else { return }
      self.say("No code from \(self.domain.isEmpty ? "this site" : self.domain) came to your email.", retry: { [weak self] in self?.waitForMailCode() })
    }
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
    case .mail(let m, _): return "m:" + m.key
    }
  }

  private func matches(_ r: Row, _ q: String) -> Bool {
    switch r {
    case .login(let l): return [l.name, l.username, l.email].contains { $0.lowercased().contains(q) } || l.hosts.contains { $0.lowercased().contains(q) }
    case .passkey(let p): return p.username.lowercased().contains(q) || p.rpId.contains(q)
    case .code(let c): return c.title.lowercased().contains(q) || c.account.lowercased().contains(q) || c.hosts.contains { $0.lowercased().contains(q) }
    case .mail(let m, _): return m.domain.contains(q)
    }
  }

  private var shownAll: [Row] {
    let q = query.trimmingCharacters(in: .whitespaces).lowercased()
    let ids = Set(forSite.map(key))
    if q.isEmpty { return all.filter { !ids.contains(key($0)) } }
    return (forSite.filter { if case .passkey = $0 { return true } else { return false } } + all).filter { matches($0, q) }
  }

  private var showSite: Bool { query.isEmpty && !forSite.isEmpty }

  /** Emailed codes (while not searching), then this site's, then the rest. */
  private var sections: [(title: String, rows: [Row])] {
    var out: [(title: String, rows: [Row])] = []
    if query.isEmpty && !mail.isEmpty { out.append(("From your email", mail)) }
    if showSite { out.append((domain.isEmpty ? "For this site" : "For \(domain)", forSite)) }
    out.append((!query.isEmpty ? "Found" : mode == .codes ? "All codes" : "All logins", shownAll))
    return out
  }

  func numberOfSections(in tableView: UITableView) -> Int { sections.count }

  func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? { sections[section].title }

  func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { sections[section].rows.count }

  private func row(at path: IndexPath) -> Row { sections[path.section].rows[path.row] }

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
    case .mail(let m, let own):
      cell.textLabel?.text = VaultMail.spaced(m.code)
      cell.detailTextLabel?.text = [m.domain, own ? "" : "another site", VaultMail.ago(m.time)].filter { !$0.isEmpty }.joined(separator: "  ·  ")
      symbol = "envelope.fill"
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
    case .mail(let m, _): fillMailCode(m)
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

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    shown = true
    let run = whenShown
    whenShown = nil
    run?()
  }

  /** Face ID started before the sheet is on screen gets cut short by iOS: wait for viewDidAppear. */
  private func afterShown(_ run: @escaping () -> Void) {
    if shown { run() } else { whenShown = run }
  }

  /** Face ID opens the full list (off the main thread), then `use` runs on the main thread with it.
   *  Nothing closes without a word: a failure stays on screen with its reason and Try again. */
  private func opened(_ prompt: String, _ use: @escaping (VaultIndex) -> Void) {
    if busy { return }
    busy = true
    let tryOpen = { [weak self] () -> Void in self?.opened(prompt, use) }
    afterShown {
      self.say("Waiting for Face ID", retry: nil)
      DispatchQueue.global(qos: .userInitiated).async {
        let opened = VaultStore.open(prompt: prompt)
        DispatchQueue.main.async {
          self.busy = false
          switch opened {
          case .ok(let index): use(index)
          case .cancelled:
            if self.direct { self.fail(.userCanceled) } else { self.say("", retry: nil) }
          case .missing:
            self.say("Vault's AutoFill list is out of date. Open Vault, sign in, then try again.", retry: tryOpen)
          case .failed(let why):
            self.say("Vault couldn't open your passwords (\(why)).", retry: tryOpen)
          }
        }
      }
    }
  }

  /** The screen behind a QuickType suggestion: the lock, what is happening, Try again and Cancel. */
  private func buildDirect() {
    view.backgroundColor = .systemGroupedBackground
    view.tintColor = Self.purple
    let lock = UIImageView(image: UIImage(systemName: "lock.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 40, weight: .semibold)))
    lock.tintColor = Self.purple
    lock.contentMode = .scaleAspectFit
    let title = UILabel()
    title.text = "Vault"
    title.font = .preferredFont(forTextStyle: .title2)
    title.adjustsFontForContentSizeCategory = true
    status.numberOfLines = 0
    status.textAlignment = .center
    status.textColor = .secondaryLabel
    status.font = .preferredFont(forTextStyle: .body)
    status.adjustsFontForContentSizeCategory = true
    var filled = UIButton.Configuration.filled()
    filled.title = "Try again"
    filled.baseBackgroundColor = Self.purple
    again.configuration = filled
    again.isHidden = true
    again.addTarget(self, action: #selector(tryAgain), for: .touchUpInside)
    let cancelButton = UIButton(type: .system)
    cancelButton.setTitle("Cancel", for: .normal)
    cancelButton.addTarget(self, action: #selector(cancel), for: .touchUpInside)
    let stack = UIStackView(arrangedSubviews: [lock, title, status, again, cancelButton])
    stack.axis = .vertical
    stack.alignment = .center
    stack.spacing = 14
    stack.setCustomSpacing(24, after: status)
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    let g = view.safeAreaLayoutGuide
    NSLayoutConstraint.activate([
      stack.centerYAnchor.constraint(equalTo: g.centerYAnchor),
      stack.leadingAnchor.constraint(equalTo: g.leadingAnchor, constant: 32),
      stack.trailingAnchor.constraint(equalTo: g.trailingAnchor, constant: -32),
      again.widthAnchor.constraint(greaterThanOrEqualToConstant: 180),
    ])
  }

  /** What the sheet says now; `retry` shows Try again. Over the list it is an alert. */
  private func say(_ text: String, retry: (() -> Void)?) {
    self.retry = retry
    if direct {
      status.text = text
      again.isHidden = retry == nil
    } else if !text.isEmpty && retry != nil {
      let alert = UIAlertController(title: "Vault", message: text, preferredStyle: .alert)
      alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
      alert.addAction(UIAlertAction(title: "Try again", style: .default) { _ in self.tryAgain() })
      present(alert, animated: true)
    }
  }

  @objc private func tryAgain() {
    let run = retry
    retry = nil
    run?()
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
    direct = true
    buildDirect()
    let record = credentialRequest.credentialIdentity.recordIdentifier ?? ""
    switch credentialRequest.type {
    case .passkeyAssertion:
      guard let r = credentialRequest as? ASPasskeyCredentialRequest, let id = r.credentialIdentity as? ASPasskeyCredentialIdentity else { return fail(.failed) }
      clientDataHash = r.clientDataHash
      signIn(record, credentialId: b64url(id.credentialID))
    case .password:
      fill(record)
    default:
      if record == VaultMail.record {
        domain = vaultDomain(credentialRequest.credentialIdentity.serviceIdentifier)
        hints = VaultStore.hints()
        waitForMailCode()
      } else if record.hasPrefix("code:") || record.hasPrefix("otp:") { fillCode(record) } else { fail(.failed) }
    }
  }

  // ---------------------------------------------------------------- passkeys: a site making one
  /** "Save a passkey in Vault": Face ID, then a new ES256 passkey; the app takes it into the vault next time it opens. */
  override func prepareInterface(forPasskeyRegistration registrationRequest: ASCredentialRequest) {
    direct = true
    buildDirect()
    guard let r = registrationRequest as? ASPasskeyCredentialRequest, let id = r.credentialIdentity as? ASPasskeyCredentialIdentity else { return fail(.failed) }
    if !r.supportedAlgorithms.isEmpty && !r.supportedAlgorithms.contains(ASCOSEAlgorithmIdentifier.ES256) { return fail(.failed) }
    register(r, id)
  }

  private func register(_ r: ASPasskeyCredentialRequest, _ id: ASPasskeyCredentialIdentity) {
    afterShown {
      self.say("Waiting for Face ID", retry: nil)
      self.check("Save a passkey for \(id.relyingPartyIdentifier) in Vault") { problem in
        if let problem {
          if problem == "cancel" { return self.fail(.userCanceled) }
          return self.say("Face ID didn't go through (\(problem)).", retry: { [weak self] in self?.register(r, id) })
        }
        let made = VaultPasskeys.create(rpId: id.relyingPartyIdentifier, userName: id.userName, userHandle: id.userHandle)
        VaultStore.addPending(made.item)
        VaultStore.refreshIdentities()
        let answer = ASPasskeyRegistrationCredential(relyingParty: id.relyingPartyIdentifier, clientDataHash: r.clientDataHash,
                                                     credentialID: made.credentialID, attestationObject: made.attestationObject)
        self.extensionContext.completeRegistrationRequest(using: answer, completionHandler: nil)
      }
    }
  }

  /** One Face ID check on its own, iOS's early cuts tried again; nil = passed, "cancel" = the person said no. */
  private func check(_ reason: String, attempt: Int = 1, _ done: @escaping (String?) -> Void) {
    LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, error in
      DispatchQueue.main.async {
        if ok { return done(nil) }
        let code = (error as? LAError)?.code
        if (code == .systemCancel || code == .appCancel || code == .notInteractive) && attempt < 4 {
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self.check(reason, attempt: attempt + 1, done) }
          return
        }
        done(code == .userCancel || code == .userFallback ? "cancel" : "Face ID \((error as NSError?)?.code ?? 0)")
      }
    }
  }

  /** Turned on under Settings > AutoFill & Passwords: fill the QuickType lists straight away. */
  override func prepareInterfaceForExtensionConfiguration() {
    VaultStore.refreshIdentities()
    extensionContext.completeExtensionConfigurationRequest()
  }
}
