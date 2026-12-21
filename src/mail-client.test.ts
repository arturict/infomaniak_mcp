import { describe, it, expect, vi, beforeEach } from "vitest";
import { DraftGoneError, MailApiError, MailClient, draftPayloadFromApi, createHtmlBody, bodyHasSignature, pickSignature } from "./mail-client.js";

const API = "https://mail.example.com/api";
const MANAGER = "https://manager.example.com/1";

type Route = (url: string, init: RequestInit) => unknown;

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

function respondWith(routes: Record<string, Route>) {
  mockFetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const key = Object.keys(routes).find((k) => {
      const [m, prefix] = k.split(" ");
      return m === method && url.startsWith(prefix);
    });
    if (!key) return new Response("not found", { status: 404 });
    return Response.json({ result: "success", data: routes[key](url, init) });
  });
}

const mailboxes = () => [
  { uuid: "uuid-1", email: "info@example.com", mailbox: "info", hosting_id: 7, aliases: ["hello@example.com"] },
  { uuid: "uuid-2", email: "team@example.com", mailbox: "team", hosting_id: 7, aliases: [] },
];

function client(defaultMailbox?: string) {
  return new MailClient("token", { mailApiBase: API, managerApiBase: MANAGER, defaultMailbox });
}

function calls(method: string) {
  return mockFetch.mock.calls.filter(([, init]) => (init?.method ?? "GET") === method);
}

beforeEach(() => {
  mockFetch.mockReset();
});

describe("mailbox selection", () => {
  it("uses the first mailbox without a selector or default", async () => {
    respondWith({ [`GET ${API}/mailbox`]: mailboxes });
    expect((await client().resolveMailbox()).uuid).toBe("uuid-1");
  });

  it("uses the configured default by email, case-insensitively", async () => {
    respondWith({ [`GET ${API}/mailbox`]: mailboxes });
    expect((await client("TEAM@example.com").resolveMailbox()).uuid).toBe("uuid-2");
  });

  it("lets a tool argument pick a mailbox by UUID and rejects unknown ones", async () => {
    respondWith({ [`GET ${API}/mailbox`]: mailboxes });
    const c = client("team@example.com");
    expect((await c.resolveMailbox("uuid-1")).email).toBe("info@example.com");
    await expect(c.resolveMailbox("nobody@example.com")).rejects.toThrow(/not found/);
  });
});

describe("reading", () => {
  it("returns an HTML body as truncated plain text with a reply id", async () => {
    respondWith({
      [`GET ${API}/mail/uuid-1/folder/F1/message/42`]: () => ({
        uid: "42@F1",
        msg_id: "<m42@example.com>",
        subject: "Offerte",
        from: [{ name: "Client", email: "client@example.com" }],
        body: { type: "text/html", value: "<p>Hello <b>there</b></p><p>Second paragraph</p>" },
        attachments: [{ resource: "/api/mail/uuid-1/folder/F1/message/42/attachment/2", name: "a.pdf", mime_type: "application/pdf", size: 10 }],
      }),
    });
    const email = await client().readEmail("uuid-1", "F1", "42", { format: "text", maxChars: 11 });
    expect(email).toMatchObject({
      uid: "42",
      reply_to_uid: "42@F1",
      from: "Client <client@example.com>",
      body: "Hello there",
      body_truncated: true,
      attachments: [{ id: "2", filename: "a.pdf" }],
    });
  });

  it("returns Bcc and the threading headers, and null where the API gave no Bcc", async () => {
    respondWith({
      [`GET ${API}/mail/uuid-1/folder/S1/message/7`]: () => ({
        uid: "7@S1",
        msg_id: "<m7@example.com>",
        subject: "Re: Offerte",
        to: [{ name: "", email: "client@example.com" }],
        cc: [],
        bcc: [{ name: "Archiv", email: "archiv@example.com" }],
        in_reply_to: "<m42@example.com>",
        references: "<m1@example.com> <m42@example.com>",
        body: { type: "text/plain", value: "Danke" },
      }),
      [`GET ${API}/mail/uuid-1/folder/S1/message/8`]: () => ({ uid: "8@S1", subject: "x", body: { type: "text/plain", value: "y" } }),
    });
    const c = client();
    expect(await c.readEmail("uuid-1", "S1", "7", { format: "text", maxChars: 100 })).toMatchObject({
      cc: "",
      bcc: "Archiv <archiv@example.com>",
      in_reply_to: "<m42@example.com>",
      references: "<m1@example.com> <m42@example.com>",
    });
    expect(await c.readEmail("uuid-1", "S1", "8", { format: "text", maxChars: 100 })).toMatchObject({ bcc: null, in_reply_to: null });
  });

  it("refuses to combine unseen and flagged filters", async () => {
    await expect(client().listEmails("uuid-1", "F1", { limit: 5, offset: 0, unseen: true, flagged: true }))
      .rejects.toThrow(/one filter/);
  });
});

describe("drafts", () => {
  it("creates a threaded reply draft and updates it from the saved payload", async () => {
    respondWith({
      [`GET ${API}/mailbox`]: mailboxes,
      [`GET ${MANAGER}/mail_hostings/7/mailboxes/info/signatures`]: () => ({
        signatures: [{ id: 3, sender: "info@example.com", full_name: "Example AG", is_default: true }],
      }),
      [`GET ${API}/mail/uuid-1/folder/F1/message/42`]: () => ({
        msg_id: "<m42@example.com>",
        headers: { references: "<m1@example.com>" },
      }),
      [`POST ${API}/mail/uuid-1/draft`]: () => ({ uuid: "d-1", uid: "900" }),
      [`PUT ${API}/mail/uuid-1/draft/d-1`]: () => ({ uid: "901" }),
    });
    const c = client();

    const draft = await c.createDraft(undefined, {
      to: "client@example.com",
      subject: "Re: Offerte",
      body: "Danke <3",
      inReplyToUid: "42@F1",
    });
    expect(draft).toMatchObject({ draft_uuid: "d-1", resolved_from: { name: "Example AG", identity_id: "3" } });

    const created = JSON.parse(String(calls("POST")[0][1].body));
    expect(created).toMatchObject({
      in_reply_to: "<m42@example.com>",
      references: "<m1@example.com> <m42@example.com>",
      to: [{ name: "", email: "client@example.com" }],
      action: "save",
    });
    expect(created.body).toContain("Danke &lt;3");

    await c.updateDraft("uuid-1", "d-1", { subject: "Re: Offerte (v2)" });
    const updated = JSON.parse(String(calls("PUT")[0][1].body));
    expect(updated).toMatchObject({
      subject: "Re: Offerte (v2)",
      in_reply_to: "<m42@example.com>",
      identity_id: "3",
      action: "save",
    });
  });

  it("reads a draft fresh for the queue and sends exactly that state, not the cached copy", async () => {
    const stored = {
      uuid: "d-1",
      subject: "In kMail geändert",
      body: { type: "text/html", value: "<div><p>Neuer Text</p><p>Zeile <a href=\"https://a.example/x\">https://a.example/x</a></p></div>" },
      to: [{ name: "Kundin", email: "Kundin@Example.com" }],
      cc: null,
      bcc: [{ name: "", email: "archiv@example.com" }],
      identity_id: 3,
      in_reply_to: null,
      attachments: [{ uuid: "att-1", name: "rechnung.pdf", size: 1200 }],
    };
    respondWith({
      [`GET ${API}/mailbox`]: mailboxes,
      [`GET ${MANAGER}/mail_hostings/7/mailboxes/info/signatures`]: () => ({
        signatures: [{ id: 3, sender: "info@example.com", full_name: "Example AG", is_default: true }],
      }),
      [`POST ${API}/mail/uuid-1/draft`]: () => ({ uuid: "d-1", uid: "900" }),
      [`GET ${API}/mail/uuid-1/draft/d-1`]: () => stored,
      [`PUT ${API}/mail/uuid-1/draft/d-1`]: () => ({ uid: "901" }),
    });
    const c = client();
    // The process cache now holds the first version of the draft.
    await c.createDraft(undefined, { to: "alt@example.com", subject: "Alt", body: "Alter Text", signature: false });

    const fetched = await c.fetchDraft("uuid-1", "d-1");
    expect(fetched.snapshot).toEqual({
      to: ["kundin@example.com"],
      cc: [],
      bcc: ["archiv@example.com"],
      subject: "In kMail geändert",
      text: "Neuer Text\n\nZeile https://a.example/x",
      attachments: ["rechnung.pdf|1200"],
      inReplyTo: null,
      from: "info@example.com#3",
      replyTo: "info@example.com",
      links: ["https://a.example/x"],
    });

    await c.sendFetchedDraft("uuid-1", "d-1", fetched);
    const sent = JSON.parse(String(calls("PUT")[0][1].body));
    expect(sent).toMatchObject({
      action: "send",
      delay: 0,
      uuid: "d-1",
      subject: "In kMail geändert",
      to: [{ name: "Kundin", email: "Kundin@Example.com" }],
      bcc: [{ name: "", email: "archiv@example.com" }],
      attachments: ["att-1"],
      identity_id: "3",
      from: { name: "Example AG", email: "info@example.com" },
    });
    expect(sent.body).toContain("Neuer Text");
    // The fetched state is not altered by sending.
    expect((fetched.payload as { action: string }).action).toBe("save");
  });

  it("reports a missing draft with its status and never sends a draft it cannot read", async () => {
    respondWith({
      [`GET ${API}/mailbox`]: mailboxes,
      [`GET ${API}/mail/uuid-1/draft/odd`]: () => ({ subject: "x", to: "not-a-list" }),
    });
    const c = client();
    // What the live API answers for a deleted or sent draft.
    const notFound = () => Response.json({ result: "error", error: { code: "draft__not_found", description: "Draft not found" } }, { status: 404 });
    mockFetch.mockResolvedValueOnce(notFound());
    await expect(c.fetchDraft("uuid-1", "gone")).rejects.toBeInstanceOf(DraftGoneError);
    // A 404 for another reason (gateway, mailbox route) does not say the draft is gone.
    mockFetch.mockResolvedValueOnce(new Response("not found", { status: 404 }));
    const other = await c.fetchDraft("uuid-1", "gone").catch((e: unknown) => e);
    expect(other).toBeInstanceOf(MailApiError);
    expect(other).not.toBeInstanceOf(DraftGoneError);
    mockFetch.mockResolvedValueOnce(Response.json({ result: "error", error: { code: "mailbox__not_found" } }, { status: 404 }));
    expect(await c.fetchDraft("uuid-1", "gone").catch((e: unknown) => e)).not.toBeInstanceOf(DraftGoneError);
    await expect(c.fetchDraft("uuid-1", "odd")).rejects.toThrow(/not sent/);
    expect(calls("PUT")).toHaveLength(0);
  });

  it("does not report a draft as gone when another lookup answers 404", async () => {
    respondWith({
      [`GET ${API}/mailbox`]: mailboxes,
      // The identity lookup (signatures) is missing, so it answers 404.
      [`GET ${API}/mail/uuid-1/draft/d-9`]: () => ({ subject: "x", body: "<p>y</p>", to: [{ email: "a@example.com" }], identity_id: 3 }),
    });
    const error = await client().fetchDraft("uuid-1", "d-9").catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(DraftGoneError);
    expect(error).toBeInstanceOf(Error);
  });

  it("refuses to queue a draft with a quoted or forwarded part it would drop", async () => {
    const base = { subject: "x", body: "<p>y</p>", to: [{ email: "a@example.com" }], from: [{ name: "A", email: "info@example.com" }] };
    respondWith({
      [`GET ${API}/mailbox`]: mailboxes,
      [`GET ${API}/mail/uuid-1/draft/quoted`]: () => ({ ...base, quote: "<blockquote>alt</blockquote>" }),
      [`GET ${API}/mail/uuid-1/draft/forward`]: () => ({ ...base, forwarded_uid: "12@F1" }),
      [`GET ${API}/mail/uuid-1/draft/plain`]: () => ({ ...base, quote: "", forwarded_uid: null }),
    });
    const c = client();
    await expect(c.fetchDraft("uuid-1", "quoted")).rejects.toThrow(/send it from kMail/);
    await expect(c.fetchDraft("uuid-1", "forward")).rejects.toThrow(/send it from kMail/);
    expect((await c.fetchDraft("uuid-1", "plain")).snapshot.subject).toBe("x");
  });

  it("sends a draft without identity from the mailbox address and does not guess a missing identity", async () => {
    respondWith({
      [`GET ${API}/mailbox`]: mailboxes,
      [`GET ${MANAGER}/mail_hostings/7/mailboxes/info/signatures`]: () => ({ signatures: [{ id: 3, sender: "info@example.com", full_name: "Example AG" }] }),
      // What the live API returns for a draft made by this server: no `from`, identity_id null.
      [`GET ${API}/mail/uuid-1/draft/plain`]: () => ({ subject: "x", body: "<p>y</p>", to: [{ email: "a@example.com" }], cc: [], bcc: [], identity_id: null, references: null }),
      [`GET ${API}/mail/uuid-1/draft/lost`]: () => ({ subject: "x", body: "<p>y</p>", to: [{ email: "a@example.com" }], identity_id: 99 }),
    });
    const c = client();
    const fetched = await c.fetchDraft("uuid-1", "plain");
    expect(fetched.snapshot.from).toBe("info@example.com#");
    expect(fetched.payload).toMatchObject({ identity_id: null, from: { email: "info@example.com" } });
    await expect(c.fetchDraft("uuid-1", "lost")).rejects.toThrow(/not sent/);
  });

  it("refuses a draft kMail has already scheduled", async () => {
    respondWith({
      [`GET ${API}/mailbox`]: mailboxes,
      [`GET ${API}/mail/uuid-1/draft/planned`]: () => ({ subject: "x", body: "<p>y</p>", to: [{ email: "a@example.com" }], identity_id: null, schedule_date: "2027-01-11T09:00:00+01:00" }),
    });
    await expect(client().fetchDraft("uuid-1", "planned")).rejects.toThrow(/already scheduled in kMail/);
    expect(calls("PUT")).toHaveLength(0);
  });

  it("sees a changed link whether or not its address is quoted", async () => {
    const draft = (body: string) => () => ({ subject: "x", body, to: [{ email: "a@example.com" }], identity_id: null });
    respondWith({
      [`GET ${API}/mailbox`]: mailboxes,
      [`GET ${API}/mail/uuid-1/draft/a`]: draft('<p><a href=https://a.example/x>Hier</a> <img src="https://a.example/i.png"> <a href=\'https://b.example\'>da</a></p>'),
    });
    expect((await client().fetchDraft("uuid-1", "a")).snapshot.links).toEqual(["https://a.example/x", "https://a.example/i.png", "https://b.example"]);
  });

  it("tells a refusal from an unclear answer", async () => {
    expect(new MailApiError("x", 400).refused).toBe(true);
    expect(new MailApiError("x", 429).refused).toBe(true);
    expect(new MailApiError("x", 408).refused).toBe(false);
    expect(new MailApiError("x", 500).refused).toBe(false);
    mockFetch.mockResolvedValueOnce(Response.json({ result: "error", error: { code: "draft__invalid" } }, { status: 400 }));
    const refusal = await client().fetchDraft("uuid-1", "d").catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(MailApiError);
    expect((refusal as MailApiError).refused).toBe(true);
    // An error envelope behind a 2xx status is not a clear no.
    mockFetch.mockResolvedValueOnce(Response.json({ result: "error", error: { code: "draft__invalid" } }));
    const envelope = await client().fetchDraft("uuid-1", "d").catch((e: unknown) => e);
    expect(envelope).toBeInstanceOf(MailApiError);
    expect((envelope as MailApiError).refused).toBe(false);
    mockFetch.mockResolvedValueOnce(Response.json(["unexpected"]));
    const odd = await client().fetchDraft("uuid-1", "d").catch((e: unknown) => e);
    expect((odd as MailApiError).refused).toBe(false);
  });

  it("never saves over a draft it cannot read completely", async () => {
    respondWith({
      [`GET ${API}/mail/uuid-1/draft/unknown`]: () => ({ subject: "x", to: "not-a-list" }),
    });
    await expect(client().updateDraft("uuid-1", "unknown", { subject: "y" })).rejects.toThrow(/create a new draft/);
    expect(calls("PUT")).toHaveLength(0);
  });
});

const SIGNATURE = '<table><tr><td><img src="https://example.com/a.png" alt="A"></td><td><div>Artur Ferreira</div><div>Gründer, Example</div></td></tr></table>';

function signatureRoutes(extra: Record<string, Route> = {}) {
  return {
    [`GET ${API}/mailbox`]: mailboxes,
    [`GET ${MANAGER}/mail_hostings/7/mailboxes/info/signatures`]: () => ({
      signatures: [
        { id: 1, sender: null, full_name: "Artur", content: "<div>old</div>", is_default: false },
        { id: 3, sender: null, name: "Standard", full_name: "Artur", content: SIGNATURE, is_default: true },
      ],
      default_signature_id: 3,
      default_reply_signature_id: 3,
    }),
    [`POST ${API}/mail/uuid-1/draft`]: () => ({ uuid: "d-1", uid: "900" }),
    [`PUT ${API}/mail/uuid-1/draft/d-1`]: () => ({ uid: "901" }),
    ...extra,
  };
}

describe("draft body and signature", () => {
  it("renders paragraphs, line breaks and links, then the signature", () => {
    const html = createHtmlBody("Hallo <b>\nZeile 2\n\nSiehe https://a.example/x?y=1&z=2.", SIGNATURE);
    expect(html).toContain("<p");
    expect(html).toContain("Hallo &lt;b&gt;<br>Zeile 2</p>");
    expect(html).toContain('<a href="https://a.example/x?y=1&amp;z=2">https://a.example/x?y=1&amp;z=2</a>.</p>');
    expect(html.indexOf("Siehe")).toBeLessThan(html.indexOf("Artur Ferreira"));
    expect(html).toContain(SIGNATURE);
  });

  it("marks the text and the signature so the kMail composer builds no link preview cards", () => {
    const signed = createHtmlBody("Siehe https://a.example/x und b.example.", SIGNATURE);
    expect(signed).toMatch(/<body><div data-ik-opengraph-ignore="" style="[^"]+"><p /);
    expect(signed.match(/data-ik-opengraph-ignore=""/g)).toHaveLength(2);
    const unsigned = createHtmlBody("Siehe https://a.example/x");
    expect(unsigned).toMatch(/<body><div data-ik-opengraph-ignore="" style="[^"]+"><p /);
    expect(unsigned.match(/data-ik-opengraph-ignore=""/g)).toHaveLength(1);
  });

  it("detects a body that already has the signature", () => {
    expect(bodyHasSignature("Hi\n\nArtur Ferreira\nGründer, Example", SIGNATURE)).toBe(true);
    expect(bodyHasSignature("see https://example.com/a.png", SIGNATURE)).toBe(true);
    expect(bodyHasSignature("Grüsse\nArtur Ferreira", SIGNATURE)).toBe(false);
  });

  it("prefers the reply default for replies and a signature that fits the sender", () => {
    const set = {
      signatures: [
        { id: 1, sender: "other@example.com", content: "<p>other</p>", is_default: true },
        { id: 2, sender: null, content: "<p>new</p>" },
        { id: 3, sender: null, content: "<p>reply</p>" },
      ],
      defaultId: "2",
      defaultReplyId: "3",
    };
    expect(pickSignature(set, "info@example.com", false)?.id).toBe(2);
    expect(pickSignature(set, "info@example.com", true)?.id).toBe(3);
    expect(pickSignature(set, "other@example.com", false)?.id).toBe(2);
    expect(pickSignature({ signatures: [], defaultId: null, defaultReplyId: null }, "a@b.c", false)).toBeNull();
  });

  it("creates a threaded HTML draft with the fetched signature", async () => {
    respondWith(signatureRoutes({
      [`GET ${API}/mail/uuid-1/folder/F1/message/42`]: () => ({ msg_id: "<m42@example.com>", headers: {} }),
    }));
    const result = await client().createDraft(undefined, { to: "me@example.com", subject: "Re: x", body: "Hallo", inReplyToUid: "42@F1" });
    const saved = JSON.parse(String(calls("POST")[0][1].body));
    expect(saved).toMatchObject({ mime_type: "text/html", in_reply_to: "<m42@example.com>" });
    expect(saved.body).toContain(SIGNATURE);
    expect(result.signature).toMatchObject({ applied: true, id: "3", name: "Standard" });
  });

  it("leaves the body alone with signature: false or when it already has the signature", async () => {
    respondWith(signatureRoutes());
    const c = client();
    await c.createDraft(undefined, { to: "me@example.com", subject: "s", body: "Hallo", signature: false });
    await c.createDraft(undefined, { to: "me@example.com", subject: "s", body: "Hallo\nArtur Ferreira\nGründer, Example" });
    const [off, dup] = calls("POST").map(([, init]) => JSON.parse(String(init.body)).body as string);
    expect(off).not.toContain("<table");
    expect(dup).not.toContain("<table");
  });

  it("refuses to save an unsigned draft when the signature cannot be loaded", async () => {
    respondWith({ [`GET ${API}/mailbox`]: mailboxes });
    await expect(client().createDraft(undefined, { to: "me@example.com", subject: "s", body: "x" })).rejects.toThrow(/signature/);
    expect(calls("POST")).toHaveLength(0);
  });

  it("adds the signature when a draft body is replaced, and only then", async () => {
    respondWith(signatureRoutes());
    const c = client();
    await c.createDraft(undefined, { to: "me@example.com", subject: "s", body: "v1", signature: false });
    const changed = await c.updateDraft("uuid-1", "d-1", { body: "v2" });
    expect(JSON.parse(String(calls("PUT")[0][1].body)).body).toContain(SIGNATURE);
    expect(changed.signature).toMatchObject({ applied: true });
    const before = JSON.parse(String(calls("PUT")[0][1].body)).body;
    await c.updateDraft("uuid-1", "d-1", { subject: "s2" });
    expect(JSON.parse(String(calls("PUT")[1][1].body)).body).toBe(before);
  });
});

describe("draftPayloadFromApi", () => {
  it("accepts a draft whose fields can all be read", () => {
    const payload = draftPayloadFromApi({
      subject: "Hi",
      body: "<p>x</p>",
      from: [{ name: "A", email: "a@example.com" }],
      to: [{ email: "b@example.com" }],
      cc: null,
      bcc: [],
      attachments: [{ uuid: "att-1" }],
    }, "d-9");
    expect(payload).toMatchObject({ uuid: "d-9", attachments: ["att-1"], to: [{ name: "", email: "b@example.com" }] });
  });

  it("takes the sender from the resolved identity when the draft has no from field", () => {
    // Shape returned by GET /mail/{mailbox}/draft/{uuid} (observed 2026-10-23).
    const data = { subject: "Hi", body: "<p>x</p>", identity_id: "42", to: [{ email: "b@example.com", name: "" }], cc: [], bcc: [], attachments: [] };
    expect(draftPayloadFromApi(data, "d-1")).toBeNull();
    expect(draftPayloadFromApi(data, "d-1", { name: "A", email: "a@example.com" })).toMatchObject({
      from: { email: "a@example.com" },
      identity_id: "42",
      cc: null,
      bcc: null,
    });
  });
});
