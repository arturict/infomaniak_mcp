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
 *
 * Rules that keep a mail from going out twice or wrongly:
 * - One process owns the file (a lock file with a heartbeat). A second
 *   process neither sends nor accepts changes.
 * - Every change is written to disk before it counts. A mail is sent only
 *   after its entry is stored as "sending".
 * - After a send request without a clear answer the entry is never retried:
 *   it is marked sent if the draft is gone, else held for a look at Sent.
 */

import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname } from "node:path";
import { DraftGoneError, MailApiError, type DraftSnapshot, type FetchedDraft } from "./mail-client.js";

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
  /**
   * Set when a send of this entry got no clear answer or was cut off and the
   * draft was still there afterwards. The mail most likely did not go out,
   * but this draft is never sent from the queue again.
   */
  uncertain?: boolean;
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
  /** Wait after a send without a clear answer before the draft is looked at (default 15). */
  settleSeconds?: number;
  log?: (message: string) => void;
}

const MINUTE = 60_000;
/** A send time this far in the past still counts as "now". */
const PAST_TOLERANCE_MS = 5 * MINUTE;
const MAX_AHEAD_MS = 180 * 24 * 60 * MINUTE;
const MAX_CLOSED_ENTRIES = 500;
/** A lock whose heartbeat is older than this belongs to a process that died. */
const LOCK_STALE_MS = 90_000;
/**
 * The API still returns a sent draft for a moment (measured: present right
 * after the send, gone 3 seconds later), so a draft is looked at only this
 * long after a send that got no clear answer.
 */
const SETTLE_SECONDS = 15;
/** Looks at the draft of an entry cut off while sending before giving up. */
const MAX_RECONCILE_TRIES = 10;
const OPEN: readonly QueueStatus[] = ["queued", "sending", "held"];

export function draftFingerprint(s: DraftSnapshot): string {
  return createHash("sha256")
    .update(JSON.stringify([s.to, s.cc, s.bcc, s.subject, s.text, s.attachments, s.inReplyTo, s.from, s.replyTo, s.links]))
    .digest("hex");
}

/** True when the draft GET itself said the draft does not exist (deleted, or already sent). */
function isGone(error: unknown): boolean {
  return error instanceof DraftGoneError;
}

/** True when the API answered a request with a clear no, so the request had no effect. */
function wasRefused(error: unknown): boolean {
  return error instanceof MailApiError && error.refused;
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300);
}

/** Write `content` to `fd` and wait until it is on disk. */
function writeAndSync(fd: number, content: string): void {
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export class MailQueue {
  private readonly file: string;
  private readonly mail: QueueMail;
  private readonly now: () => number;
  private readonly maxLateMs: number;
  private readonly retryDelaysMs: number[];
  private readonly timeZone: string;
  private readonly settleMs: number;
  private readonly log: (message: string) => void;
  private readonly lockFile: string;
  private readonly lockId = randomUUID();
  private locked = false;
  /** Counts loads from disk; an operation that waited on the API checks that the entries are still the same objects. */
  private generation = 0;
  /** Counts the changes of each entry in this process, for the same check. */
  private readonly revision = new WeakMap<QueueEntry, number>();
  private stopping = false;
  private entries: QueueEntry[] = [];
  private ticking: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(options: MailQueueOptions) {
    this.file = options.file;
    this.mail = options.mail;
    this.now = options.now ?? Date.now;
    this.maxLateMs = (options.maxLateMinutes ?? 120) * MINUTE;
    this.retryDelaysMs = (options.retryDelaysMinutes ?? [1, 5, 15, 30]).map((m) => m * MINUTE);
    this.timeZone = options.timeZone ?? "Europe/Zurich";
    this.settleMs = (options.settleSeconds ?? SETTLE_SECONDS) * 1000;
    this.log = options.log ?? ((m) => console.error(m));
    this.lockFile = `${this.file}.lock`;
    // Both fail at start: an unknown time zone, and a queue file that cannot be read
    // (better than running with a queue that silently lost its entries).
    new Intl.DateTimeFormat("de-CH", { timeZone: this.timeZone });
    mkdirSync(dirname(this.file), { recursive: true });
    if (!this.tryLock()) this.log("mail queue: the queue file is held by another process; waiting for it");
  }

  // ---- Lock ----------------------------------------------------------------

  private lockOwner(): string | null {
    try {
      return readFileSync(this.lockFile, "utf8").trim();
    } catch {
      return null;
    }
  }

  private ownsLock(): boolean {
    return this.locked && this.lockOwner() === this.lockId;
  }

  /** Renew the heartbeat; called from its own timer so a slow send cannot let it go stale. */
  private beat(): void {
    if (!this.ownsLock()) return;
    const at = new Date();
    try {
      utimesSync(this.lockFile, at, at);
    } catch {
      // The lock vanished between the two calls; the next ownership check notices.
    }
  }

  /**
   * Take the queue file for this process, or keep it. Returns false while
   * another live process holds it. The lock file is created exclusively, so
   * only one process can take a free lock. The entries are read from disk
   * each time the lock is taken, because the previous owner may have changed
   * them.
   */
  private tryLock(): boolean {
    const owner = this.lockOwner();
    if (this.locked && owner === this.lockId) {
      this.beat();
      return true;
    }
    this.locked = false;
    if (owner !== null && owner !== this.lockId) {
      let age = Infinity;
      try {
        age = Date.now() - statSync(this.lockFile).mtimeMs;
      } catch {
        // Gone between the two reads: free.
      }
      if (age < LOCK_STALE_MS) return false;
      // Take the dead owner's lock away. The rename succeeds for one process only.
      const aside = `${this.lockFile}.${this.lockId}.stale`;
      try {
        renameSync(this.lockFile, aside);
      } catch {
        return false;
      }
      let moved: string | null = null;
      try {
        moved = readFileSync(aside, "utf8").trim();
      } catch {
        // Unreadable: treat as not ours to remove.
      }
      if (moved !== owner) {
        // Another process took the lock in between and this was its fresh one: give it back,
        // unless a third one has created a lock meanwhile (a link never replaces a file).
        try {
          linkSync(aside, this.lockFile);
        } catch {
          // Its owner will notice the missing lock and stop; the next try sorts it out.
        }
        rmSync(aside, { force: true });
        return false;
      }
      rmSync(aside, { force: true });
    }
    if (owner !== this.lockId) {
      let fd: number;
      try {
        fd = openSync(this.lockFile, "wx", 0o600);
      } catch (error) {
        // Another process was faster. Anything else (directory not writable, disk full) is not "taken".
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw new Error(`The mail queue cannot create its lock file ${this.lockFile}: ${message(error)}`);
      }
      writeAndSync(fd, this.lockId);
    }
    try {
      this.load();
    } catch (error) {
      // An unreadable queue file must not leave the lock behind.
      rmSync(this.lockFile, { force: true });
      throw error;
    }
    this.locked = true;
    return true;
  }

  private requireLock(): void {
    if (!this.tryLock()) {
      throw new Error("The mail queue is held by another server process (or one that just stopped); try again in two minutes");
    }
  }

  // ---- Storage -------------------------------------------------------------

  /** Read the entries from disk. Only called while the lock file names this process. */
  private load(): void {
    this.generation += 1;
    if (!existsSync(this.file)) {
      // Worth a line in the log: on a server that had a queue, this means the volume is missing.
      this.log(`mail queue: no queue file at ${this.file}, starting with an empty queue`);
      this.entries = [];
      this.writeFile([]);
      return;
    }
    const parsed: unknown = JSON.parse(readFileSync(this.file, "utf8"));
    const list = typeof parsed === "object" && parsed !== null ? (parsed as { entries?: unknown }).entries : undefined;
    if (!Array.isArray(list)) throw new Error(`Mail queue file ${this.file} is not a queue file`);
    this.entries = list as QueueEntry[];
  }

  /** The rename keeps the old file intact if the write fails. */
  private writeFile(entries: QueueEntry[]): void {
    const tmp = `${this.file}.${this.lockId}.tmp`;
    writeAndSync(openSync(tmp, "w", 0o600), JSON.stringify({ version: 1, entries }, null, 1));
    renameSync(tmp, this.file);
    // The rename itself is on disk only once the directory is.
    try {
      const fd = openSync(dirname(this.file), "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
      // Not every file system lets a directory be synced.
    }
  }

  /** Write a queue state to disk. A process that no longer owns the file writes nothing. */
  private write(entries: QueueEntry[]): void {
    if (!this.ownsLock()) {
      this.locked = false;
      throw new Error("This process no longer owns the mail queue file; nothing was written");
    }
    this.writeFile(entries);
  }

  /** Old closed entries beyond the limit are dropped. */
  private pruned(entries: QueueEntry[]): QueueEntry[] {
    const closed = entries.filter((e) => !OPEN.includes(e.status));
    if (closed.length <= MAX_CLOSED_ENTRIES) return entries;
    const drop = new Set(
      closed
        .sort((a, b) => a.updated_at.localeCompare(b.updated_at))
        .slice(0, closed.length - MAX_CLOSED_ENTRIES)
        .map((e) => e.id),
    );
    return entries.filter((e) => !drop.has(e.id));
  }

  private iso(ms: number = this.now()): string {
    return new Date(ms).toISOString();
  }

  /**
   * Change an entry. The new state is written first and applied in memory
   * only when that worked, so a failed write never leaves the process acting
   * on a state the file does not have.
   */
  private touch(entry: QueueEntry, changes: Partial<QueueEntry>): void {
    // After a reload from disk the old objects are no longer the queue.
    if (!this.entries.includes(entry)) throw new Error(`Queue entry ${entry.id} is out of date; nothing was written`);
    const next = { ...entry, ...changes, updated_at: this.iso() };
    const entries = this.pruned(this.entries.map((e) => (e === entry ? next : e)));
    this.write(entries);
    Object.assign(entry, next);
    this.revision.set(entry, (this.revision.get(entry) ?? 0) + 1);
    this.entries = entries.map((e) => (e === next ? entry : e));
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
      ...(entry.uncertain ? { uncertain: true } : {}),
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
    this.requireLock();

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
    // The draft was read over the network; make sure this process still owns the queue it writes to.
    this.requireLock();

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
    const same = this.entries.filter((e) => e.mailbox_uuid === mailbox.uuid && e.draft_uuid === draftUuid);
    // A sent draft leaves the Drafts folder; one that is still readable was not confirmed. Never send it again from here.
    const sent = same.find((e) => e.status === "sent");
    if (sent) throw new Error(`This draft was already sent through the queue (entry ${sent.id}, ${sent.sent_at}); check the Sent folder`);
    const unsure = same.find((e) => e.uncertain);
    if (unsure) {
      throw new Error(
        `A send of this draft got no clear answer (entry ${unsure.id}). Check the Sent folder; if the mail did not go out, make a new draft and queue that one`,
      );
    }
    const existing = same.find((e) => OPEN.includes(e.status));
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
    const entries = this.pruned([...this.entries, entry]);
    this.write(entries);
    this.entries = entries;
    return { ...this.view(entry), replaced: false };
  }

  /** Open entries by planned time, then the most recently closed ones. */
  list(options: { status?: QueueStatus; limit?: number } = {}) {
    this.requireLock();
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
    this.requireLock();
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
    this.stopping = false;
    const run = () => {
      this.tick().catch((error) => this.log(`mail queue: tick failed: ${message(error)}`));
    };
    this.timer = setInterval(run, intervalSeconds * 1000);
    this.timer.unref();
    this.heartbeat = setInterval(() => this.beat(), 15_000);
    this.heartbeat.unref();
    run();
  }

  /** Stop sending, let a send in progress finish (a few seconds at most) and give the queue file up. */
  async stop(): Promise<void> {
    // A running tick finishes the send it is in and starts no further one.
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.ticking) {
      await Promise.race([this.ticking.catch(() => {}), sleep(8000, undefined, { ref: false })]);
    }
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    if (this.ownsLock()) {
      try {
        rmSync(this.lockFile, { force: true });
      } catch {
        // Left behind, it goes stale and the next process takes it over.
      }
    }
    this.locked = false;
  }

  /** Send every entry that is due. Runs one at a time; a second call while one runs does nothing. */
  tick(): Promise<void> {
    if (this.ticking) return Promise.resolve();
    this.ticking = this.runTick().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  private async runTick(): Promise<void> {
    // Without the lock this process sends nothing.
    if (this.stopping || !this.tryLock()) return;
    // An entry is "sending" here when its send got no clear answer or was cut off by a stop.
    for (const entry of this.entries.filter((e) => e.status === "sending")) {
      if (this.stopping || !this.entries.includes(entry)) return;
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
    const generation = this.generation;
    for (const entry of due) {
      // Lost and retaken in between means the entries were read again: start over on the next tick.
      if (this.stopping || !this.tryLock() || this.generation !== generation) return;
      await this.process(entry);
    }
  }

  /**
   * A send of this entry got no clear answer, or the server stopped while it
   * was being sent. It is never sent again. A gone draft went out. A draft
   * that is still there most likely did not, so the entry is held, and the
   * draft cannot be queued again.
   */
  private async reconcile(entry: QueueEntry): Promise<void> {
    // The API returns a sent draft for a few more seconds: look only after that.
    if (this.now() - Date.parse(entry.updated_at) < this.settleMs) return;
    const revision = this.revision.get(entry) ?? 0;
    const generation = this.generation;
    let gone = false;
    try {
      await this.mail.fetchDraft(entry.mailbox_uuid, entry.draft_uuid);
    } catch (error) {
      if (this.generation !== generation || (this.revision.get(entry) ?? 0) !== revision) return;
      if (!isGone(error)) {
        const failures = entry.failures + 1;
        this.touch(entry, { failures, last_error: message(error) });
        if (failures >= MAX_RECONCILE_TRIES) {
          this.touch(entry, { uncertain: true });
          this.hold(entry, "sending got no clear answer or was cut off, and the draft could not be checked afterwards. Check the Sent folder; to send it after all, make a new draft and queue that");
        }
        return;
      }
      gone = true;
    }
    if (this.generation !== generation || (this.revision.get(entry) ?? 0) !== revision) return;
    if (gone) {
      this.touch(entry, {
        status: "sent",
        sent_at: this.iso(),
        next_attempt_at: null,
        note: "sending got no clear answer or was cut off, and the draft is gone, so it went out; check the Sent folder",
      });
      this.log(`mail queue: ${entry.id} treated as sent, draft gone after an unclear send`);
      return;
    }
    this.touch(entry, { uncertain: true });
    this.hold(entry, "sending got no clear answer or was cut off; the draft is still there, so it most likely did not go out. Check the Sent folder; to send it after all, make a new draft and queue that");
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

    const revision = this.revision.get(entry) ?? 0;
    const generation = this.generation;
    // True when nothing touched the entry while this method waited for the API.
    const untouched = () => this.generation === generation && (this.revision.get(entry) ?? 0) === revision && !this.stopping;
    let fetched: FetchedDraft;
    try {
      fetched = await this.mail.fetchDraft(entry.mailbox_uuid, entry.draft_uuid);
    } catch (error) {
      if (!untouched()) return;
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
    if (!untouched()) return;
    if (draftFingerprint(fetched.snapshot) !== entry.fingerprint) {
      this.hold(entry, "the draft changed after it was queued; queue it again to send the new version");
      return;
    }

    // Stored as "sending" first (this fails for a process that lost the queue file), then sent.
    this.touch(entry, { status: "sending" });
    if (!this.ownsLock()) return;
    try {
      await this.mail.sendFetchedDraft(entry.mailbox_uuid, entry.draft_uuid, fetched);
    } catch (error) {
      // The API said no: nothing was sent. Only this case is tried again.
      if (wasRefused(error)) {
        if (error instanceof MailApiError && error.draftNotFound) {
          this.touch(entry, { status: "cancelled", note: "the draft no longer exists (deleted, or sent from kMail)", next_attempt_at: null });
          this.log(`mail queue: ${entry.id} cancelled, draft gone`);
        } else {
          this.retryLater(entry, error);
        }
        return;
      }
      // No clear answer (timeout, broken connection, server error): it may have gone out, so it is
      // never tried again. The entry stays "sending"; a later tick looks at the draft (see reconcile).
      this.touch(entry, { last_error: message(error), note: "the send request got no clear answer; the draft is checked shortly" });
      this.log(`mail queue: ${entry.id} got no clear answer to the send: ${message(error)}`);
      return;
    }
    this.touch(entry, { status: "sent", sent_at: this.iso(), next_attempt_at: null, note: null });
    this.log(`mail queue: ${entry.id} sent`);
  }
}
