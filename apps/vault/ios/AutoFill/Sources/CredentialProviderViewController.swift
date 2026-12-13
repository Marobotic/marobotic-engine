// Vault's AutoFill extension: iOS opens it when you tap a password field's key, a suggestion in the
// QuickType bar, or "Passwords" in the keyboard. Every password goes through Face ID (or the passcode):
// the full list sits in the Keychain behind it (VaultShared.swift). The list here shows the logins for the
// site first, then all of them with a search, from the hints (no passwords).
import AuthenticationServices
import UIKit

final class CredentialProviderViewController: ASCredentialProviderViewController, UITableViewDataSource, UITableViewDelegate, UISearchBarDelegate {
  private var hints: VaultIndex?
  private var domain = ""
  private var forSite: [VaultLogin] = []
  private var all: [VaultLogin] = []
  private var query = ""
  private let table = UITableView(frame: .zero, style: .insetGrouped)
  private let search = UISearchBar()
  private let note = UILabel()
  private var busy = false
  private var direct = false   // opened for one QuickType suggestion: no list behind it

  private static let purple = UIColor(red: 0x98 / 255, green: 0x68 / 255, blue: 0xb4 / 255, alpha: 1)

  // ---------------------------------------------------------------- the list
  override func prepareCredentialList(for serviceIdentifiers: [ASCredentialServiceIdentifier]) {
    VaultStore.refreshIdentities()
    hints = VaultStore.hints()
    domain = serviceIdentifiers.first.map(vaultDomain) ?? ""
    if let h = hints {
      var seen = Set<String>()
      forSite = serviceIdentifiers.flatMap { h.logins(for: vaultDomain($0)) }.filter { seen.insert($0.id).inserted }
      all = h.logins.sorted { $0.who.localizedCaseInsensitiveCompare($1.who) == .orderedAscending }
    }
    buildList()
  }

  private func buildList() {
    view.backgroundColor = .systemGroupedBackground
    view.tintColor = Self.purple
    let bar = UINavigationBar()
    let item = UINavigationItem(title: "Vault")
    item.leftBarButtonItem = UIBarButtonItem(barButtonSystemItem: .cancel, target: self, action: #selector(cancel))
    bar.setItems([item], animated: false)
    search.placeholder = "Search logins"
    search.searchBarStyle = .minimal
    search.delegate = self
    table.dataSource = self
    table.delegate = self
    table.keyboardDismissMode = .onDrag
    note.numberOfLines = 0
    note.textAlignment = .center
    note.textColor = .secondaryLabel
    note.font = .preferredFont(forTextStyle: .body)
    note.text = hints == nil ? "Open Vault and sign in once on this iPhone. Your logins show here after that." : ""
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
  }

  private var shownAll: [VaultLogin] {
    let q = query.trimmingCharacters(in: .whitespaces).lowercased()
    let ids = Set(forSite.map(\.id))
    let rest = all.filter { !ids.contains($0.id) || !q.isEmpty }
    if q.isEmpty { return rest }
    return rest.filter { l in [l.name, l.username, l.email].contains { $0.lowercased().contains(q) } || l.hosts.contains { $0.lowercased().contains(q) } }
  }

  private var showSite: Bool { query.isEmpty && !forSite.isEmpty }

  func numberOfSections(in tableView: UITableView) -> Int { showSite ? 2 : 1 }

  func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
    if showSite && section == 0 { return domain.isEmpty ? "For this site" : "For \(domain)" }
    return query.isEmpty ? "All logins" : "Found"
  }

  func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
    showSite && section == 0 ? forSite.count : shownAll.count
  }

  private func login(at path: IndexPath) -> VaultLogin {
    showSite && path.section == 0 ? forSite[path.row] : shownAll[path.row]
  }

  func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
    let cell = tableView.dequeueReusableCell(withIdentifier: "login") ?? UITableViewCell(style: .subtitle, reuseIdentifier: "login")
    let l = login(at: indexPath)
    cell.textLabel?.text = l.who
    cell.detailTextLabel?.text = [l.name, l.hosts.first ?? ""].filter { !$0.isEmpty && $0 != l.who }.joined(separator: "  ·  ")
    cell.detailTextLabel?.textColor = .secondaryLabel
    cell.imageView?.image = UIImage(systemName: "key.fill")
    cell.imageView?.tintColor = Self.purple
    return cell
  }

  func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
    tableView.deselectRow(at: indexPath, animated: true)
    fill(login(at: indexPath).id)
  }

  func searchBar(_ searchBar: UISearchBar, textDidChange searchText: String) {
    query = searchText
    table.reloadData()
  }

  @objc private func cancel() {
    extensionContext.cancelRequest(withError: NSError(domain: ASExtensionErrorDomain, code: ASExtensionError.userCanceled.rawValue))
  }

  // ---------------------------------------------------------------- filling (always behind Face ID)
  /** Face ID opens the full list, then the login with this id fills. */
  private func fill(_ id: String) {
    if busy { return }
    busy = true
    DispatchQueue.global(qos: .userInitiated).async {
      let opened = VaultStore.open(prompt: "Fill your password from Vault")
      DispatchQueue.main.async {
        self.busy = false
        switch opened {
        case .ok(let index):
          guard let l = index.logins.first(where: { $0.id == id }) else { return self.fail(.credentialIdentityNotFound) }
          self.extensionContext.completeRequest(withSelectedCredential: ASPasswordCredential(user: l.signInName, password: l.password), completionHandler: nil)
        case .cancelled:
          if self.direct { self.fail(.userCanceled) }   // straight from QuickType: nothing else to show
        case .missing:
          self.fail(.credentialIdentityNotFound)
        case .failed:
          self.fail(.failed)
        }
      }
    }
  }

  private func fail(_ code: ASExtensionError.Code) {
    extensionContext.cancelRequest(withError: NSError(domain: ASExtensionErrorDomain, code: code.rawValue))
  }

  /** A suggestion in the QuickType bar: never without Face ID, so iOS shows this extension for it. */
  override func provideCredentialWithoutUserInteraction(for credentialRequest: ASCredentialRequest) {
    fail(.userInteractionRequired)
  }

  /** After that: Face ID, then the picked login fills. */
  override func prepareInterfaceToProvideCredential(for credentialRequest: ASCredentialRequest) {
    view.backgroundColor = .systemGroupedBackground
    direct = true
    fill(credentialRequest.credentialIdentity.recordIdentifier ?? "")
  }

  /** Turned on under Settings > AutoFill & Passwords: fill the QuickType list straight away. */
  override func prepareInterfaceForExtensionConfiguration() {
    VaultStore.refreshIdentities()
    extensionContext.completeExtensionConfigurationRequest()
  }
}
