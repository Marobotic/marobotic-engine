import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, type AppState, type Mine } from "../src/bridge.ts";

const unlocked: AppState = { app: true, unlocked: true, email: "a@b.c", key: "S0VZ", session: "s" };
const locked: AppState = { app: true, unlocked: false };
const closed: Mine = { open: false, viaApp: false, email: "" };

test("app unlocked and the extension locked: open with the app's key", () => {
  assert.equal(decide(unlocked, closed), "adopt");
});

test("app unlocked and the extension already open: nothing to do", () => {
  assert.equal(decide(unlocked, { open: true, viaApp: true, email: "A@b.c" }), "none");
  assert.equal(decide(unlocked, { open: true, viaApp: false, email: "other@x.y" }), "none");   // signed in by hand: left alone
});

test("the app switched to another account: a vault the app opened follows it", () => {
  assert.equal(decide(unlocked, { open: true, viaApp: true, email: "old@b.c" }), "adopt");
});

test("app locked, signed out or quit: a vault the app opened locks", () => {
  assert.equal(decide(locked, { open: true, viaApp: true, email: "a@b.c" }), "lock");
  assert.equal(decide({ app: false, unlocked: false }, { open: true, viaApp: true, email: "a@b.c" }), "lock");
});

test("app locked: a vault signed in by hand in the extension stays open", () => {
  assert.equal(decide(locked, { open: true, viaApp: false, email: "a@b.c" }), "none");
  assert.equal(decide(locked, closed), "none");
});

test("no native host, or an error answer: leave everything as it is", () => {
  assert.equal(decide(null, { open: true, viaApp: true, email: "a@b.c" }), "none");
  assert.equal(decide({ error: "unknown request" }, { open: true, viaApp: true, email: "a@b.c" }), "none");
  assert.equal(decide(null, closed), "none");
});

test("locked by hand: page checks stay locked; opening the popup clears suppression", () => {
  assert.equal(decide(unlocked, { ...closed, suppressed: true }), "none");
  assert.equal(decide(locked, { ...closed, suppressed: true }), "none");
  assert.equal(decide(unlocked, { ...closed, suppressed: true }), "none");
  assert.equal(decide(unlocked, { ...closed, suppressed: false }), "adopt");
});

test("an unlocked answer without a key is not an unlock", () => {
  assert.equal(decide({ app: true, unlocked: true, email: "a@b.c" }, closed), "none");
});
