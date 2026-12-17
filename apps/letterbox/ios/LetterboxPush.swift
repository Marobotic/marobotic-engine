// Letterbox's iPhone notifications, called from Rust (src-tauri/src/lib.rs, ios_push_*).
//
// The server sends one alert per new mail through Apple (server/push.ts). Here:
// - the push token: iOS hands it to the app delegate, and tao's AppDelegate doesn't take it, so the two
//   delegate methods are added to UIResponder (AppDelegate's superclass) below;
// - a tap on an alert: the mail it carries is kept until the page takes it (letterbox_push_take), and Rust is told
//   (letterbox_ios_mail_ready) so a running page opens it at once;
// - mail read elsewhere: a quiet push names the alerts to take away;
// - while Letterbox is open in front, the alert shows too and the page refreshes its list at once.
import Foundation
import UIKit
import UserNotifications

@_silgen_name("letterbox_ios_mail_ready")
func letterbox_ios_mail_ready()
@_silgen_name("letterbox_ios_mail_arrived")
func letterbox_ios_mail_arrived()

private let tokenKey = "letterbox.pushToken"
private let askedKey = "letterbox.pushAsked"

final class LetterboxPush: NSObject, UNUserNotificationCenterDelegate {
  static let shared = LetterboxPush()
  private let lock = NSLock()
  private var pending: String?
  private var allowed = false
  private var booted = false

  func boot() {
    if booted { return }
    booted = true
    UNUserNotificationCenter.current().delegate = self
    refreshAllowed()
    // Tokens can change between launches: ask again every time once notifications were allowed.
    if UserDefaults.standard.bool(forKey: askedKey) {
      DispatchQueue.main.async { UIApplication.shared.registerForRemoteNotifications() }
    }
  }

  func refreshAllowed() {
    UNUserNotificationCenter.current().getNotificationSettings { s in
      let ok = s.authorizationStatus == .authorized || s.authorizationStatus == .provisional || s.authorizationStatus == .ephemeral
      self.lock.lock(); self.allowed = ok; self.lock.unlock()
    }
  }

  func request(done: @escaping () -> Void) {
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
      UserDefaults.standard.set(true, forKey: askedKey)
      self.lock.lock(); self.allowed = granted; self.lock.unlock()
      DispatchQueue.main.async {
        UIApplication.shared.registerForRemoteNotifications()
        done()
      }
    }
  }

  func gotToken(_ data: Data) {
    UserDefaults.standard.set(data.map { String(format: "%02x", $0) }.joined(), forKey: tokenKey)
  }

  func state() -> String {
    lock.lock(); let ok = allowed; lock.unlock()
    let o: [String: Any] = [
      "token": UserDefaults.standard.string(forKey: tokenKey) ?? "",
      "env": LetterboxPush.apsEnvironment(),
      "topic": Bundle.main.bundleIdentifier ?? "",
      "allowed": ok,
      "asked": UserDefaults.standard.bool(forKey: askedKey),
    ]
    let d = (try? JSONSerialization.data(withJSONObject: o)) ?? Data("{}".utf8)
    return String(data: d, encoding: .utf8) ?? "{}"
  }

  func take() -> String {
    lock.lock(); defer { lock.unlock() }
    let m = pending ?? ""
    pending = nil
    return m
  }

  /** Which APNs the signature points at: the provisioning profile's aps-environment (development = sandbox). */
  static func apsEnvironment() -> String {
    guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
          let data = try? Data(contentsOf: url),
          let text = String(data: data, encoding: .isoLatin1),
          let key = text.range(of: "<key>aps-environment</key>") else { return "sandbox" }
    let rest = text[key.upperBound...].prefix(200)
    return rest.contains("<string>production</string>") ? "production" : "sandbox"
  }

  // A tap on an alert (also the one that launched the app).
  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                              withCompletionHandler completionHandler: @escaping () -> Void) {
    if let mail = response.notification.request.content.userInfo["mail"],
       let d = try? JSONSerialization.data(withJSONObject: mail),
       let json = String(data: d, encoding: .utf8) {
      lock.lock(); pending = json; lock.unlock()
      letterbox_ios_mail_ready()
    }
    completionHandler()
  }

  // In front too: the banner shows (Maro, 2026-12-16: with Letterbox open a new mail gave no sign at all, since the
  // list only refreshes on its timer). The page is also told to look for new mail right away.
  func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                              withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
    if notification.request.content.userInfo["mail"] != nil { letterbox_ios_mail_arrived() }
    if #available(iOS 14.0, *) { completionHandler([.banner, .list, .sound]) }
    else { completionHandler([.alert, .sound]) }
  }

  /** Mail read elsewhere: its alerts go. */
  func quietPush(_ info: [AnyHashable: Any]) {
    if let read = info["read"] as? [String], !read.isEmpty {
      UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: read)
    }
  }
}

extension UIResponder {
  @objc(application:didRegisterForRemoteNotificationsWithDeviceToken:)
  func letterbox_didRegister(_ application: UIApplication, deviceToken: Data) {
    LetterboxPush.shared.gotToken(deviceToken)
  }

  @objc(application:didFailToRegisterForRemoteNotificationsWithError:)
  func letterbox_didFail(_ application: UIApplication, error: Error) {
    NSLog("Letterbox: no push token: \(error.localizedDescription)")
  }

  @objc(application:didReceiveRemoteNotification:fetchCompletionHandler:)
  func letterbox_didReceive(_ application: UIApplication, userInfo: [AnyHashable: Any],
                            fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void) {
    LetterboxPush.shared.quietPush(userInfo)
    completionHandler(.newData)
  }
}

// ---- what Rust calls ----

/** At startup (before and after UIKit launches; only the first call counts). */
@_cdecl("letterbox_push_boot")
public func letterbox_push_boot() {
  if Thread.isMainThread { LetterboxPush.shared.boot() }
  else { DispatchQueue.main.sync { LetterboxPush.shared.boot() } }
}

/** Asks to show notifications (iOS asks once), then registers with Apple. Waits for the answer. */
@_cdecl("letterbox_push_request")
public func letterbox_push_request() {
  let done = DispatchSemaphore(value: 0)
  LetterboxPush.shared.request { done.signal() }
  _ = done.wait(timeout: .now() + 120)
}

/** {token, env, topic, allowed, asked} as JSON. Free with free(). */
@_cdecl("letterbox_push_state")
public func letterbox_push_state() -> UnsafeMutablePointer<CChar>? {
  LetterboxPush.shared.refreshAllowed()
  return strdup(LetterboxPush.shared.state())
}

/** The tapped alert's mail as JSON, once ("" when none). Free with free(). */
@_cdecl("letterbox_push_take")
public func letterbox_push_take() -> UnsafeMutablePointer<CChar>? {
  return strdup(LetterboxPush.shared.take())
}

/** The app icon's number. */
@_cdecl("letterbox_push_badge")
public func letterbox_push_badge(_ count: Int32) {
  DispatchQueue.main.async {
    if #available(iOS 16.0, *) { UNUserNotificationCenter.current().setBadgeCount(Int(count)) }
    else { UIApplication.shared.applicationIconBadgeNumber = Int(count) }
  }
}

/** Opens an http(s) link in Safari. Called straight from Rust (open_url): the Tauri opener plugin's Swift half
    is never built into this app (the Rust core is prebuilt with cargo), so links went nowhere through it. */
@_cdecl("letterbox_open_url")
public func letterbox_open_url(_ raw: UnsafePointer<CChar>?) -> Bool {
  guard let raw = raw, let url = URL(string: String(cString: raw)),
        let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http" else { return false }
  DispatchQueue.main.async { UIApplication.shared.open(url, options: [:], completionHandler: nil) }
  return true
}

/** Letterbox's page in iOS Settings (notifications, where the OS has one). */
@_cdecl("letterbox_push_settings")
public func letterbox_push_settings() {
  DispatchQueue.main.async {
    var s = UIApplication.openSettingsURLString
    if #available(iOS 16.0, *) { s = UIApplication.openNotificationSettingsURLString }
    if let url = URL(string: s) { UIApplication.shared.open(url) }
  }
}
