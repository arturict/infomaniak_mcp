import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MailApiError, type DraftSnapshot, type FetchedDraft } from "./mail-client.js";
import { MailQueue, draftFingerprint, type QueueMail } from "./mail-queue.js";

const MB = "mb-1";
const T0 = Date.parse("2027-01-11T07:00:00Z");
const MIN = 60_000;

function snapshot(over: Partial<DraftSnapshot> = {}): DraftSnapshot {
  return { to: ["kundin@example.ch"], cc: [], bcc: [], subject: "Hallo", text: "Guten Tag", attachments: [], inReplyTo: null, ...over };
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
    if (!draft) throw new MailApiError("Mail API request failed: 404 Not Found", 404);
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

function queue(options: { maxLateMinutes?: number; retryDelaysMinutes?: number[] } = {}) {
  return new MailQueue({ file, mail, now: () => clock, log: () => {}, ...options });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mail-queue-"));
  file = join(dir, "queue.json");
  mail = new FakeMail();
  mail.drafts.set("d-1", snapshot());
  clock = T0;
});

afterEach(() => {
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
    await queue().add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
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

  it("retries a failed send when the draft is still there", async () => {
    const q = queue();
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    mail.sendError = { error: new MailApiError("Mail API request failed: 500", 500), afterSending: false };
    clock = Date.parse("2027-01-11T08:00:00Z");
    await q.tick();
    expect(q.list().entries[0]).toMatchObject({ status: "queued", failures: 1 });
    clock += MIN;
    await q.tick();
    expect(mail.sent).toHaveLength(1);
  });

  it("does not send twice when the request failed but the mail went out", async () => {
    const q = queue();
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    mail.sendError = { error: new Error("The operation was aborted due to timeout"), afterSending: true };
    clock = Date.parse("2027-01-11T08:00:00Z");
    await q.tick();
    clock += 10 * MIN;
    await q.tick();
    expect(mail.sent).toHaveLength(1);
    const entry = q.list({ status: "sent" }).entries[0];
    expect(entry.note).toMatch(/draft is gone; check the Sent folder/);
    expect(entry.last_error).toMatch(/timeout/);
  });

  it("holds when a failed send cannot be checked", async () => {
    const q = queue();
    await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    clock = Date.parse("2027-01-11T08:00:00Z");
    let fetches = 0;
    mail.onFetch = () => {
      fetches += 1;
      if (fetches === 2) mail.fetchError = new Error("fetch failed");
    };
    mail.sendError = { error: new Error("socket hang up"), afterSending: false };
    await q.tick();
    mail.fetchError = null;
    clock += 60 * MIN;
    await q.tick();
    expect(mail.sent).toHaveLength(0);
    expect(q.list().entries[0]).toMatchObject({ status: "held" });
    expect(q.list().entries[0].note).toMatch(/could not be checked/);
  });

  it("after a stop during sending, looks at the draft: gone means sent, present means queued", async () => {
    const q = queue();
    const a = await q.add(undefined, "d-1", "2027-01-11T09:00:00+01:00");
    mail.drafts.set("d-2", snapshot({ subject: "Zweite" }));
    const b = await q.add(undefined, "d-2", "2027-01-11T09:00:00+01:00");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    for (const e of stored.entries) e.status = "sending";
    writeFileSync(file, JSON.stringify(stored));
    mail.drafts.delete("d-1");
    clock = Date.parse("2027-01-11T08:00:20Z");
    const restarted = queue();
    await restarted.tick();
    const closed = restarted.list({ status: "sent" }).entries;
    expect(closed.find((e) => e.id === a.id)?.note).toMatch(/server stopped while sending/);
    expect(closed.find((e) => e.id === b.id)?.note).toBeNull();
    expect(mail.sent.map((s) => s.uuid)).toEqual(["d-2"]);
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
  });
});
