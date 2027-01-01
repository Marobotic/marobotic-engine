// What every mail provider gives the server: Zoho (zoho.ts), Outlook (outlook.ts), Proton (proton.ts), Tuta (tuta.ts).
// The server and the client only ever see these shapes, so a provider is one file that fills them in.
//
// Ids: every id (folder, message, attachment) is an opaque string the provider makes and reads back. It must match
// SAFE_ID below (the server checks that much before handing it over), and the provider checks the rest itself.
//
// Folders: the system folders use these `type`s and paths, whatever the provider calls them, so the same folder in
// two providers lines up as one in "All accounts":
//   Inbox /Inbox, Drafts /Drafts, Sent /Sent, Spam /Spam, Trash /Trash, Archive /Archive, Outbox /Outbox,
//   Templates /Templates, Snoozed /Snoozed.
// Any other folder has type "Custom" and a path of its names from the top, "/Parent/Child". `name` is what the
// sidebar shows (the provider's own name for a custom folder, the English name above for a system one).

export type Folder = { id: string; name: string; type: string; path: string };
export type Summary = {
  id: string; threadId: string | null; threadCount: number; folderId: string;
  from: string; fromAddress: string; to: string; subject: string; summary: string;
  time: number; unread: boolean; attachment: boolean; flagged: boolean;
  account?: string;   // which of the person's mailboxes it is in (the server fills it in)
};
export type Attachment = { id: string; name: string; size: number };
export type UnsubscribeInfo = {
  url?: string;
  mailto?: string;
  oneClick?: boolean;
  listId?: string;
  source: "header" | "body";
};
export type Message = {
  id: string; folderId: string; from: string; fromAddress: string; to: string; cc: string;
  subject: string; time: number; html: string; attachments: Attachment[];
};
/** An uploaded file waiting to be sent: whatever string fields its provider needs to find it again at send time.
 *  `name` is always there. The client keeps it and hands it back with the mail. */
export type Upload = { name: string } & Record<string, string>;
export type Outgoing = { to: string; cc?: string; bcc?: string; subject: string; html: string; attachments?: Upload[]; replyTo?: string };
/** Mark read/unread, move to or out of Spam, star (important) or unstar. */
export type Action = "read" | "unread" | "spam" | "notspam" | "important" | "unimportant";
/** Whole-folder actions: every message in it marked read, or the folder emptied. */
export type FolderAction = "readall" | "empty";
export type MailboxInfo = { id: string; email: string; name: string };

/** One open mailbox; the tests stand in a fake one. `start` is 1-based everywhere, newest mail first. */
export interface Mailbox {
  /** Every mailbox this sign-in can open (usually one). */
  mailboxes(): Promise<MailboxInfo[]>;
  accountInfo(): Promise<MailboxInfo>;
  folders(): Promise<Folder[]>;
  /** No folderId with unread: unread mail in every folder but Spam and Trash. flagged: starred mail anywhere. */
  messages(q: { folderId?: string; unread?: boolean; flagged?: boolean; start?: number; limit?: number }): Promise<Summary[]>;
  search(q: string, start?: number, limit?: number): Promise<Summary[]>;
  /** Opening a message does not mark it read; the client asks for that. Inline pictures come as data: URLs. */
  message(folderId: string, id: string): Promise<Message>;
  attachment(folderId: string, id: string, attachmentId: string): Promise<Response>;
  update(action: Action, ids: string[]): Promise<void>;
  /** To Trash, or gone for good when `forever` (the client asks for that in Spam and Trash). */
  remove(folderId: string, id: string, forever: boolean): Promise<void>;
  countFolder(folderId: string, until?: number): Promise<number>;
  /** `until`: a deadline (ms) for emptying; `more` says mail was left for another call. */
  folderAction(action: FolderAction, folderId: string, until?: number, onProgress?: (ids: string[]) => void | Promise<void>): Promise<{ deleted: number; more: boolean }>;
  upload(name: string, body: Buffer): Promise<Upload>;
  send(m: Outgoing): Promise<void>;
  /** Batch-reads List-Unsubscribe / List-Unsubscribe-Post headers for the given messages (by message id). */
  unsubscribeHeaders?(items: { folderId: string; id: string }[]): Promise<Map<string, UnsubscribeInfo | null>>;
  /** Optional provider-native one-click unsubscribe (e.g. Proton's server-side endpoint). */
  nativeUnsubscribe?(id: string): Promise<boolean>;
}

/** What the server checks of any id before a provider sees it. */
export const SAFE_ID = /^[A-Za-z0-9_\-=+/.:!~]{1,512}$/;

export type ProviderId = "zoho" | "outlook" | "proton" | "tuta";
export const PROVIDER_NAMES: Record<ProviderId, string> = { zoho: "Zoho Mail", outlook: "Outlook", proton: "Proton Mail", tuta: "Tuta Mail" };

/** A finished sign-in: the secret the server seals and keeps (tokens, keys: whatever the provider needs to open
 *  the mailbox again without the password), and the mailboxes it opens. */
export type SignedIn = { done: true; secret: string; mailboxes: MailboxInfo[] };
/** A sign-in that needs one more answer from the person: a 2FA code, Proton's second (mailbox) password, or a
 *  solved CAPTCHA (the token the provider's CAPTCHA page gives back). `next` takes the answer. */
export type LoginStep = SignedIn | {
  done: false;
  need: "totp" | "mailbox-password" | "captcha";
  /** For captcha: the provider's page to solve it on. */
  url?: string;
  /** A short line for the person, e.g. "Enter the 6-digit code from your authenticator app". */
  prompt?: string;
  next(answer: string): Promise<LoginStep>;
};

/** A provider whose sign-in is an email and password typed into Letterbox (Proton, Tuta). */
export interface PasswordProvider {
  login(email: string, password: string): Promise<LoginStep>;
  /** Opens a mailbox from its sealed secret. `save` is called with a new secret whenever it changes (a refreshed
   *  token), so the next start still opens it. `mailboxId` is one of the ids `login` returned. */
  open(secret: string, mailboxId: string, save: (secret: string) => void): Mailbox;
  /** Ends the session behind a secret, when its last mailbox is removed. Never throws. */
  logout(secret: string): Promise<void>;
}

export const failure = (status: number, message: string) => Object.assign(new Error(message), { status });
