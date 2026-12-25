// Vault's app side of iPhone autofill, called from Rust (src-tauri/src/lib.rs, ios_autofill_*).
// The list itself is kept by VaultShared.swift; the AutoFill extension reads it.
import AuthenticationServices
import Foundation
import LocalAuthentication
import Security
import UIKit

/** The open vault's list (JSON from ui/main.ts refreshAutofill). 1 = kept, 0 = refused. */
@_cdecl("vault_autofill_set")
public func vault_autofill_set(_ json: UnsafePointer<CChar>?) -> Int32 {
  guard let json else { return 0 }
  return VaultStore.save(payload: Data(bytes: json, count: strlen(json))) ? 1 : 0
}

/** 1 = Vault is on under Settings > General > AutoFill & Passwords, 0 = off. Waits for iOS, so off the main thread. */
@_cdecl("vault_autofill_state")
public func vault_autofill_state() -> Int32 {
  let done = DispatchSemaphore(value: 0)
  var on = false
  ASCredentialIdentityStore.shared.getState { state in
    on = state.isEnabled
    done.signal()
  }
  _ = done.wait(timeout: .now() + 5)
  if on { VaultStore.refreshIdentities() }
  return on ? 1 : 0
}

/** "Turn on AutoFill": iOS 18 asks "Turn on AutoFill from Vault?" in place. When that question can't be shown (iOS
 *  answers at once, or the person says not now), the AutoFill & Passwords page opens instead, where Vault is switched
 *  on and Passwords switched off; iOS 17 opens that page straight away (Maro, 2026-12-13: the button did nothing). */
@_cdecl("vault_autofill_settings")
public func vault_autofill_settings() {
  // Already on (the setup screen's Open Settings, to turn Passwords off): straight to the AutoFill page, since iOS
  // answers the "turn on" question at once without opening anything when Vault is already picked.
  ASCredentialIdentityStore.shared.getState { state in
    DispatchQueue.main.async {
      if state.isEnabled { openAutofillPage(); return }
      if #available(iOS 18.0, *) {
        ASSettingsHelper.requestToTurnOnCredentialProviderExtension { on in
          if on { VaultStore.refreshIdentities(); return }
          DispatchQueue.main.async { openAutofillPage() }
        }
      } else {
        openAutofillPage()
      }
    }
  }
}

/** Settings > General > AutoFill & Passwords (iOS 17+), else Vault's own page in Settings. */
private func openAutofillPage() {
  let appSettings = {
    if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
  }
  if #available(iOS 17.0, *) {
    ASSettingsHelper.openCredentialProviderAppSettings { error in
      if error != nil { DispatchQueue.main.async(execute: appSettings) }
    }
  } else {
    appSettings()
  }
}

/** Passkeys the AutoFill extension made for sites, as JSON, taken once (the app adds them to the vault).
 *  The caller frees the string (lib.rs ios_autofill_take). */
@_cdecl("vault_autofill_take")
public func vault_autofill_take() -> UnsafeMutablePointer<CChar>? {
  strdup(VaultStore.takePending())
}

/** Signed out on this iPhone. */
@_cdecl("vault_autofill_forget")
public func vault_autofill_forget() {
  VaultStore.forget()
}

// ------------------------------------------------------------------ Face ID unlock of the app itself
/** 1 = a sign-in is saved for Face ID, 0 = not. Never shows Face ID: without `interactionNotAllowed` iOS asks for a
 *  scan just to look at a sealed item, so Vault asked twice on opening, and a cancel hid the Face ID button. */
@_cdecl("vault_quick_unlock_present")
public func vault_quick_unlock_present() -> Int32 {
  let ctx = LAContext()
  ctx.interactionNotAllowed = true
  let query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "dev.marobotic.vault.quick-unlock",
    kSecAttrAccount as String: "account",
    kSecReturnAttributes as String: true,
    kSecUseAuthenticationContext as String: ctx,
  ]
  var out: CFTypeRef?
  let s = SecItemCopyMatching(query as CFDictionary, &out)
  return s == errSecSuccess || s == errSecInteractionNotAllowed ? 1 : 0
}

/** One Face ID check, then the saved sign-in (quick_unlock.rs keeps it, service dev.marobotic.vault.quick-unlock) is
 *  read with that same check, so iOS asks once. Waits until Vault is the active app first, and tries again by itself
 *  when iOS cuts the check short while Vault opens (it used to read as a cancel: two scans, Maro 2026-12-14).
 *  status: 0 ok (returns the item, freed by the caller), 1 cancelled by the person, 2 nothing saved, 3 failed.
 *  Blocks, so never on the main thread. */
@_cdecl("vault_quick_unlock_open")
public func vault_quick_unlock_open(_ promptC: UnsafePointer<CChar>?, _ status: UnsafeMutablePointer<Int32>?) -> UnsafeMutablePointer<CChar>? {
  let prompt = promptC.map { String(cString: $0) } ?? "Unlock Vault"
  for _ in 0..<40 {
    var active = false
    DispatchQueue.main.sync { active = UIApplication.shared.applicationState == .active }
    if active { break }
    Thread.sleep(forTimeInterval: 0.1)
  }
  for attempt in 1...3 {
    let ctx = LAContext()
    ctx.localizedReason = prompt
    let done = DispatchSemaphore(value: 0)
    var ok = false
    var failure: LAError.Code?
    ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: prompt) { success, error in
      ok = success
      failure = (error as? LAError)?.code
      done.signal()
    }
    done.wait()
    if !ok {
      if (failure == .systemCancel || failure == .appCancel) && attempt < 3 {
        Thread.sleep(forTimeInterval: 0.6)
        continue
      }
      status?.pointee = failure == .userCancel ? 1 : 3
      return nil
    }
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "dev.marobotic.vault.quick-unlock",
      kSecAttrAccount as String: "account",
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
      kSecUseAuthenticationContext as String: ctx,
    ]
    var out: CFTypeRef?
    let s = SecItemCopyMatching(query as CFDictionary, &out)
    if s == errSecSuccess, let d = out as? Data, let text = String(data: d, encoding: .utf8) {
      status?.pointee = 0
      return strdup(text)
    }
    status?.pointee = s == errSecItemNotFound ? 2 : (s == errSecUserCanceled ? 1 : 3)
    return nil
  }
  status?.pointee = 3
  return nil
}
