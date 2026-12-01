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
const OTP_WORDS: [&str; 9] = ["otp", "2fa", "mfa", "one-time", "one time", "verification", "verify", "security code", "auth code"];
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

/// What the popup shows for one login: the name first, then the sign-in username or email.
pub fn row_for(login: &Login, email_field: bool) -> (String, String) {
    let name = if login.name.trim().is_empty() {
        login.who()
    } else {
        login.name.trim().to_string()
    };
    (name, login.sign_in_name(email_field))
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
        // A 6-digit code box is not a password box, and Vault does not fill codes on Windows.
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

    #[test]
    fn app_suggestion_rows_show_name_then_the_sign_in_username() {
        let login = Login {
            id: "work".into(),
            name: "Work account".into(),
            username: "maro-user".into(),
            email: "maro@example.invalid".into(),
            ..Default::default()
        };

        assert_eq!(row_for(&login, false), ("Work account".into(), "maro-user".into()));
        assert_eq!(
            row_for(&login, true),
            ("Work account".into(), "maro@example.invalid".into())
        );
    }
}
