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

/** "Choose Vault": iOS 18 asks "Turn on AutoFill from Vault?" in place; iOS 17 opens the AutoFill settings. */
@_cdecl("vault_autofill_settings")
public func vault_autofill_settings() {
  DispatchQueue.main.async {
    if #available(iOS 18.0, *) {
      ASSettingsHelper.requestToTurnOnCredentialProviderExtension { on in
        if on { VaultStore.refreshIdentities() }
      }
    } else if #available(iOS 17.0, *) {
      ASSettingsHelper.openCredentialProviderAppSettings { _ in }
    } else if let url = URL(string: UIApplication.openSettingsURLString) {
      UIApplication.shared.open(url)
    }
  }
}

/** Signed out on this iPhone. */
@_cdecl("vault_autofill_forget")
public func vault_autofill_forget() {
  VaultStore.forget()
}
