/**
 * Mail queue: drafts that this server sends itself at a planned time.
 *
 * An entry points at a draft in the mailbox and remembers what the draft
 * looked like when it was queued (recipients, subject, text, attachments).
 * At the planned time the server reads the draft again and sends it only if
 * it is still the same. A draft that was deleted cancels its entry, a draft
 * that changed is held, so nothing goes out that nobody looked at.
 *
 * The queue lives in one JSON file and survives restarts. Sending happens
 * in the server process: no browser and no kMail schedule are involved.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MailApiError, type DraftSnapshot, type FetchedDraft } from "./mail-client.js";

export type QueueStatus = "queued" | "sending" | "sent" | "held" | "cancelled";

export interface QueueEntry {
  id: string;
  mailbox_uuid: string;
  mailbox: string;
  draft_uuid: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  attachments: number;
  /** Hash of the draft as it was when queued. */
  fingerprint: string;
  /** Planned time, ISO 8601 in UTC. */
  send_at: string;
  status: QueueStatus;
  created_at: string;
  updated_at: string;
  /** Failed tries so far. */
  failures: number;
  next_attempt_at: string | null;
  sent_at: string | null;
  /** Why the entry is held or cancelled, or a remark on a send that could not be confirmed. */
  note: string | null;
  last_error: string | null;
}

/** The part of MailClient the queue needs. */
export interface QueueMail {
  resolveMailbox(selector?: string): Promise<{ uuid: string; email: string }>;
  fetchDraft(mailboxUuid: string, draftUuid: string): Promise<FetchedDraft>;
  sendFetchedDraft(mailboxUuid: string, draftUuid: string, fetched: FetchedDraft): Promise<unknown>;
}

export interface MailQueueOptions {
  /** JSON file holding the queue. */
  file: string;
  mail: QueueMail;
  now?: () => number;
  /** An entry found this long after its planned time is held instead of sent (default 120). */
  maxLateMinutes?: number;
  /** Waits before the next try after a failure; one more failure after the last wait holds the entry. */
  retryDelaysMinutes?: number[];
  /** Time zone for the readable send time in tool results (default Europe/Zurich). */
  timeZone?: string;
  log?: (message: string) => void;
}

const MINUTE = 60_000;
/** A send time this far in the past still counts as "now". */
const PAST_TOLERANCE_MS = 5 * MINUTE;
const MAX_AHEAD_MS = 180 * 24 * 60 * MINUTE;
const MAX_CLOSED_ENTRIES = 500;
const OPEN: readonly QueueStatus[] = ["queued", "sending", "held"];

export function draftFingerprint(s: DraftSnapshot): string {
  return createHash("sha256")
    .update(JSON.stringify([s.to, s.cc, s.bcc, s.subject, s.text, s.attachments, s.inReplyTo]))
    .digest("hex");
}

/** True when the API says the draft does not exist (deleted, or already sent). */
function isGone(error: unknown): boolean {
  if (error instanceof MailApiError && error.status === 404) return true;
  return error instanceof Error && /draft[_ ]not[_ ]found|message[_ ]not[_ ]found/i.test(error.message);
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300);
}

export class MailQueue {
  private readonly file: string;
  private readonly mail: QueueMail;
  private readonly now: () => number;
  private readonly maxLateMs: number;
  private readonly retryDelaysMs: number[];
  private readonly timeZone: string;
  private readonly log: (message: string) => void;
  private entries: QueueEntry[] = [];
  private ticking = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: MailQueueOptions) {
    this.file = options.file;
    this.mail = options.mail;
    this.now = options.now ?? Date.now;
    this.maxLateMs = (options.maxLateMinutes ?? 120) * MINUTE;
    this.retryDelaysMs = (options.retryDelaysMinutes ?? [1, 5, 15, 30]).map((m) => m * MINUTE);
    this.timeZone = options.timeZone ?? "Europe/Zurich";
    this.log = options.log ?? ((m) => console.error(m));
    // Both fail at start: an unknown time zone, and a queue file that cannot be read
    // (better than running with a queue that silently lost its entries).
    new Intl.DateTimeFormat("de-CH", { timeZone: this.timeZone });
    this.load();
  }

  // ---- Storage -------------------------------------------------------------

  private load(): void {
    if (!existsSync(this.file)) {
      mkdirSync(dirname(this.file), { recursive: true });
      this.save();
      return;
    }
    const parsed: unknown = JSON.parse(readFileSync(this.file, "utf8"));
    const list = typeof parsed === "object" && parsed !== null ? (parsed as { entries?: unknown }).entries : undefined;
    if (!Array.isArray(list)) throw new Error(`Mail queue file ${this.file} is not a queue file`);
    this.entries = list as QueueEntry[];
  }

  /** Write the whole queue; the rename keeps the old file intact if the write fails. */
  private save(): void {
    const closed = this.entries.filter((e) => !OPEN.includes(e.status));
    if (closed.length > MAX_CLOSED_ENTRIES) {
      const drop = new Set(
        closed
          .sort((a, b) => a.updated_at.localeCompare(b.updated_at))
          .slice(0, closed.length - MAX_CLOSED_ENTRIES)
          .map((e) => e.id),
      );
      this.entries = this.entries.filter((e) => !drop.has(e.id));
    }
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, entries: this.entries }, null, 1), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  private iso(ms: number = this.now()): string {
    return new Date(ms).toISOString();
  }

  private touch(entry: QueueEntry, changes: Partial<QueueEntry>): void {
    Object.assign(entry, changes, { updated_at: this.iso() });
    this.save();
  }

  // ---- Tool operations -----------------------------------------------------

  view(entry: QueueEntry) {
    const local = new Intl.DateTimeFormat("de-CH", {
      timeZone: this.timeZone,
      dateStyle: "short",
      timeStyle: "short",
    }).format(new Date(entry.send_at));
    return {
      id: entry.id,
      status: entry.status,
      mailbox: entry.mailbox,
      draft_uuid: entry.draft_uuid,
      to: entry.to.join(", "),
      cc: entry.cc.join(", "),
      bcc: entry.bcc.join(", "),
      subject: entry.subject,
      attachments: entry.attachments,
      send_at: entry.send_at,
      send_at_local: `${local} (${this.timeZone})`,
      sent_at: entry.sent_at,
      failures: entry.failures,
      next_attempt_at: entry.next_attempt_at,
      note: entry.note,
      last_error: entry.last_error,
    };
  }

  /**
   * Queue a draft for a time. Queueing a draft that already waits (or is
   * held) replaces that entry: new time, and the draft as it is now.
   */
  async add(mailboxSelector: string | undefined, draftUuid: string, sendAt: string) {
    const when = Date.parse(sendAt);
    const now = this.now();
    if (Number.isNaN(when)) throw new Error("send_at is not a valid date-time");
    if (when < now - PAST_TOLERANCE_MS) throw new Error(`send_at ${sendAt} is in the past (server time ${this.iso(now)})`);
    if (when > now + MAX_AHEAD_MS) throw new Error("send_at is more than 180 days ahead");

    const mailbox = await this.mail.resolveMailbox(mailboxSelector);
    let fetched: FetchedDraft;
    try {
      fetched = await this.mail.fetchDraft(mailbox.uuid, draftUuid);
    } catch (error) {
      if (isGone(error)) throw new Error(`Draft ${draftUuid} does not exist in ${mailbox.email}`);
      throw error;
    }
    const s = fetched.snapshot;
    if (s.to.length + s.cc.length + s.bcc.length === 0) throw new Error("The draft has no recipient");

    const fields = {
      to: s.to,
      cc: s.cc,
      bcc: s.bcc,
      subject: s.subject,
      attachments: s.attachments.length,
      fingerprint: draftFingerprint(s),
      send_at: this.iso(Math.max(when, now)),
      status: "queued" as const,
      failures: 0,
      next_attempt_at: null,
      sent_at: null,
      note: null,
      last_error: null,
    };
    const existing = this.entries.find(
      (e) => e.mailbox_uuid === mailbox.uuid && e.draft_uuid === draftUuid && OPEN.includes(e.status),
    );
    if (existing) {
      if (existing.status === "sending") throw new Error("This draft is being sent right now");
      this.touch(existing, fields);
      return { ...this.view(existing), replaced: true };
    }
    const entry: QueueEntry = {
      id: randomUUID().slice(0, 8),
      mailbox_uuid: mailbox.uuid,
      mailbox: mailbox.email,
      draft_uuid: draftUuid,
      created_at: this.iso(),
      updated_at: this.iso(),
      ...fields,
    };
    this.entries.push(entry);
    this.save();
    return { ...this.view(entry), replaced: false };
  }

  /** Open entries by planned time, then the most recently closed ones. */
  list(options: { status?: QueueStatus; limit?: number } = {}) {
    const limit = options.limit ?? 20;
    const pick = (statuses: readonly QueueStatus[]) => this.entries.filter((e) => statuses.includes(e.status));
    if (options.status) {
      const list = pick([options.status]).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      return { server_time: this.iso(), entries: list.slice(0, limit).map((e) => this.view(e)) };
    }
    const open = pick(OPEN).sort((a, b) => a.send_at.localeCompare(b.send_at));
    const closed = pick(["sent", "cancelled"]).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return {
      server_time: this.iso(),
      entries: open.map((e) => this.view(e)),
      recently_closed: closed.slice(0, limit).map((e) => this.view(e)),
    };
  }

  /** Take a waiting or held entry out of the queue. The draft stays in the mailbox. */
  cancel(id: string) {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) throw new Error(`No queue entry ${id}`);
    if (entry.status === "sending") throw new Error("This entry is being sent right now and cannot be cancelled");
    if (entry.status !== "queued" && entry.status !== "held") throw new Error(`Entry ${id} is already ${entry.status}`);
    this.touch(entry, { status: "cancelled", note: "cancelled through the queue", next_attempt_at: null });
    return this.view(entry);
  }

  // ---- Sending -------------------------------------------------------------

  start(intervalSeconds = 20): void {
    if (this.timer) return;
    const run = () => {
      this.tick().catch((error) => this.log(`mail queue: tick failed: ${message(error)}`));
    };
    this.timer = setInterval(run, intervalSeconds * 1000);
    this.timer.unref();
    run();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Send every entry that is due. Runs one at a time; a second call while one runs does nothing. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      // "sending" exists only inside this method, so one found here was cut off by a stop.
      for (const entry of this.entries.filter((e) => e.status === "sending")) {
        await this.reconcile(entry);
      }
      const now = this.now();
      const due = this.entries
        .filter(
          (e) =>
            e.status === "queued" &&
            Date.parse(e.send_at) <= now &&
            (e.next_attempt_at === null || Date.parse(e.next_attempt_at) <= now),
        )
        .sort((a, b) => a.send_at.localeCompare(b.send_at));
      for (const entry of due) {
        await this.process(entry);
      }
    } finally {
      this.ticking = false;
    }
  }

  /** The server stopped while this entry was being sent: the draft tells whether it went out. */
  private async reconcile(entry: QueueEntry): Promise<void> {
    try {
      await this.mail.fetchDraft(entry.mailbox_uuid, entry.draft_uuid);
    } catch (error) {
      if (isGone(error)) {
        this.touch(entry, {
          status: "sent",
          sent_at: this.iso(),
          note: "the server stopped while sending and the draft is gone; check the Sent folder",
        });
        this.log(`mail queue: ${entry.id} treated as sent after a restart`);
      }
      // Any other error: leave it and look again on the next tick.
      return;
    }
    this.touch(entry, { status: "queued" });
  }

  private hold(entry: QueueEntry, note: string): void {
    this.touch(entry, { status: "held", note, next_attempt_at: null });
    this.log(`mail queue: ${entry.id} held: ${note}`);
  }

  private retryLater(entry: QueueEntry, error: unknown): void {
    const failures = entry.failures + 1;
    const delay = this.retryDelaysMs[failures - 1];
    if (delay === undefined) {
      this.touch(entry, { failures, last_error: message(error) });
      this.hold(entry, `gave up after ${failures} failed tries; queue it again to retry`);
      return;
    }
    this.touch(entry, {
      status: "queued",
      failures,
      last_error: message(error),
      next_attempt_at: this.iso(this.now() + delay),
    });
    this.log(`mail queue: ${entry.id} failed (${failures}), next try at ${entry.next_attempt_at}`);
  }

  private async process(entry: QueueEntry): Promise<void> {
    // A tool call may have cancelled or rescheduled the entry while an earlier one was sent.
    if (entry.status !== "queued" || Date.parse(entry.send_at) > this.now()) return;
    const lateMs = this.now() - Date.parse(entry.send_at);
    if (lateMs > this.maxLateMs) {
      this.hold(
        entry,
        `the planned time passed more than ${Math.round(this.maxLateMs / MINUTE)} minutes ago; queue it again to send it`,
      );
      return;
    }

    const seen = entry.updated_at;
    let fetched: FetchedDraft;
    try {
      fetched = await this.mail.fetchDraft(entry.mailbox_uuid, entry.draft_uuid);
    } catch (error) {
      if (entry.updated_at !== seen) return;
      if (isGone(error)) {
        this.touch(entry, {
          status: "cancelled",
          note: "the draft no longer exists (deleted, or sent from kMail)",
          next_attempt_at: null,
        });
        this.log(`mail queue: ${entry.id} cancelled, draft gone`);
      } else {
        this.retryLater(entry, error);
      }
      return;
    }
    // Cancelled or queued again while the draft was read.
    if (entry.updated_at !== seen) return;
    if (draftFingerprint(fetched.snapshot) !== entry.fingerprint) {
      this.hold(entry, "the draft changed after it was queued; queue it again to send the new version");
      return;
    }

    this.touch(entry, { status: "sending" });
    try {
      await this.mail.sendFetchedDraft(entry.mailbox_uuid, entry.draft_uuid, fetched);
    } catch (error) {
      // Whether it went out is not known from the error. A sent draft leaves the Drafts folder.
      try {
        await this.mail.fetchDraft(entry.mailbox_uuid, entry.draft_uuid);
      } catch (check) {
        if (isGone(check)) {
          this.touch(entry, {
            status: "sent",
            sent_at: this.iso(),
            last_error: message(error),
            note: "the send request failed but the draft is gone; check the Sent folder",
          });
          this.log(`mail queue: ${entry.id} treated as sent, draft gone after a failed request`);
        } else {
          this.touch(entry, { last_error: message(error) });
          this.hold(entry, "the send request failed and the draft could not be checked afterwards; check the Sent folder before queueing it again");
        }
        return;
      }
      // The draft is still there, so it was not sent.
      this.retryLater(entry, error);
      return;
    }
    this.touch(entry, { status: "sent", sent_at: this.iso(), next_attempt_at: null, note: null });
    this.log(`mail queue: ${entry.id} sent`);
  }
}
