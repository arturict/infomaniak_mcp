import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DraftGoneError, MailApiError, type DraftSnapshot, type FetchedDraft } from "./mail-client.js";
import { MailQueue, draftFingerprint, type QueueMail } from "./mail-queue.js";

const MB = "mb-1";
const T0 = Date.parse("2027-01-11T07:00:00Z");
const MIN = 60_000;

function snapshot(over: Partial<DraftSnapshot> = {}): DraftSnapshot {
  return {
    to: ["kundin@example.ch"],
    cc: [],
    bcc: [],
    subject: "Hallo",
    text: "Guten Tag",
    attachments: [],
    inReplyTo: null,
    from: "artur@example.ch#3",
    replyTo: "artur@example.ch",
    links: [],
    ...over,
  };
}

/** A mailbox with drafts; sending removes the draft, as the real API does. */
class FakeMail implements QueueMail {
  drafts = new Map<string, DraftSnapshot>();
  sent: { uuid: string; snapshot: DraftSnapshot }[] = [];
  fetchError: Error | null = null;
  /** Thrown by the next send; `afterSending` decides whether the mail went out anyway. */
  sendError: { error: Error; afterSending: boolean } | null = null;
  onFetch: (() => void) | null = null;

  async resolveMailbox() {
    return { uuid: MB, email: "artur@example.ch" };
  }

  async fetchDraft(_mailbox: string, uuid: string): Promise<FetchedDraft> {
    this.onFetch?.();
    if (this.fetchError) throw this.fetchError;
    const draft = this.drafts.get(uuid);
    if (!draft) throw new DraftGoneError(uuid);
    return { snapshot: { ...draft }, payload: { ...draft } };
  }

  async sendFetchedDraft(_mailbox: string, uuid: string, fetched: FetchedDraft) {
    const failure = this.sendError;
    this.sendError = null;
    if (failure && !failure.afterSending) throw failure.error;
    this.sent.push({ uuid, snapshot: fetched.snapshot });
    this.drafts.delete(uuid);
    if (failure) throw failure.error;
    return {};
  }
}

let dir: string;
let file: string;
let mail: FakeMail;
let clock: number;

const open: MailQueue[] = [];

function queue(options: { maxLateMinutes?: number; retryDelaysMinutes?: number[] } = {}) {
  const q = new MailQueue({ file, mail, now: () => clock, log: () => {}, ...options });
  open.push(q);
  return q;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mail-queue-"));
  file = join(dir, "queue.json");
  mail = new FakeMail();
  mail.drafts.set("d-1", snapshot());
  clock = T0;
});

afterEach(async () => {
  chmodSync(dir, 0o700);
  await Promise.all(open.splice(0).map((q) => q.stop()));
  rmSync(dir, { recursive: true, force: true });
});

describe("queueing", () => {
  it("stores the draft's recipients and subject and shows the local send time", async () => {
    const entry = await queue().add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    expect(entry).toMatchObject({
      status: "queued",
      to: "kundin@example.ch",
      subject: "Hallo",
      send_at: "2027-01-11T08:00:00.000Z",
      send_at_local: "11.01.27, 09:00 (Europe/Zurich)",
      replaced: false,
    });
  });

  it("refuses a missing draft, a draft without recipient, a past time and a far future time", async () => {
    const q = queue();
    await expect(q.add(undefined, "nope", "2027-01-11T09:00:00+01:00")).rejects.toThrow(/does not exist/);
    mail.drafts.set("d-2", snapshot({ to: [] }));
    await expect(q.add(undefined, "d-2", "2027-01-11T09:00:00+01:00")).rejects.toThrow(/no recipient/);
    await expect(q.add(undefined, "d-1", "2027-01-11T07:50:00+01:00")).rejects.toThrow(/in the past/);
    await expect(q.add(undefined, "d-1", "2028-01-11T09:00:00+01:00")).rejects.toThrow(/180 days/);
    expect(q.list().entries).toHaveLength(0);
  });

  it("treats a time a moment ago as now", async () => {
    const q = queue();
    const entry = await q.add(undefined, "d-1", new Date(T0 - 2 * MIN).toISOString());
    expect(entry.send_at).toBe(new Date(T0).toISOString());
    await q.tick();
    expect(mail.sent).toHaveLength(1);
  });

  it("replaces the waiting entry when the same draft is queued again", async () => {
    const q = queue();
    const first = await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    mail.drafts.set("d-1", snapshot({ text: "Neuer Text" }));
    const second = await q.add(undefined, "d-1", "2027-01-12T09:00:00+01:00");
    expect(second).toMatchObject({ id: first.id, replaced: true, send_at: "2027-01-12T08:00:00.000Z" });
    expect(q.list().entries).toHaveLength(1);
    clock = Date.parse("2027-01-12T08:00:30Z");
    await q.tick();
    expect(mail.sent[0].snapshot.text).toBe("Neuer Text");
  });

  it("survives a restart", async () => {
    const first = queue();
    await first.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    await first.stop();
    const again = queue();
    expect(again.list().entries.map((e) => e.subject)).toEqual(["Hallo"]);
    clock = Date.parse("2027-01-11T08:00:10Z");
    await again.tick();
    expect(mail.sent).toHaveLength(1);
  });

  it("refuses to start on a file that is not a queue", () => {
    writeFileSync(file, "{}");
    expect(() => queue()).toThrow(/not a queue file/);
    writeFileSync(file, "garbage");
    expect(() => queue()).toThrow();
  });
});

describe("sending", () => {
  it("sends nothing before the time and exactly once at the time", async () => {
    const q = queue();
    const entry = await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    clock = Date.parse("2027-01-11T07:59:59Z");
    await q.tick();
    expect(mail.sent).toHaveLength(0);
    clock = Date.parse("2027-01-11T08:00:05Z");
    await q.tick();
    await q.tick();
    expect(mail.sent.map((s) => s.uuid)).toEqual(["d-1"]);
    expect(q.list({ status: "sent" }).entries[0]).toMatchObject({ id: entry.id, sent_at: "2027-01-11T08:00:05.000Z", note: null });
    expect(JSON.parse(readFileSync(file, "utf8")).entries[0].status).toBe("sent");
  });

  it("cancels the entry when the draft was deleted", async () => {
    const q = queue();
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    mail.drafts.delete("d-1");
    clock += 61 * MIN;
    await q.tick();
    expect(mail.sent).toHaveLength(0);
    expect(q.list({ status: "cancelled" }).entries[0].note).toMatch(/no longer exists/);
  });

  it.each([
    ["text", { text: "Anderer Text" }],
    ["recipient", { to: ["andere@example.ch"] }],
    ["copy", { bcc: ["heimlich@example.ch"] }],
    ["subject", { subject: "Anders" }],
    ["attachment", { attachments: ["rechnung.pdf|1200"] }],
  ])("holds the entry when the draft's %s changed", async (_what, change) => {
    const q = queue();
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    mail.drafts.set("d-1", snapshot(change));
    clock += 61 * MIN;
    await q.tick();
    expect(mail.sent).toHaveLength(0);
    expect(q.list().entries[0]).toMatchObject({ status: "held" });
    expect(q.list().entries[0].note).toMatch(/changed after it was queued/);
    await q.tick();
    expect(mail.sent).toHaveLength(0);
  });

  it("holds an entry found long after its time instead of sending it late", async () => {
    const q = queue({ maxLateMinutes: 120 });
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    clock = Date.parse("2027-01-11T10:00:30Z") + 1;
    await q.tick();
    expect(mail.sent).toHaveLength(0);
    expect(q.list().entries[0].note).toMatch(/passed more than 120 minutes ago/);
  });

  it("sends a little late after an outage", async () => {
    const q = queue({ maxLateMinutes: 120 });
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    clock = Date.parse("2027-01-11T09:30:00Z");
    await q.tick();
    expect(mail.sent).toHaveLength(1);
  });

  it("retries after the waits when the API is down, then holds", async () => {
    const q = queue({ retryDelaysMinutes: [1, 5] });
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    mail.fetchError = new MailApiError("Mail API request failed: 503", 503);
    clock = Date.parse("2027-01-11T08:00:00Z");
    await q.tick();
    expect(q.list().entries[0]).toMatchObject({ status: "queued", failures: 1, next_attempt_at: "2027-01-11T08:01:00.000Z" });
    clock += 30_000;
    await q.tick();
    expect(q.list().entries[0].failures).toBe(1);
    clock += 30_000;
    await q.tick();
    expect(q.list().entries[0]).toMatchObject({ failures: 2, next_attempt_at: "2027-01-11T08:06:00.000Z" });
    clock += 5 * MIN;
    await q.tick();
    expect(q.list().entries[0]).toMatchObject({ status: "held", failures: 3 });
    expect(q.list().entries[0].note).toMatch(/gave up after 3 failed tries/);
    expect(mail.sent).toHaveLength(0);
  });

  it("sends on a later try once the API is back", async () => {
    const q = queue();
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    mail.fetchError = new Error("fetch failed");
    clock = Date.parse("2027-01-11T08:00:00Z");
    await q.tick();
    mail.fetchError = null;
    clock += MIN;
    await q.tick();
    expect(mail.sent).toHaveLength(1);
    expect(q.list({ status: "sent" }).entries[0].failures).toBe(1);
  });

  it("tries again only when the API refused the send", async () => {
    const q = queue();
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    mail.sendError = { error: new MailApiError("Mail API request failed: 429 Too Many Requests", 429), afterSending: false };
    clock = Date.parse("2027-01-11T08:00:00Z");
    await q.tick();
    expect(q.list().entries[0]).toMatchObject({ status: "queued", failures: 1 });
    clock += MIN;
    await q.tick();
    expect(mail.sent).toHaveLength(1);
  });

  it.each([
    ["a timeout", new Error("The operation was aborted due to timeout")],
    ["a server error", new MailApiError("Mail API request failed: 502 Bad Gateway", 502)],
    ["a request timeout status", new MailApiError("Mail API request failed: 408", 408)],
    ["a broken answer", new SyntaxError("Unexpected end of JSON input")],
  ])("never tries again after %s, even though the draft is still there", async (_what, error) => {
    const q = queue();
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    mail.sendError = { error, afterSending: false };
    clock = Date.parse("2027-01-11T08:00:00Z");
    await q.tick();
    clock += 60 * MIN;
    await q.tick();
    expect(mail.sent).toHaveLength(0);
    const entry = q.list().entries[0];
    expect(entry.status).toBe("held");
    expect(entry.note).toMatch(/no clear answer or was cut off; the draft is still there/);
    expect(entry.last_error).toBeTruthy();
    // Not even a new request sends this draft from the queue.
    await expect(q.add(undefined, "d-1", new Date(clock).toISOString())).rejects.toThrow(/make a new draft/);
    q.cancel(entry.id);
    await expect(q.add(undefined, "d-1", new Date(clock).toISOString())).rejects.toThrow(/make a new draft/);
    clock += 60 * MIN;
    await q.tick();
    expect(mail.sent).toHaveLength(0);
  });

  it("looks at the draft only some seconds after a send without a clear answer", async () => {
    const q = queue();
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    // The mail went out, but the API still returns the draft for a moment.
    mail.sendError = { error: new Error("The operation was aborted due to timeout"), afterSending: true };
    clock = Date.parse("2027-01-11T08:00:00Z");
    await q.tick();
    mail.drafts.set("d-1", snapshot());
    let reads = 0;
    mail.onFetch = () => {
      reads += 1;
    };
    clock += 5_000;
    await q.tick();
    expect(reads).toBe(0);
    expect(q.list().entries[0]).toMatchObject({ status: "sending" });
    expect(() => q.cancel(q.list().entries[0].id)).toThrow(/being sent right now/);
    mail.drafts.delete("d-1");
    clock += 15_000;
    await q.tick();
    expect(reads).toBe(1);
    expect(q.list({ status: "sent" }).entries).toHaveLength(1);
    expect(mail.sent).toHaveLength(1);
  });

  it("marks the entry sent when the request got no clear answer but the mail went out", async () => {
    const q = queue();
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    mail.sendError = { error: new Error("The operation was aborted due to timeout"), afterSending: true };
    clock = Date.parse("2027-01-11T08:00:00Z");
    await q.tick();
    clock += 10 * MIN;
    await q.tick();
    expect(mail.sent).toHaveLength(1);
    const entry = q.list({ status: "sent" }).entries[0];
    expect(entry.note).toMatch(/draft is gone, so it went out/);
    expect(entry.last_error).toMatch(/timeout/);
  });

  it("cancels when the send is refused because the draft vanished in between", async () => {
    const q = queue();
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    mail.sendError = { error: new MailApiError("Mail API request failed: 404 Not Found", 404, "draft__not_found"), afterSending: false };
    clock = Date.parse("2027-01-11T08:00:00Z");
    await q.tick();
    expect(q.list({ status: "cancelled" }).entries[0].note).toMatch(/no longer exists/);
    expect(mail.sent).toHaveLength(0);
  });

  it("tries again when the send answers 404 for another reason than a missing draft", async () => {
    const q = queue();
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    mail.sendError = { error: new MailApiError("Mail API request failed: 404 Not Found", 404), afterSending: false };
    clock = Date.parse("2027-01-11T08:00:00Z");
    await q.tick();
    expect(q.list().entries[0]).toMatchObject({ status: "queued", failures: 1 });
    clock += MIN;
    await q.tick();
    expect(mail.sent).toHaveLength(1);
  });

  it("does not take a 404 of another lookup for a deleted draft", async () => {
    const q = queue();
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    mail.fetchError = new MailApiError("Mail API request failed: 404 Not Found (signatures)", 404);
    clock = Date.parse("2027-01-11T08:00:00Z");
    await q.tick();
    expect(q.list().entries[0]).toMatchObject({ status: "queued", failures: 1 });
    mail.fetchError = null;
    clock += MIN;
    await q.tick();
    expect(mail.sent).toHaveLength(1);
  });

  it("refuses to queue a draft that was already sent through the queue", async () => {
    const q = queue();
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    clock = Date.parse("2027-01-11T08:00:00Z");
    await q.tick();
    mail.drafts.set("d-1", snapshot());
    await expect(q.add(undefined, "d-1", new Date(clock).toISOString())).rejects.toThrow(/already sent through the queue/);
    await q.tick();
    expect(mail.sent).toHaveLength(1);
  });

  it("keeps checking after a send without a clear answer until the draft can be read", async () => {
    const q = queue();
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    clock = Date.parse("2027-01-11T08:00:00Z");
    mail.sendError = { error: new Error("socket hang up"), afterSending: false };
    await q.tick();
    mail.fetchError = new Error("fetch failed");
    clock += MIN;
    await q.tick();
    expect(q.list().entries[0]).toMatchObject({ status: "sending", failures: 1 });
    mail.fetchError = null;
    clock += MIN;
    await q.tick();
    expect(mail.sent).toHaveLength(0);
    expect(q.list().entries[0]).toMatchObject({ status: "held", uncertain: true });
  });

  /** A queue file as a process leaves it when it dies while sending. */
  async function cutOffWhileSending() {
    const q = queue();
    const a = await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    mail.drafts.set("d-2", snapshot({ subject: "Zweite" }));
    const b = await q.add(undefined, "d-2", "2027-01-11T09:00:00+01:00");
    await q.stop();
    const stored = JSON.parse(readFileSync(file, "utf8"));
    for (const e of stored.entries) e.status = "sending";
    writeFileSync(file, JSON.stringify(stored));
    clock = Date.parse("2027-01-11T08:00:20Z");
    return { a, b };
  }

  it("after a stop during sending, a gone draft counts as sent and a present one is held, never sent again", async () => {
    const { a, b } = await cutOffWhileSending();
    mail.drafts.delete("d-1");
    const restarted = queue();
    await restarted.tick();
    await restarted.tick();
    expect(restarted.list({ status: "sent" }).entries.find((e) => e.id === a.id)?.note).toMatch(/cut off, and the draft is gone, so it went out/);
    const held = restarted.list({ status: "held" }).entries.find((e) => e.id === b.id);
    expect(held?.note).toMatch(/most likely did not go out/);
    expect(mail.sent).toHaveLength(0);
    // The draft that was being sent is not sent from the queue again.
    await expect(restarted.add(undefined, "d-2", new Date(clock).toISOString())).rejects.toThrow(/make a new draft/);
    await expect(restarted.add(undefined, "d-1", new Date(clock).toISOString())).rejects.toThrow(/does not exist/);
  });

  it("gives up checking a cut-off entry after a while instead of staying stuck", async () => {
    await cutOffWhileSending();
    mail.fetchError = new MailApiError("Mail API request failed: 503", 503);
    const restarted = queue();
    for (let i = 0; i < 9; i++) {
      await restarted.tick();
      clock += 20_000;
    }
    expect(restarted.list({ status: "sending" }).entries).toHaveLength(2);
    await restarted.tick();
    const held = restarted.list({ status: "held" }).entries;
    expect(held).toHaveLength(2);
    expect(held[0].note).toMatch(/could not be checked/);
    expect(mail.sent).toHaveLength(0);
  });

  it("sends due entries in order of their time and keeps later ones", async () => {
    const q = queue();
    mail.drafts.set("d-2", snapshot({ subject: "Früher" }));
    mail.drafts.set("d-3", snapshot({ subject: "Später" }));
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    await q.add(undefined, "d-2", "2027-01-11T08:30:00+01:00");
    await q.add(undefined, "d-3", "2027-01-11T12:00:00+01:00");
    clock = Date.parse("2027-01-11T08:00:10Z");
    await q.tick();
    expect(mail.sent.map((s) => s.uuid)).toEqual(["d-2", "d-1"]);
    expect(q.list().entries.map((e) => e.subject)).toEqual(["Später"]);
  });

  it("does nothing when a tick is already running", async () => {
    const q = queue();
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    clock = Date.parse("2027-01-11T08:00:10Z");
    await Promise.all([q.tick(), q.tick(), q.tick()]);
    expect(mail.sent).toHaveLength(1);
  });
});

describe("one owner of the queue file", () => {
  it("lets a second process neither send nor change the queue while the first lives", async () => {
    const first = queue();
    await first.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    const second = queue();
    clock = Date.parse("2027-01-11T08:00:10Z");
    await second.tick();
    expect(mail.sent).toHaveLength(0);
    expect(() => second.list()).toThrow(/held by another server process/);
    await expect(second.add(undefined, "d-1", "2027-01-11T10:00:00+01:00")).rejects.toThrow(/held by another/);
    await first.tick();
    await second.tick();
    expect(mail.sent).toHaveLength(1);
  });

  it("takes over after a clean stop and reads what the first process left", async () => {
    const first = queue();
    const second = queue();
    const entry = await first.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    await first.stop();
    expect(second.list().entries.map((e) => e.id)).toEqual([entry.id]);
    clock = Date.parse("2027-01-11T08:00:10Z");
    await second.tick();
    expect(mail.sent).toHaveLength(1);
    // The first process has lost the file and stays out.
    await first.tick();
    expect(() => first.list()).toThrow(/held by another/);
    expect(mail.sent).toHaveLength(1);
  });

  it("takes over from a process that died once its heartbeat is old", async () => {
    const dead = queue();
    await dead.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    const second = queue();
    expect(() => second.list()).toThrow(/held by another/);
    const old = new Date(Date.now() - 5 * MIN);
    utimesSync(`${file}.lock`, old, old);
    expect(second.list().entries).toHaveLength(1);
  });
});

describe("a process that lost the queue file", () => {
  it("sends nothing and writes nothing once another process has taken the file over", async () => {
    const slow = queue();
    await slow.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    clock = Date.parse("2027-01-11T08:00:10Z");
    // While the slow process reads the draft, another one takes the file over.
    mail.onFetch = () => writeFileSync(`${file}.lock`, "another-process");
    const before = readFileSync(file, "utf8");
    await expect(slow.tick()).rejects.toThrow(/no longer owns/);
    expect(mail.sent).toHaveLength(0);
    expect(readFileSync(file, "utf8")).toBe(before);
    mail.onFetch = null;
    await slow.tick();
    expect(mail.sent).toHaveLength(0);
    expect(() => slow.list()).toThrow(/held by another/);
    expect(() => slow.cancel(JSON.parse(before).entries[0].id)).toThrow(/held by another/);
  });

  it("lets only one of two processes take a free file", () => {
    const a = queue();
    const b = queue();
    expect(a.list().entries).toHaveLength(0);
    expect(() => b.list()).toThrow(/held by another/);
    expect(readFileSync(`${file}.lock`, "utf8")).not.toBe("");
  });

  it("does not take over a lock that another process took a moment ago", () => {
    const dead = queue();
    dead.list();
    const old = new Date(Date.now() - 5 * MIN);
    utimesSync(`${file}.lock`, old, old);
    const second = queue();
    const third = queue();
    expect(second.list().entries).toHaveLength(0);
    // The third process sees a fresh lock of the second one and stays out.
    expect(() => third.list()).toThrow(/held by another/);
    expect(() => dead.list()).toThrow(/held by another/);
  });
});

describe("a queue directory that cannot be written", () => {
  it("is an error, not a queue held by another process", () => {
    chmodSync(dir, 0o500);
    expect(() => queue()).toThrow(/cannot create its lock file/);
  });
});

describe("stopping", () => {
  it("starts no further send once a stop was asked for", async () => {
    const q = queue();
    mail.drafts.set("d-2", snapshot({ subject: "Zweite" }));
    mail.drafts.set("d-3", snapshot({ subject: "Dritte" }));
    for (const d of ["d-1", "d-2", "d-3"]) await q.add(undefined, d, "2027-01-11T09:00:00+01:00");
    clock = Date.parse("2027-01-11T08:00:10Z");
    const realSend = mail.sendFetchedDraft.bind(mail);
    let stop: Promise<void> | null = null;
    mail.sendFetchedDraft = async (mailbox, uuid, fetched) => {
      // The stop arrives while the first mail is being sent.
      stop ??= q.stop();
      return realSend(mailbox, uuid, fetched);
    };
    await q.tick();
    await stop;
    expect(mail.sent).toHaveLength(1);
    const stored = JSON.parse(readFileSync(file, "utf8")).entries.map((e: { status: string }) => e.status);
    expect(stored.sort()).toEqual(["queued", "queued", "sent"]);
  });
});

describe("a failed write", () => {
  it("does not cancel in memory what the file still has queued", async () => {
    const q = queue();
    const entry = await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    chmodSync(dir, 0o500);
    expect(() => q.cancel(entry.id)).toThrow();
    chmodSync(dir, 0o700);
    // Memory and file agree: still queued, and it can be cancelled properly now.
    expect(q.list().entries[0].status).toBe("queued");
    expect(JSON.parse(readFileSync(file, "utf8")).entries[0].status).toBe("queued");
    expect(q.cancel(entry.id).status).toBe("cancelled");
  });

  it("does not accept an entry it could not store, and sends nothing it could not mark as sending", async () => {
    const q = queue();
    chmodSync(dir, 0o500);
    await expect(q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00")).rejects.toThrow();
    chmodSync(dir, 0o700);
    expect(q.list().entries).toHaveLength(0);

    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    clock = Date.parse("2027-01-11T08:00:10Z");
    chmodSync(dir, 0o500);
    await expect(q.tick()).rejects.toThrow();
    expect(mail.sent).toHaveLength(0);
    chmodSync(dir, 0o700);
    await q.tick();
    expect(mail.sent).toHaveLength(1);
  });
});

describe("cancelling", () => {
  it("takes a waiting entry out and leaves the draft alone", async () => {
    const q = queue();
    const entry = await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    expect(q.cancel(entry.id)).toMatchObject({ status: "cancelled" });
    clock += 61 * MIN;
    await q.tick();
    expect(mail.sent).toHaveLength(0);
    expect(mail.drafts.has("d-1")).toBe(true);
    expect(() => q.cancel(entry.id)).toThrow(/already cancelled/);
    expect(() => q.cancel("zzz")).toThrow(/No queue entry/);
  });

  it("does not send an entry cancelled in the same instant it was queued, while its draft is being read", async () => {
    const q = queue();
    // The clock stands still: queueing, the tick and the cancel all carry the same time.
    const entry = await q.add(undefined, "d-1", new Date(clock).toISOString());
    mail.onFetch = () => {
      mail.onFetch = null;
      q.cancel(entry.id);
    };
    await q.tick();
    expect(mail.sent).toHaveLength(0);
    expect(q.list({ status: "cancelled" }).entries).toHaveLength(1);
  });

  it("does not send an entry cancelled while its draft is being read", async () => {
    const q = queue();
    const entry = await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    clock = Date.parse("2027-01-11T08:00:10Z");
    mail.onFetch = () => {
      mail.onFetch = null;
      q.cancel(entry.id);
    };
    await q.tick();
    expect(mail.sent).toHaveLength(0);
    expect(q.list({ status: "cancelled" }).entries).toHaveLength(1);
  });

  it("lets a held entry be queued again", async () => {
    const q = queue();
    const entry = await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    mail.drafts.set("d-1", snapshot({ text: "Korrigiert" }));
    clock += 61 * MIN;
    await q.tick();
    const again = await q.add(undefined, "d-1", new Date(clock).toISOString());
    expect(again).toMatchObject({ id: entry.id, status: "queued", replaced: true, note: null });
    await q.tick();
    expect(mail.sent[0].snapshot.text).toBe("Korrigiert");
  });
});

describe("draftFingerprint", () => {
  it("is the same for the same draft and differs for each field", () => {
    const base = draftFingerprint(snapshot());
    expect(draftFingerprint(snapshot())).toBe(base);
    expect(draftFingerprint(snapshot({ cc: ["x@example.ch"] }))).not.toBe(base);
    expect(draftFingerprint(snapshot({ inReplyTo: "<a@b>" }))).not.toBe(base);
    expect(draftFingerprint(snapshot({ from: "hallo@example.ch#4" }))).not.toBe(base);
    expect(draftFingerprint(snapshot({ replyTo: "anders@example.ch" }))).not.toBe(base);
    expect(draftFingerprint(snapshot({ links: ["https://boese.example/"] }))).not.toBe(base);
  });
});
