// Vault's app side of iPhone autofill, called from Rust (src-tauri/src/lib.rs, ios_autofill_*).
// The list itself is kept by VaultShared.swift; the AutoFill extension reads it.
import AuthenticationServices
import Foundation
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
