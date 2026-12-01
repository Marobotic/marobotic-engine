// Tries the Proton provider against the real Proton: signs in, lists the folders and the first 5 inbox subjects,
// decrypts one body. Nothing is kept. Run from the repo root:
//   PROTON_USER=you@proton.me PROTON_PASS='...' [PROTON_TOTP=123456] [PROTON_MAILBOX_PASS='...'] [PROTON_CAPTCHA_TOKEN=done] \
//     npx tsx apps/letterbox/server/proton-try.ts
// Anything not set in the environment is asked for on the terminal: a CAPTCHA prints Proton's page to solve in a
// browser, then type "done" (each run gets a fresh CAPTCHA, so it can't be solved ahead).
import { createInterface } from "node:readline/promises";
import { proton } from "./proton.ts";
import type { LoginStep } from "./mail.ts";

const env = (k: string) => process.env[k]?.trim() || "";
const user = env("PROTON_USER"), pass = process.env.PROTON_PASS ?? "";
if (!user || !pass) {
  console.error("Set PROTON_USER and PROTON_PASS (and PROTON_TOTP, PROTON_MAILBOX_PASS, PROTON_CAPTCHA_TOKEN when asked).");
  process.exit(2);
}
const answers: Record<string, string> = { totp: env("PROTON_TOTP"), "mailbox-password": process.env.PROTON_MAILBOX_PASS ?? "", captcha: env("PROTON_CAPTCHA_TOKEN") };

let step: LoginStep = await proton.login(user, pass);
const used = new Set<string>();
while (!step.done) {
  console.log(`Proton wants ${step.need}${step.prompt ? `: ${step.prompt}` : ""}${step.url ? `\n  ${step.url}` : ""}`);
  let a = used.has(step.need) ? "" : answers[step.need] ?? "";
  used.add(step.need);
  if (!a) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    a = (await rl.question(step.need === "captcha" ? "Solve it in a browser, then type done: " : "> ")).trim();
    rl.close();
  }
  if (!a) { console.error("no answer"); process.exit(1); }
  step = await step.next(a);
}
console.log("signed in; addresses:", step.mailboxes.map((m) => m.email).join(", "));
let secret = step.secret;
const first = step.mailboxes[0];
if (!first) { console.error("no addresses"); process.exit(1); }
const box = proton.open(secret, first.id, (s) => { secret = s; console.log("(session refreshed)"); });
try {
  console.log("folders:", (await box.folders()).map((f) => `${f.path} [${f.type}]`).join(", "));
  const inbox = await box.messages({ folderId: "0", limit: 5 });
  for (const m of inbox) console.log(`  ${new Date(m.time).toISOString().slice(0, 16)}  ${m.unread ? "*" : " "} ${m.from}: ${m.subject}`);
  if (inbox[0]) {
    const m = await box.message("0", inbox[0].id);
    const text = m.html.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    console.log(`body of "${m.subject}" (${m.attachments.length} attachment(s)):\n  ${text.slice(0, 300)}`);
  }
} finally {
  await proton.logout(secret);   // ends this test session on Proton's side
  console.log("signed out");
}
