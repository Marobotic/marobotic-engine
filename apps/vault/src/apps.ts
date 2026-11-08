// Which Windows app or Android app a login belongs to, and the website behind it: one account, every
// app. An app id is what the operating system already calls the app:
//   Windows:  the program's file name, lower case - "discord.exe", "xivlauncher.exe"
//   Android:  the application id (package) - "com.discord", "com.valvesoftware.android.steam.community"
// A login keeps the ids in `apps` next to its website, so the same entry fills the site, the desktop
// app and the phone app. Matching is exact on the id, or - when the app is one of the ones below - on
// the site the app signs in to; never on a guessed name (a look-alike must not receive a password).
import { hostOf } from "./passwords.ts";
import { siteKey } from "./domains.ts";

/** Apps whose package or exe name says nothing about their site, and the site they sign in to. */
const KNOWN: [string, string][] = [
  ["discord.exe", "discord.com"], ["com.discord", "discord.com"],
  ["xivlauncher.exe", "square-enix.com"], ["com.square_enix.android_googleplay.ffxivapp", "square-enix.com"],
  ["steam.exe", "steampowered.com"], ["com.valvesoftware.android.steam.community", "steampowered.com"],
  ["battle.net.exe", "battle.net"], ["com.blizzard.bma", "battle.net"], ["com.blizzard.wtcg.hearthstone", "battle.net"],
  ["epicgameslauncher.exe", "epicgames.com"], ["com.epicgames.portal", "epicgames.com"],
  ["riotclientservices.exe", "riotgames.com"], ["com.riotgames.mobile.leagueconnect", "riotgames.com"],
  ["eadesktop.exe", "ea.com"], ["com.ea.game.pvz2_row", "ea.com"],
  ["ubisoftconnect.exe", "ubisoft.com"],
  ["xboxpcapp.exe", "xbox.com"], ["microsoft.xboxapp", "xbox.com"], ["com.microsoft.xboxone.smartglass", "xbox.com"],
  ["spotify.exe", "spotify.com"], ["com.spotify.music", "spotify.com"],
  ["com.netflix.mediaclient", "netflix.com"],
  ["com.amazon.mshop.android.shopping", "amazon.com"], ["com.amazon.avod.thirdpartyclient", "amazon.com"],
  ["com.paypal.android.p2pmobile", "paypal.com"],
  ["com.instagram.android", "instagram.com"],
  ["com.facebook.katana", "facebook.com"], ["com.facebook.orca", "facebook.com"],
  ["com.whatsapp", "whatsapp.com"], ["com.whatsapp.w4b", "whatsapp.com"],
  ["org.telegram.messenger", "telegram.org"], ["org.telegram.plus", "telegram.org"],
  ["org.thoughtcrime.securesms", "signal.org"],
  ["com.reddit.frontpage", "reddit.com"],
  ["tv.twitch.android.app", "twitch.tv"], ["twitch.exe", "twitch.tv"],
  ["com.zhiliaoapp.musically", "tiktok.com"], ["com.ss.android.ugc.trill", "tiktok.com"],
  ["com.twitter.android", "x.com"],
  ["com.github.android", "github.com"], ["githubdesktop.exe", "github.com"],
  ["com.google.android.gm", "google.com"], ["com.google.android.youtube", "google.com"],
  ["com.microsoft.office.outlook", "microsoft.com"], ["com.microsoft.teams", "microsoft.com"], ["ms-teams.exe", "microsoft.com"],
  ["com.microsoft.rdc.androidx", "microsoft.com"], ["outlook.exe", "microsoft.com"],
  ["com.dropbox.android", "dropbox.com"], ["dropbox.exe", "dropbox.com"],
  ["ch.protonmail.android", "proton.me"], ["ch.protonvpn.android", "proton.me"],
  ["net.mullvad.mullvadvpn", "mullvad.net"], ["mullvad-vpn.exe", "mullvad.net"],
  ["com.nordvpn.android", "nordvpn.com"], ["nordvpn.exe", "nordvpn.com"],
  ["protonvpn.exe", "proton.me"],
  ["com.slack", "slack.com"], ["slack.exe", "slack.com"],
  ["us.zoom.videomeetings", "zoom.us"], ["zoom.exe", "zoom.us"],
  ["notion.id", "notion.so"], ["notion.exe", "notion.so"],
  ["com.figma.mirror", "figma.com"], ["figma.exe", "figma.com"],
  ["com.canva.editor", "canva.com"],
  ["com.openai.chatgpt", "openai.com"],
  ["com.anthropic.claude", "anthropic.com"],
  ["obsidian.exe", "obsidian.md"],
  ["filezilla.exe", "filezilla-project.org"],
  ["winscp.exe", "winscp.net"],
  ["thunderbird.exe", "thunderbird.net"],
];

const BY_APP = new Map<string, string>(KNOWN);

/** Windows programs that are browsers: their sign-ins belong to the page (the browser extension), not
 *  to a window-wide suggestion. Never filled by the desktop helper. */
const BROWSERS = new Set(["chrome.exe", "msedge.exe", "brave.exe", "firefox.exe", "opera.exe", "opera_gx.exe", "vivaldi.exe", "arc.exe", "chromium.exe", "librewolf.exe", "waterfox.exe"]);

const bare = (s: string) => s.trim().toLowerCase().replace(/^androidapp:\/\//, "");

/** An app id as the operating system reports it: "Discord.exe" -> "discord.exe",
 *  "com.discord/com.discord.MainActivity" -> "com.discord", "discord" -> "discord.exe". */
export function appId(raw: string): string {
  let s = bare(raw);
  if (s.includes("\\") || /^[a-z]:\//i.test(s)) s = s.split(/[\\/]/).pop() ?? s;   // a full program path
  const file = s.split("/")[0] ?? "";   // an Android activity after the package
  if (!file || file.includes(" ")) return "";
  // A Windows program, written with or without .exe: one id, "discord.exe".
  if (!file.includes(".")) return `${file}.exe`;
  return file;
}

export const isBrowserApp = (app: string) => BROWSERS.has(appId(app));

/** The site an app signs in to when it is one Vault already knows ("" when it isn't). */
export function siteForApp(app: string): string {
  const id = appId(app);
  if (!id) return "";
  return BY_APP.get(id) ?? "";
}

/** Every app id a login belongs to: the ones saved in `apps` plus the older `androidapp://` addresses. */
export function loginApps(login: { apps?: string[]; urls?: string[] }): string[] {
  const ids = [...(login.apps ?? []), ...(login.urls ?? []).filter((u) => u.toLowerCase().startsWith("androidapp://"))];
  return [...new Set(ids.map(appId).filter(Boolean))];
}

/** The site a login belongs to: its first https address ("" when it has none). */
export function loginSite(login: { urls?: string[] }): string {
  const url = (login.urls ?? []).find((u) => /^https?:\/\//i.test(u)) ?? (login.urls ?? []).find((u) => !u.toLowerCase().startsWith("androidapp://"));
  return url ? hostOf(url) : "";
}

/**
 * Whether this login is for this app. Exact app id (the user said so), or the app's known site is one
 * of the login's sites. A login saved for discord.com fills Discord without anyone adding the exe:
 * one account, all apps.
 */
export function appMatchesLogin(login: { apps?: string[]; urls?: string[] }, app: string): boolean {
  const id = appId(app);
  if (!id) return false;
  if (loginApps(login).includes(id)) return true;
  const site = siteForApp(id);
  if (!site) return false;
  return (login.urls ?? []).some((u) => !u.toLowerCase().startsWith("androidapp://") && siteKey(hostOf(u)) === siteKey(site));
}

/** The app id for a website's own app, e.g. discord.com -> "discord.exe" + "com.discord", for the
 *  editor's "also fills" line. */
export function knownAppsForSite(hostOrUrl: string): string[] {
  const key = siteKey(hostOrUrl);
  if (!key) return [];
  return KNOWN.filter(([, site]) => siteKey(site) === key).map(([app]) => app);
}

/** The known app table, as sent to the native side (Android and Windows) so it matches without a copy
 *  of this file: {"com.discord": "discord.com", ...}. */
export function appDomains(): Record<string, string> {
  return Object.fromEntries(KNOWN.map(([app, site]) => [app, site]));
}
