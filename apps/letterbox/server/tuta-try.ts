// Tries the Tuta provider against a real account, without the rest of Letterbox:
//
//   TUTA_USER=me@tuta.io TUTA_PASS='...' [TUTA_TOTP=123456] npx tsx apps/letterbox/server/tuta-try.ts
//
// Signs in (a new Tuta session named "Letterbox"), lists the folders and the newest 5 inbox subjects, opens the newest
// inbox mail and prints the first 300 characters of its body, then ends the session again. The secret is never printed.
import { tuta } from "./tuta.ts";
import type { LoginStep } from "./mail.ts";

const user = process.env.TUTA_USER, pass = process.env.TUTA_PASS, totp = process.env.TUTA_TOTP;
if (!user || !pass) {
  console.error("Set TUTA_USER and TUTA_PASS (and TUTA_TOTP if the account has an authenticator app).");
  process.exit(2);
}

let secret: string | null = null;
try {
  let step: LoginStep = await tuta.login(user, pass);
  if (!step.done) {
    if (step.need !== "totp") throw new Error(`Tuta wants ${step.need}, which this tool can't give`);
    if (!totp) throw new Error("This account needs a code from its authenticator app: set TUTA_TOTP and run again quickly");
    step = await step.next(totp);
    if (!step.done) throw new Error(step.prompt ?? "The code was not accepted");
  }
  secret = step.secret;
  console.log("Signed in. Mailboxes:");
  for (const m of step.mailboxes) console.log(`  ${m.email}  ${m.name ? `(${m.name})` : ""}  id ${m.id}`);

  const first = step.mailboxes[0];
  if (!first) throw new Error("This account has no mailbox");
  const box = tuta.open(secret, first.id, () => console.log("(the secret changed; Letterbox would save it now)"));

  const folders = await box.folders();
  console.log(`\nFolders of ${first.email}:`);
  for (const f of folders) console.log(`  ${f.type.padEnd(8)} ${f.path}`);

  const inbox = folders.find((f) => f.type === "Inbox");
  if (!inbox) throw new Error("No inbox");
  const newest = await box.messages({ folderId: inbox.id, start: 1, limit: 5 });
  console.log("\nNewest inbox mail:");
  for (const m of newest) console.log(`  ${new Date(m.time).toISOString().slice(0, 16)}  ${m.unread ? "*" : " "} ${m.from.slice(0, 30).padEnd(30)}  ${m.subject}`);

  if (newest[0]) {
    const m = await box.message(inbox.id, newest[0].id);
    const text = m.html.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    console.log(`\nBody of "${m.subject}" (${m.html.length} chars of HTML, ${m.attachments.length} attachment(s)):`);
    console.log(`  ${text.slice(0, 300)}`);
  }
} catch (e) {
  const err = e as Error & { status?: number };
  console.error(`\nFailed${err.status ? ` (${err.status})` : ""}: ${err.message}`);
  if (process.env.TUTA_DEBUG) console.error(err.stack);
  process.exitCode = 1;
} finally {
  if (secret) { await tuta.logout(secret); console.log("\nSession ended."); }
}
