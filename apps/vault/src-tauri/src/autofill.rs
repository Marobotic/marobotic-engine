// Filling logins in other Windows apps: the part that decides. The window watching and UI Automation
// calls live in appfill_win.rs (Windows only); everything here is plain data, so it is tested on any
// machine with `cargo test`.
//
// The list comes from Vault's window as the same JSON Android's autofill service gets: logins with
// their sites, app ids and use counts, plus the app -> site table from src/apps.ts. Nothing here
// guesses from a window title: an app gets a login because the login says it is for that app, or
// because the app is known to sign in to one of the login's sites. A look-alike gets nothing.
use serde::Deserialize;
use std::collections::{HashMap, HashSet};

#[derive(Deserialize, Default, Clone)]
pub struct Index {
    #[serde(default)]
    pub rules: Rules,
    #[serde(default)]
    pub logins: Vec<Login>,
    /// 2FA codes saved on their own (not inside a login). The secret stays raw JSON here: only the
    /// popup's web view turns it into a code, with the same TOTP code the rest of Vault uses.
    #[serde(default)]
    pub codes: Vec<Code>,
}

#[derive(Deserialize, Default, Clone)]
pub struct Code {
    pub id: String,
    #[serde(default)]
    pub issuer: String,
    #[serde(default)]
    pub account: String,
    #[serde(default)]
    pub words: Vec<String>,
    #[serde(default)]
    pub otp: Option<serde_json::Value>,
}

#[derive(Deserialize, Default, Clone)]
pub struct Rules {
    /// Second-level suffixes where the registrable domain is three labels ("bbc.co.uk").
    #[serde(default)]
    pub multi: HashSet<String>,
    /// Sites that share one sign-in ("discord.com", "discordapp.com").
    #[serde(default)]
    pub groups: Vec<Vec<String>>,
    /// App id -> site: "discord.exe" -> "discord.com", "com.discord" -> "discord.com".
    #[serde(default, rename = "appDomains")]
    pub app_domains: HashMap<String, String>,
}

/// One saved login as the window hands it over. `words`, `hosts` and `otp` come with the payload (the
/// phone uses them); the desktop matcher reads the app ids, sites and account fields.
#[derive(Deserialize, Default, Clone)]
#[allow(dead_code)]
pub struct Login {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub hosts: Vec<String>,
    #[serde(default)]
    pub words: Vec<String>,
    #[serde(default)]
    pub apps: Vec<String>,
    #[serde(default)]
    pub uses: u32,
    /// The login's own 2FA code, when it has one. Kept as raw JSON: this side never reads the secret.
    #[serde(default)]
    pub otp: Option<serde_json::Value>,
}

impl Login {
    /// The account, big: the email when there is one, else the username, else the name.
    pub fn who(&self) -> String {
        let email = self.email.trim();
        let user = self.username.trim();
        if !email.is_empty() {
            email.to_string()
        } else if !user.is_empty() {
            user.to_string()
        } else {
            self.name.clone()
        }
    }
    /// What goes into the sign-in name box: an email box gets the email, a username box the username.
    pub fn sign_in_name(&self, email_field: bool) -> String {
        let (email, user) = (self.email.trim(), self.username.trim());
        if email_field {
            if !email.is_empty() { email.to_string() } else { user.to_string() }
        } else if !user.is_empty() {
            user.to_string()
        } else {
            email.to_string()
        }
    }
}

/// An app id as the system reports it: "Discord.exe" -> "discord.exe", a package unchanged.
pub fn app_id(raw: &str) -> String {
    let mut s = raw.trim().to_ascii_lowercase();
    s = s.strip_prefix("androidapp://").unwrap_or(&s).to_string();
    if s.contains('\\') {
        s = s.rsplit('\\').next().unwrap_or("").to_string();
    }
    let first = s.split('/').next().unwrap_or("");
    if first.is_empty() || first.contains(' ') {
        return String::new();
    }
    if !first.contains('.') {
        format!("{first}.exe")
    } else {
        first.to_string()
    }
}

/// Browsers sign in to pages, not to the window: the extension fills those.
pub fn is_browser(app: &str) -> bool {
    matches!(
        app_id(app).as_str(),
        "chrome.exe" | "msedge.exe" | "brave.exe" | "firefox.exe" | "opera.exe" | "opera_gx.exe" | "vivaldi.exe" | "arc.exe" | "chromium.exe" | "librewolf.exe" | "waterfox.exe"
    )
}

impl Index {
    /// "accounts.secure.example.co.uk" -> "example.co.uk", then the shared-sign-in group's first site.
    pub fn site_key(&self, host: &str) -> String {
        let mut h = host.trim().to_ascii_lowercase();
        h = h.trim_end_matches('.').to_string();
        if let Some(rest) = h.strip_prefix("www.") {
            h = rest.to_string();
        }
        let digits = h.split('.').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
        if !h.contains('.') || digits {
            return self.group_of(&h);
        }
        let parts: Vec<&str> = h.split('.').collect();
        let last2 = parts[parts.len().saturating_sub(2)..].join(".");
        let reg = if parts.len() > 2 && self.rules.multi.contains(&last2) {
            parts[parts.len().saturating_sub(3)..].join(".")
        } else {
            last2
        };
        self.group_of(&reg)
    }

    fn group_of(&self, site: &str) -> String {
        for group in &self.rules.groups {
            if group.iter().any(|d| d.eq_ignore_ascii_case(site)) {
                return group.first().cloned().unwrap_or_else(|| site.to_string()).to_ascii_lowercase();
            }
        }
        site.to_string()
    }

    /// The site an app signs in to, when Vault knows it.
    pub fn site_for_app(&self, app: &str) -> Option<&str> {
        self.rules.app_domains.get(&app_id(app)).map(String::as_str)
    }

    /// The logins for the app in front, best first: the ones that name the app, then the app's known
    /// site, most used first in each group. Empty for a browser and for an app Vault doesn't know.
    pub fn logins_for_app(&self, app: &str) -> Vec<&Login> {
        let app = app_id(app);
        if app.is_empty() || is_browser(&app) {
            return Vec::new();
        }
        let exact = {
            let mut v: Vec<&Login> = self.logins.iter().filter(|l| l.apps.iter().any(|a| app_id(a) == app)).collect();
            v.sort_by(|a, b| b.uses.cmp(&a.uses));
            v
        };
        let mut seen: HashSet<&str> = HashSet::new();
        let mut out: Vec<&Login> = Vec::new();
        for l in exact {
            if seen.insert(l.id.as_str()) {
                out.push(l);
            }
        }
        if let Some(site) = self.site_for_app(&app) {
            let key = self.site_key(site);
            let mut rest: Vec<&Login> = self
                .logins
                .iter()
                .filter(|l| !seen.contains(l.id.as_str()) && l.hosts.iter().any(|h| self.site_key(h) == key))
                .collect();
            rest.sort_by(|a, b| b.uses.cmp(&a.uses));
            out.extend(rest);
        }
        out.truncate(8);
        out
    }
}

/// One edit box on the screen, as UI Automation sees it (no values: never read what is typed).
#[derive(Debug, Clone)]
pub struct Field {
    /// Its position in the window's edit list; the popup fills by this position.
    pub index: usize,
    /// Name / AutomationId / HelpText, joined and lowercased.
    pub labels: String,
    pub is_password: bool,
    pub focused: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Form {
    pub user: Option<usize>,
    pub password: Option<usize>,
    pub email_field: bool,
}

const PASSWORD_WORDS: [&str; 8] = ["password", "passwort", "passwd", "contrase", "mot de passe", "kennwort", "passphrase", "passcode"];
const USER_WORDS: [&str; 10] = ["user", "e-mail", "email", "login", "account", "identifier", "phone", "sign in", "signin", "username"];
const EMAIL_WORDS: [&str; 3] = ["e-mail", "email", "mail address"];
const OTP_WORDS: [&str; 14] = [
    "otp", "2fa", "mfa", "one-time", "one time", "verification", "verify", "security code", "auth code", "authentication code",
    "two-factor", "two factor", "authenticator", "6-digit",
];
const NOT_SIGN_IN: [&str; 12] = ["search", "find", "filter", "message", "chat", "comment", "address bar", "url", "query", "reply", "note", "description"];

fn has(haystack: &str, words: &[&str]) -> bool {
    words.iter().any(|w| haystack.contains(w))
}

impl Field {
    fn is_password_like(&self) -> bool {
        self.is_password || has(&self.labels, &PASSWORD_WORDS)
    }
    fn is_otp_like(&self) -> bool {
        has(&self.labels, &OTP_WORDS)
    }
    fn is_user_like(&self) -> bool {
        has(&self.labels, &USER_WORDS) && !has(&self.labels, &NOT_SIGN_IN)
    }
    fn is_email_like(&self) -> bool {
        has(&self.labels, &EMAIL_WORDS)
    }
    fn is_never_sign_in(&self) -> bool {
        has(&self.labels, &NOT_SIGN_IN)
    }
}

/// The sign-in form among the edit boxes of the window in front, if there is one.
///
/// Discord's first screen has only an email box, so a lone name box counts when it says what it is.
/// A code box is never filled with a password. A search/message box is never a sign-in box, whatever
/// else is on screen.
pub fn classify(fields: &[Field]) -> Option<Form> {
    let password = fields.iter().find(|f| f.is_password_like());
    let focused = fields.iter().find(|f| f.focused);

    if let Some(f) = focused {
        if f.is_otp_like() && password.is_none() {
            return None;
        }
    }

    if let Some(pw) = password {
        // The closest text box before the password box is the account name.
        let user = fields
            .iter()
            .filter(|f| f.index < pw.index && !f.is_password_like() && !f.is_never_sign_in())
            .max_by_key(|f| f.index);
        let user = user.or_else(|| fields.iter().find(|f| f.focused && !f.is_password_like() && !f.is_never_sign_in()));
        return Some(Form {
            user: user.map(|f| f.index),
            password: Some(pw.index),
            email_field: user.map(|u| u.is_email_like()).unwrap_or(false),
        });
    }

    // No password box: only a name box that says it is one (Discord asks the email first).
    let f = focused?;
    if f.is_password_like() || f.is_never_sign_in() || !f.is_user_like() {
        return None;
    }
    Some(Form { user: Some(f.index), password: None, email_field: f.is_email_like() })
}

/// What the popup shows for one login: the same two lines as the browser extension's list (the
/// account big; the username when the account is an email, then the login's name).
pub fn row_for(login: &Login) -> (String, String) {
    let (email, user, name) = (login.email.trim(), login.username.trim(), login.name.trim());
    let mut sub: Vec<&str> = Vec::new();
    if !email.is_empty() && !user.is_empty() {
        sub.push(user);
    }
    if !name.is_empty() && name != login.who() {
        sub.push(name);
    }
    (login.who(), sub.join(" · "))
}

// ------------------------------------------------------------------ what the list offers
/// Which box of the sign-in form has the focus.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Focus {
    User,
    Password,
}

fn same(a: &str, b: &str) -> bool {
    !a.trim().is_empty() && a.trim().eq_ignore_ascii_case(b.trim())
}

/// The logins the list shows right now, by the same rules as the browser extension:
///  - both boxes have text: nothing (the list only helps, then gets out of the way);
///  - a password is already in the password box: nothing there;
///  - nothing typed: every login for the app;
///  - a saved account in the name box and no password yet: that account (picking it fills its password);
///  - part of an account typed: the accounts it fits.
///
/// `user` is the name box's text ("" when there is no name box), `password_filled` whether the password
/// box has anything in it. Nothing fits, nothing shows.
pub fn suggest<'a>(logins: &[&'a Login], focus: Focus, user: &str, password_filled: bool) -> Vec<&'a Login> {
    let typed = user.trim().to_lowercase();
    if password_filled && (!typed.is_empty() || focus == Focus::Password) {
        return Vec::new();
    }
    if typed.is_empty() {
        return logins.to_vec();
    }
    let exact: Vec<&Login> = logins.iter().copied().filter(|l| same(&l.username, &typed) || same(&l.email, &typed)).collect();
    if !exact.is_empty() {
        return exact;
    }
    logins
        .iter()
        .copied()
        .filter(|l| {
            let (u, e) = (l.username.to_lowercase(), l.email.to_lowercase());
            match focus {
                Focus::User => u.contains(&typed) || e.contains(&typed) || l.name.to_lowercase().starts_with(&typed),
                Focus::Password => u.starts_with(&typed) || e.starts_with(&typed),
            }
        })
        .collect()
}

/// A 2FA code box: its own label says so ("6-digit authentication code", XIVLauncher's "OtpTextBox"),
/// or it is a "code" box in a window with no password box, or the only box of a window whose title asks
/// for a code ("Enter OTP key"). Never a password box or a search box.
pub fn is_code_box(fields: &[Field], window_title: &str) -> bool {
    let Some(f) = fields.iter().find(|f| f.focused) else { return false };
    if f.is_password_like() || f.is_never_sign_in() {
        return false;
    }
    if f.is_otp_like() {
        return true;
    }
    let no_password = !fields.iter().any(|x| x.is_password_like());
    let title = window_title.to_lowercase();
    no_password && (has(&f.labels, &["code"]) || (fields.len() == 1 && has(&title, &OTP_WORDS)))
}

/// One 2FA code the list can offer: a login's own code or a code saved by itself.
pub struct CodeHit<'a> {
    pub id: String,
    pub title: String,
    pub sub: String,
    pub otp: &'a serde_json::Value,
}

impl Index {
    /// The 2FA codes for the app in front: its logins' codes (the login used last first), then codes
    /// saved on their own whose issuer is the app's site ("Square Enix" for square-enix.com).
    pub fn codes_for_app(&self, app: &str, last_login: Option<&str>) -> Vec<CodeHit<'_>> {
        let mut logins: Vec<&Login> = self.logins_for_app(app).into_iter().filter(|l| l.otp.is_some()).collect();
        if let Some(last) = last_login {
            logins.sort_by_key(|l| l.id != last);
        }
        let mut out: Vec<CodeHit> = logins
            .iter()
            .filter_map(|l| Some(CodeHit { id: l.id.clone(), title: l.who(), sub: l.name.trim().to_string(), otp: l.otp.as_ref()? }))
            .collect();
        if let Some(site) = self.site_for_app(app) {
            let key = self.site_key(site);
            let word: String = key.split('.').next().unwrap_or("").chars().filter(char::is_ascii_alphanumeric).collect();
            if word.len() > 2 {
                for c in &self.codes {
                    let Some(otp) = c.otp.as_ref() else { continue };
                    if c.words.iter().any(|w| w.eq_ignore_ascii_case(&word)) {
                        let title = if c.account.trim().is_empty() { c.issuer.clone() } else { c.account.clone() };
                        out.push(CodeHit { id: c.id.clone(), title, sub: c.issuer.clone(), otp });
                    }
                }
            }
        }
        out.truncate(6);
        out
    }
}

// ------------------------------------------------------------------ where the list goes
/// A screen rectangle in physical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Rect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl Rect {
    pub fn at(x: i32, y: i32, w: i32, h: i32) -> Rect {
        Rect { left: x, top: y, right: x + w, bottom: y + h }
    }
    pub fn hits(&self, o: &Rect) -> bool {
        self.left < o.right && self.right > o.left && self.top < o.bottom && self.bottom > o.top
    }
    fn within(&self, o: &Rect) -> bool {
        self.left >= o.left && self.right <= o.right && self.top >= o.top && self.bottom <= o.bottom
    }
    pub fn contains(&self, x: i32, y: i32) -> bool {
        x >= self.left && x < self.right && y >= self.top && y < self.bottom
    }
    pub fn area(&self) -> i64 {
        (self.right - self.left).max(0) as i64 * (self.bottom - self.top).max(0) as i64
    }
}

/// Where the list goes so it covers nothing the person needs. `field` is the focused box, `window` the
/// app's window, `screen` the monitor's work area, `ui` every control and text of the window (the Log in
/// button, the other box, checkboxes, labels). First choice: beside the box inside the window where
/// nothing is; then just outside the window, right or left of it at the box's height; then above or
/// below the box inside the window where nothing is; then above or below the window. Nowhere free:
/// nothing (the list never covers the app).
pub fn place(field: Rect, window: Rect, screen: Rect, w: i32, h: i32, ui: &[Rect], gap: i32) -> Option<(i32, i32)> {
    let free_inside = |r: &Rect| r.within(&window) && r.within(&screen) && !ui.iter().any(|u| u.hits(r));
    let free_outside = |r: &Rect| r.within(&screen) && !r.hits(&window);
    let y_beside = field.top.max(screen.top).min(screen.bottom - h);
    let x_under = field.left.max(screen.left).min(screen.right - w);
    let inside = [Rect::at(field.right + gap, field.top, w, h), Rect::at(field.right + gap, field.bottom - h, w, h)];
    let outside = [Rect::at(window.right + gap, y_beside, w, h), Rect::at(window.left - gap - w, y_beside, w, h)];
    let inside_late = [
        Rect::at(field.left, field.bottom + gap, w, h),
        Rect::at(field.left, field.top - gap - h, w, h),
        Rect::at(field.left - gap - w, field.top, w, h),
    ];
    let outside_late = [Rect::at(x_under, window.bottom + gap, w, h), Rect::at(x_under, window.top - gap - h, w, h)];
    inside
        .iter()
        .find(|r| free_inside(r))
        .or_else(|| outside.iter().find(|r| free_outside(r)))
        .or_else(|| inside_late.iter().find(|r| free_inside(r)))
        .or_else(|| outside_late.iter().find(|r| free_outside(r)))
        .map(|r| (r.left, r.top))
}

/// The name for a login typed into an app: the window title ("Discord"), else the program
/// ("XIVLauncher", from "xivlauncher.exe"), else the site it maps to ("Tiktok").
pub fn save_name(index: &Index, app: &str, title: &str) -> String {
    let title = title.split(" - ").next().unwrap_or("").trim();
    if !title.is_empty() && title.len() <= 40 {
        return title.to_string();
    }
    let id = app_id(app);
    if let Some(stem) = id.strip_suffix(".exe") {
        return capitalize(stem);
    }
    if let Some(site) = index.site_for_app(&id) {
        let first = site.split('.').next().unwrap_or(site);
        return capitalize(first);
    }
    capitalize(&id)
}

fn capitalize(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) => c.to_uppercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index() -> Index {
        serde_json::from_value(serde_json::json!({
            "rules": {
                "multi": ["co.uk", "com.au"],
                "groups": [["square-enix.com", "square-enix-games.com"], ["discord.com", "discordapp.com"]],
                "appDomains": {
                    "discord.exe": "discord.com",
                    "com.discord": "discord.com",
                    "xivlauncher.exe": "square-enix.com",
                    "com.square_enix.android_googleplay.ffxivapp": "square-enix.com",
                    "com.zhiliaoapp.musically": "tiktok.com"
                }
            },
            "logins": [
                { "id": "d", "name": "Discord", "email": "me@example.com", "password": "x",
                  "hosts": ["discord.com"], "apps": ["com.discord"], "uses": 4 },
                { "id": "se", "name": "Square Enix", "username": "maro", "password": "y",
                  "hosts": ["secure.square-enix.com"], "apps": ["xivlauncher.exe"], "uses": 1 },
                { "id": "tk", "name": "TikTok", "username": "me", "password": "z",
                  "hosts": ["tiktok.com"], "apps": [], "uses": 0 },
                { "id": "look", "name": "Discord lookalike", "password": "n",
                  "hosts": ["discord.com.evil.io"], "apps": [], "uses": 0 }
            ],
            "codes": [],
            "passkeys": []
        }))
        .expect("the payload Android and the desktop helper get parses")
    }

    #[test]
    fn app_ids_match_between_windows_and_android() {
        assert_eq!(app_id("Discord.exe"), "discord.exe");
        assert_eq!(app_id("discord"), "discord.exe");
        assert_eq!(app_id("C:\\Program Files\\Discord\\Discord.exe"), "discord.exe");
        assert_eq!(app_id("com.discord/com.discord.main.MainActivity"), "com.discord");
        assert_eq!(app_id(""), "");
    }

    #[test]
    fn the_desktop_fills_a_login_that_names_the_app_or_the_apps_site() {
        let i = index();
        // Saved by package only, still fills the Windows program through the known site.
        let ids: Vec<&str> = i.logins_for_app("Discord.exe").iter().map(|l| l.id.as_str()).collect();
        assert_eq!(ids, vec!["d"]);
        // The look-alike host never matches Discord.
        assert!(!i.logins_for_app("Discord.exe").iter().any(|l| l.id == "look"));
        // Exact app id wins over the site match.
        let ids: Vec<&str> = i.logins_for_app("XIVLauncher.exe").iter().map(|l| l.id.as_str()).collect();
        assert_eq!(ids, vec!["se"]);
        // A package whose name says nothing still finds its login.
        let ids: Vec<&str> = i.logins_for_app("com.zhiliaoapp.musically").iter().map(|l| l.id.as_str()).collect();
        assert_eq!(ids, vec!["tk"]);
    }

    #[test]
    fn unknown_apps_and_browsers_get_nothing() {
        let i = index();
        assert!(i.logins_for_app("com.example.mystery").is_empty());
        for b in ["chrome.exe", "msedge.exe", "brave.exe", "Firefox.exe"] {
            assert!(i.logins_for_app(b).is_empty(), "{b}");
            assert!(is_browser(b), "{b}");
        }
    }

    #[test]
    fn site_keys_use_the_two_and_three_label_suffixes_and_the_groups() {
        let i = index();
        assert_eq!(i.site_key("accounts.secure.square-enix.com"), "square-enix.com");
        assert_eq!(i.site_key("www.bbc.co.uk"), "bbc.co.uk");
        assert_eq!(i.site_key("store.na.square-enix-games.com"), "square-enix.com");
        assert_eq!(i.site_key("discordapp.com"), "discord.com");
        assert_eq!(i.site_key("discord.com.evil.io"), "evil.io");
    }

    fn field(index: usize, labels: &str, is_password: bool, focused: bool) -> Field {
        Field { index, labels: labels.to_string(), is_password, focused }
    }

    #[test]
    fn classify_username_and_password() {
        let f = classify(&[
            field(0, "email or phone number", false, true),
            field(1, "password", true, false),
        ])
        .expect("a sign-in form");
        assert_eq!(f, Form { user: Some(0), password: Some(1), email_field: true });
    }

    #[test]
    fn classify_the_password_box_alone_and_never_a_code_box() {
        let f = classify(&[field(0, "password", true, true)]).expect("password box");
        assert_eq!(f.user, None);
        assert_eq!(f.password, Some(0));
        // A 6-digit code box is not a password box (the list offers 2FA codes there instead).
        assert_eq!(classify(&[field(0, "two-factor code", false, true)]), None);
        // A search box is never a sign-in box.
        assert_eq!(classify(&[field(0, "search", false, true)]), None);
    }

    #[test]
    fn classify_discords_first_screen_with_only_an_email_box() {
        let f = classify(&[field(0, "email or phone number", false, true)]).expect("email step");
        assert_eq!(f.user, Some(0));
        assert_eq!(f.password, None);
        assert!(f.email_field);
        // ...but a lone anonymous box is not offered anything.
        assert_eq!(classify(&[field(0, "", false, true)]), None);
    }

    #[test]
    fn the_save_prompt_is_named_after_the_app() {
        let i = index();
        assert_eq!(save_name(&i, "discord.exe", "Discord"), "Discord");
        assert_eq!(save_name(&i, "xivlauncher.exe", ""), "Xivlauncher");
        assert_eq!(save_name(&i, "com.zhiliaoapp.musically", ""), "Tiktok");
    }
    fn login(id: &str, user: &str, email: &str) -> Login {
        Login { id: id.into(), name: format!("Login {id}"), username: user.into(), email: email.into(), password: "pw".into(), ..Default::default() }
    }

    fn ids(v: &[&Login]) -> Vec<String> {
        v.iter().map(|l| l.id.clone()).collect()
    }

    #[test]
    fn suggestions_follow_what_is_typed_and_get_out_of_the_way() {
        let (a, b, c) = (login("a", "marouk", ""), login("b", "maroalt", "alt@example.com"), login("c", "", "other@example.com"));
        let all = [&a, &b, &c];
        // Nothing typed: every account, in either box.
        assert_eq!(ids(&suggest(&all, Focus::User, "", false)), ["a", "b", "c"]);
        assert_eq!(ids(&suggest(&all, Focus::Password, "", false)), ["a", "b", "c"]);
        // "marouk" there, no password: that account only (picking it fills the password), in either box.
        assert_eq!(ids(&suggest(&all, Focus::Password, "marouk", false)), ["a"]);
        assert_eq!(ids(&suggest(&all, Focus::User, " MAROUK ", false)), ["a"]);
        // An account matched by its email works the same.
        assert_eq!(ids(&suggest(&all, Focus::Password, "other@example.com", false)), ["c"]);
        // Both boxes have text: nothing, wherever the focus is.
        assert!(suggest(&all, Focus::User, "marouk", true).is_empty());
        assert!(suggest(&all, Focus::Password, "marouk", true).is_empty());
        assert!(suggest(&all, Focus::Password, "someone-new", true).is_empty());
        // A password already in the password box (no name box): nothing there.
        assert!(suggest(&all, Focus::Password, "", true).is_empty());
        // "marouk" deleted: the accounts come back.
        assert_eq!(ids(&suggest(&all, Focus::User, "", false)), ["a", "b", "c"]);
        // Part of an account: the ones it fits; nothing fits, nothing shows.
        assert_eq!(ids(&suggest(&all, Focus::User, "maro", false)), ["a", "b"]);
        assert_eq!(ids(&suggest(&all, Focus::User, "alt@", false)), ["b"]);
        assert_eq!(ids(&suggest(&all, Focus::Password, "maroa", false)), ["b"]);
        assert!(suggest(&all, Focus::User, "nobody", false).is_empty());
        // An empty saved username never "matches" an empty box as an exact account.
        assert_eq!(ids(&suggest(&[&c], Focus::Password, "", false)), ["c"]);
    }

    #[test]
    fn code_boxes_are_recognised_by_label_or_by_the_window_asking_for_one() {
        // Discord's MFA step and XIVLauncher's OTP window.
        assert!(is_code_box(&[field(0, "6-digit authentication code", false, true)], "Discord"));
        assert!(is_code_box(&[field(0, " otptextbox", false, true)], "Enter OTP key"));
        assert!(is_code_box(&[field(0, "enter discord auth code", false, true)], "Discord"));
        // An unnamed lone box in a window titled for a code.
        assert!(is_code_box(&[field(0, "", false, true)], "Enter OTP key"));
        // Never a password box, a search box, or a sign-in name box.
        assert!(!is_code_box(&[field(0, "password", true, true)], "Enter OTP key"));
        assert!(!is_code_box(&[field(0, "search", false, true)], "Discord"));
        assert!(!is_code_box(&[field(0, " loginusername", false, true), field(1, " loginpassword", true, false)], "XIVLauncher"));
        // A "code" box next to a password box is not a 2FA box (a promo or a passcode form).
        assert!(!is_code_box(&[field(0, "promo code", false, true), field(1, "password", true, false)], "Shop"));
    }

    #[test]
    fn codes_for_an_app_come_from_its_logins_and_its_sites_issuer() {
        let mut i = index();
        let otp = serde_json::json!({ "secret": "JBSWY3DPEHPK3PXP", "digits": 6, "period": 30, "algorithm": "SHA1" });
        i.logins.push(Login { id: "se2".into(), name: "Square Enix alt".into(), username: "maroalt".into(), apps: vec!["xivlauncher.exe".into()], otp: Some(otp.clone()), ..Default::default() });
        i.logins.push(Login { id: "se3".into(), name: "Square Enix main".into(), username: "marouk".into(), apps: vec!["xivlauncher.exe".into()], otp: Some(otp.clone()), ..Default::default() });
        i.codes.push(Code { id: "sec".into(), issuer: "Square Enix".into(), account: "spare".into(), words: vec!["squareenix".into()], otp: Some(otp.clone()) });
        i.codes.push(Code { id: "gh".into(), issuer: "GitHub".into(), account: "me".into(), words: vec!["github".into()], otp: Some(otp) });
        let got: Vec<String> = i.codes_for_app("XIVLauncher.exe", None).iter().map(|c| c.id.clone()).collect();
        assert_eq!(got, ["se2", "se3", "sec"]);
        // The login used last comes first: the OTP window has no username to go by.
        let got: Vec<String> = i.codes_for_app("XIVLauncher.exe", Some("se3")).iter().map(|c| c.id.clone()).collect();
        assert_eq!(got, ["se3", "se2", "sec"]);
        assert!(i.codes_for_app("com.example.mystery", None).is_empty());
    }

    #[test]
    fn the_list_never_covers_the_apps_controls() {
        let screen = Rect { left: 0, top: 0, right: 2560, bottom: 1400 };
        // XIVLauncher-like: a compact window with the Log in button right under the password box.
        let window = Rect { left: 900, top: 300, right: 1500, bottom: 900 };
        let field = Rect { left: 950, top: 500, right: 1450, bottom: 530 };
        let login_button = Rect { left: 950, top: 545, right: 1450, bottom: 580 };
        let (w, h) = (300, 150);
        // No room beside the box inside the window: just outside, right of the window, at the box's height.
        assert_eq!(place(field, window, screen, w, h, &[field, login_button], 6), Some((1506, 500)));
        // The window against the right edge: left of it instead.
        let right_window = Rect { left: 1960, top: 300, right: 2560, bottom: 900 };
        let right_field = Rect { left: 2010, top: 500, right: 2510, bottom: 530 };
        assert_eq!(place(right_field, right_window, screen, w, h, &[right_field], 6), Some((1654, 500)));
        // Free space beside the box inside a big window: there, overlapping nothing.
        let big = Rect { left: 0, top: 0, right: 2560, bottom: 1400 };
        let small_field = Rect { left: 100, top: 200, right: 500, bottom: 230 };
        let got = place(small_field, big, screen, w, h, &[small_field, Rect { left: 100, top: 250, right: 500, bottom: 280 }], 6).unwrap();
        assert_eq!(got, (506, 200));
        // A full-screen window full of controls: nothing at all rather than covering any of them.
        let crowded = [Rect { left: 0, top: 0, right: 2560, bottom: 1400 }];
        assert_eq!(place(small_field, big, screen, w, h, &crowded, 6), None);
    }

}
