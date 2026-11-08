import { test } from "node:test";
import assert from "node:assert/strict";
import { appDomains, appId, appMatchesLogin, isBrowserApp, knownAppsForSite, loginApps, loginSite, siteForApp } from "../src/apps.ts";

test("app ids: exe, package and a full program path are one shape", () => {
  assert.equal(appId("Discord.exe"), "discord.exe");
  assert.equal(appId("discord"), "discord.exe");
  assert.equal(appId("C:\\Program Files\\Discord\\Discord.exe"), "discord.exe");
  assert.equal(appId("com.discord"), "com.discord");
  assert.equal(appId("androidapp://com.discord"), "com.discord");
  assert.equal(appId("com.discord/com.discord.main.MainActivity"), "com.discord");
  assert.equal(appId(""), "");
});

test("the site behind an app, for the ones whose name doesn't say it", () => {
  assert.equal(siteForApp("com.discord"), "discord.com");
  assert.equal(siteForApp("discord.exe"), "discord.com");
  assert.equal(siteForApp("XIVLauncher.exe"), "square-enix.com");
  assert.equal(siteForApp("com.zhiliaoapp.musically"), "tiktok.com");   // TikTok's package says nothing
  assert.equal(siteForApp("com.example.thing"), "");
  assert.deepEqual(knownAppsForSite("https://discord.com/login"), ["discord.exe", "com.discord"]);
});

test("browsers are never desktop-filled", () => {
  for (const b of ["chrome.exe", "msedge.exe", "brave.exe", "firefox.exe", "vivaldi.exe"]) assert.ok(isBrowserApp(b), b);
  assert.ok(!isBrowserApp("discord.exe"));
});

test("one login, many apps: exact app ids and the known site both count", () => {
  const discord = { urls: ["https://discord.com"], apps: ["com.discord"] };
  assert.ok(appMatchesLogin(discord, "discord.exe"));            // by the known site
  assert.ok(appMatchesLogin(discord, "com.discord"));            // by the saved id
  assert.ok(!appMatchesLogin(discord, "com.discord.evil"));      // never a look-alike
  assert.ok(!appMatchesLogin(discord, "slack.exe"));

  const xiv = { urls: ["https://secure.square-enix.com"], apps: ["xivlauncher.exe"] };
  assert.ok(appMatchesLogin(xiv, "XIVLauncher.exe"));
  assert.ok(appMatchesLogin(xiv, "com.square_enix.android_googleplay.FFXIVApp"));   // same site, another app
  assert.ok(!appMatchesLogin(xiv, "steam.exe"));
});

test("older androidapp:// addresses keep working, and self-hosted apps match exactly", () => {
  assert.deepEqual(loginApps({ urls: ["https://discord.com", "androidapp://com.discord"] }), ["com.discord"]);
  assert.deepEqual(loginApps({ urls: ["https://discord.com"], apps: ["discord.exe", "com.discord"] }), ["discord.exe", "com.discord"]);
  const selfHosted = { urls: [], apps: ["com.marobotic.thing"] };
  assert.ok(appMatchesLogin(selfHosted, "com.marobotic.thing"));
  assert.ok(!appMatchesLogin(selfHosted, "com.marobotic.thing2"));
  assert.equal(loginSite({ urls: ["androidapp://com.discord", "https://discord.com"] }), "discord.com");
});

test("the table sent to the native sides is the same one used here", () => {
  const table = appDomains();
  assert.equal(table["com.discord"], "discord.com");
  assert.equal(table["xivlauncher.exe"], "square-enix.com");
  assert.ok(Object.keys(table).length > 40);
});
