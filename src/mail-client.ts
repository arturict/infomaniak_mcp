/**
 * Infomaniak Mail client (user-side mail API at https://mail.infomaniak.com/api).
 *
 * Ported from Infomaniak's official MCP mail server
 * (https://github.com/Infomaniak/mcp-server-mail, src/mail-client.ts at
 * commit 12ed9ca), which is published under the MIT License:
 *
 *   Copyright (c) Infomaniak
 *
 *   Permission is hereby granted, free of charge, to any person obtaining a
 *   copy of this software and associated documentation files (the "Software"),
 *   to deal in the Software without restriction, including without limitation
 *   the rights to use, copy, modify, merge, publish, distribute, sublicense,
 *   and/or sell copies of the Software, and to permit persons to whom the
 *   Software is furnished to do so, subject to the following conditions:
 *
 *   The above copyright notice and this permission notice shall be included in
 *   all copies or substantial portions of the Software.
 *
 *   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
 *   FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
 *   DEALINGS IN THE SOFTWARE.
 *
 * Changes from the original: responses are narrowed from `unknown` instead of
 * typed `any`; the mailbox can be chosen by email address or UUID; message
 * bodies are returned as plain text by default and truncated; attachments for
 * drafts are passed as base64 content, never as local file paths; folder
 * creation/deletion and permanent message deletion are not ported.
 *
 * The token needs the `workspace:mail` scope.
 */

import { htmlToText, sanitiseHtml } from "./html.js";
import { normaliseMimeType, truncateText } from "./content.js";

const DEFAULT_MAIL_API_BASE = "https://mail.infomaniak.com/api";
const DEFAULT_MANAGER_API_BASE = "https://api.infomaniak.com/1";
const REQUEST_TIMEOUT_MS = 30_000;
const FOLDER_CACHE_TTL_MS = 5 * 60_000;
const MAX_CACHED_DRAFTS = 200;

// ---------------------------------------------------------------------------
// Narrowing helpers for untyped API responses
// ---------------------------------------------------------------------------

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function records(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface Recipient {
  name: string;
  email: string;
}

export interface MailboxInfo {
  uuid: string;
  email: string;
  mailbox: string;
  is_primary: boolean;
  hosting_id: number | null;
  aliases: string[];
}

export interface MailFolder {
  id: string;
  name: string;
  path: string;
  role: string | null;
  unread_count: number | null;
  total_count: number | null;
}

export interface ThreadMessageSummary {
  uid: string;
  folder_id: string | null;
  date: string | null;
  from: string;
  seen: boolean | null;
  has_attachments: boolean;
}

export interface ThreadSummary {
  thread_uid: string | null;
  subject: string;
  from: string;
  to: string;
  date: string | null;
  messages_count: number | null;
  unseen_messages: number | null;
  seen: boolean;
  flagged: boolean;
  preview: string;
  /** Messages in the thread; `uid` + `folder_id` identify a message for read_email. */
  messages: ThreadMessageSummary[];
}

export interface AttachmentInfo {
  id: string;
  filename: string;
  mime_type: string;
  size: number;
}

export interface EmailBodyOptions {
  format: "text" | "html";
  maxChars: number;
}

export interface DraftAttachmentInput {
  filename: string;
  mimeType: string;
  content: Uint8Array;
}

/**
 * A failed mail API request. `refused` is true when the API answered with a
 * 4xx other than a timeout: the request then had no effect. Anything else
 * (timeout, 5xx, a 2xx answer that is not a success) leaves open whether it
 * took effect.
 */
export class MailApiError extends Error {
  readonly refused: boolean;
  /** `code` is the error code of the API's error envelope, when there was one. */
  constructor(message: string, readonly status: number, readonly code: string | null = null) {
    super(message);
    this.name = "MailApiError";
    this.refused = status >= 400 && status < 500 && status !== 408;
  }

  /**
   * The API said that this draft does not exist: 404 with the code
   * `draft__not_found`, which is what it answers for a deleted draft and,
   * a few seconds after sending, for a sent one (measured 2026-12-21). A 404
   * for any other reason is not taken for a missing draft.
   */
  get draftNotFound(): boolean {
    return this.status === 404 && this.code === "draft__not_found";
  }
}

function errorCode(text: string): string | null {
  try {
    const json: unknown = JSON.parse(text);
    const error = isRecord(json) ? json.error : null;
    return isRecord(error) && typeof error.code === "string" ? error.code : null;
  } catch {
    return null;
  }
}

/** The draft GET itself answered "draft not found": the draft was deleted or has been sent. */
export class DraftGoneError extends Error {
  constructor(draftUuid: string) {
    super(`Draft ${draftUuid} does not exist`);
    this.name = "DraftGoneError";
  }
}

/** What a queued draft looked like when it was read: enough to describe it and to notice a change. */
export interface DraftSnapshot {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  /** The body as plain text; cosmetic changes of the stored HTML do not alter it. */
  text: string;
  /** One entry per attachment: name and size where the API gives them, else its id. */
  attachments: string[];
  inReplyTo: string | null;
  /** Sender address and identity, and the reply-to address. */
  from: string;
  replyTo: string;
  /** Every link and image address in the body, so a changed target is noticed even if the text is not. */
  links: string[];
}

/** A draft read from the API together with the payload that sends exactly that state. */
export interface FetchedDraft {
  snapshot: DraftSnapshot;
  payload: unknown;
}

export interface DraftInput {
  to: string;
  subject: string;
  body: string;
  cc?: string;
  bcc?: string;
  inReplyTo?: string;
  inReplyToUid?: string;
  references?: string;
  fromEmail?: string;
  fromName?: string;
  attachments?: DraftAttachmentInput[];
  /** Append the sender identity's signature (default true). */
  signature?: boolean;
}

export interface DraftChanges {
  to?: string;
  subject?: string;
  body?: string;
  cc?: string;
  bcc?: string;
  attachments?: DraftAttachmentInput[];
  /** Append the sender identity's signature to a changed body (default true). */
  signature?: boolean;
}

/** The draft fields the API accepts on save; mirrors the official payload. */
interface DraftPayload {
  uuid: string | null;
  subject: string;
  body: string;
  quote: null;
  mime_type: string;
  from: { id: null; name: string; email: string };
  reply_to: Recipient;
  to: Recipient[] | null;
  cc: Recipient[] | null;
  bcc: Recipient[] | null;
  references: string;
  in_reply_to: string | null;
  in_reply_to_uid: string | null;
  forwarded_uid: null;
  attachments: string[];
  identity_id: string | null;
  ack_request: boolean;
  st_uuid: null;
  uid: string | null;
  resource: string | null;
  priority: string;
  encrypted: boolean;
  encryption_password: string;
  event_poll_uuid: null;
  action: "save" | "send";
  delay: number;
}

/** RequestInit with plain-object headers, so they can be merged without casts. */
type MailRequestInit = Omit<RequestInit, "headers"> & { headers?: Record<string, string> };

export interface MailClientOptions {
  /** Mailbox used when a tool call names none: email address or UUID. */
  defaultMailbox?: string;
  mailApiBase?: string;
  managerApiBase?: string;
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function formatAddresses(value: unknown): string {
  return records(value)
    .map((r) => {
      const email = str(r.email) ?? "";
      const name = str(r.name) ?? "";
      return name ? `${name} <${email}>` : email;
    })
    .join(", ");
}

export function parseRecipients(recipientString?: string): Recipient[] | null {
  if (!recipientString) return null;
  const recipients = recipientString
    .split(",")
    .map((email) => email.trim())
    .filter(Boolean)
    .map((email) => ({ name: "", email }));
  return recipients.length > 0 ? recipients : null;
}

function escapeHtml(text: string): string {
  const replacements: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  };
  return text.replace(/[&<>"']/g, (char) => replacements[char]);
}

const BODY_STYLE = "font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; font-size: 14px;";

/** Escape plain text for HTML and link bare http(s) URLs; trailing punctuation stays outside the link. */
function linkifyEscaped(text: string): string {
  return text
    .split(/(https?:\/\/[^\s<>"]+)/g)
    .map((part, i) => {
      if (i % 2 === 0) return escapeHtml(part);
      const url = part.replace(/[.,;:!?)\]]+$/, "");
      const rest = part.slice(url.length);
      return `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>${escapeHtml(rest)}`;
    })
    .join("");
}

/** Plain text to HTML: blank lines separate paragraphs, single newlines become line breaks. */
export function plainTextToHtml(body: string): string {
  const paragraphs = body.replace(/\r\n?/g, "\n").trim().split(/\n{2,}/);
  return paragraphs
    .map((p) => `<p style="margin: 0 0 1em 0;">${linkifyEscaped(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

/**
 * The HTML draft body: the plain text rendered as HTML, then the signature when given.
 *
 * Both parts carry `data-ik-opengraph-ignore`. Without it the kMail composer, on opening the
 * draft, replaces every link and every bare domain in the text with a preview card. That
 * rewrites the text, drops line breaks next to the link, and makes Infomaniak's proxy fetch
 * each address (a personal access link then counts as a visit before the mail is sent).
 */
export function createHtmlBody(body: string, signatureHtml?: string): string {
  const signature = signatureHtml ? `<div data-ik-opengraph-ignore="">${signatureHtml}</div>` : "";
  return `<html><body><div data-ik-opengraph-ignore="" style="${BODY_STYLE}">${plainTextToHtml(body)}</div>${signature}</body></html>`;
}

function normaliseText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** True when the plain-text body already carries the signature (its text or one of its images), so it is not added twice. */
export function bodyHasSignature(body: string, signatureHtml: string): boolean {
  const signatureText = normaliseText(htmlToText(signatureHtml));
  if (signatureText.length > 0 && normaliseText(body).includes(signatureText)) return true;
  const sources = [...signatureHtml.matchAll(/<img\b[^>]*?\bsrc=["']([^"']+)["']/gi)].map((m) => m[1]);
  return sources.some((src) => body.includes(src));
}

export interface SignatureSet {
  signatures: JsonRecord[];
  defaultId: string | null;
  defaultReplyId: string | null;
}

/**
 * The signature kMail would insert for this sender: the account's default
 * (reply default for replies) when it applies to the sender, else the
 * sender's own default signature. A signature without a sender applies to
 * every address of the mailbox.
 */
export function pickSignature(set: SignatureSet, fromEmail: string, isReply: boolean): JsonRecord | null {
  const usable = set.signatures.filter((s) => {
    if ((str(s.content)?.trim().length ?? 0) === 0) return false;
    const sender = str(s.sender)?.trim().toLowerCase();
    return !sender || sender === fromEmail.toLowerCase();
  });
  const defaultId = isReply ? set.defaultReplyId ?? set.defaultId : set.defaultId;
  const own = (s: JsonRecord) => str(s.sender)?.trim().toLowerCase() === fromEmail.toLowerCase();
  return (
    usable.find((s) => defaultId !== null && String(s.id) === defaultId) ??
    usable.find((s) => own(s) && s.is_default === true) ??
    usable.find((s) => s.is_default === true) ??
    usable.find(own) ??
    usable[0] ??
    null
  );
}

function parseFilename(contentDisposition: string, fallback: string): string {
  const starMatch = contentDisposition.match(/filename\*=([^;]+)/);
  if (starMatch) {
    const raw = starMatch[1].trim();
    const encodingMatch = raw.match(/([^']*)'([^']*)'(.+)/);
    try {
      return decodeURIComponent(encodingMatch ? encodingMatch[3] : raw);
    } catch {
      return raw;
    }
  }
  const match = contentDisposition.match(/filename="?([^";]+)"?/);
  return match ? match[1].trim() : fallback;
}

/** Messages are addressed as `UID@folder_id`; bare UIDs get the folder appended. */
function formatUids(messageIds: string[], folderId: string): string[] {
  return messageIds.map((id) => (id.includes("@") ? id : `${id}@${folderId}`));
}

function messageSummary(message: JsonRecord): ThreadMessageSummary {
  const rawUid = str(message.uid) ?? "";
  return {
    uid: rawUid.split("@")[0],
    folder_id: str(message.folder_id) ?? null,
    date: str(message.date) ?? null,
    from: formatAddresses(message.from),
    seen: bool(message.seen) ?? null,
    has_attachments: bool(message.has_attachments) ?? false,
  };
}

function threadSummary(thread: JsonRecord): ThreadSummary {
  const messages = records(thread.messages);
  const unseen = num(thread.unseen_messages) ?? null;
  return {
    thread_uid: str(thread.uid) ?? null,
    subject: str(thread.subject) || "(no subject)",
    from: formatAddresses(thread.from),
    to: formatAddresses(thread.to),
    date: str(thread.date) ?? null,
    messages_count: num(thread.messages_count) ?? null,
    unseen_messages: unseen,
    seen: (unseen ?? 0) === 0,
    flagged: bool(thread.flagged) ?? messages.some((m) => m.flagged === true),
    preview: str(messages[0]?.preview) ?? "",
    messages: messages.map(messageSummary),
  };
}

/**
 * The message body arrives either as a string or as `{ type, value, subBody }`.
 * Returns the main part and its MIME type.
 */
function extractBody(body: unknown): { type: string; value: string } | null {
  if (typeof body === "string") return { type: "text/html", value: body };
  if (isRecord(body) && typeof body.value === "string") {
    return { type: normaliseMimeType(str(body.type) ?? "text/html"), value: body.value };
  }
  return null;
}

/** Narrow a draft fetched from the API into the save payload, or fail. */
function narrowRecipients(value: unknown): Recipient[] | null | undefined {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) return undefined;
  const out: Recipient[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.email !== "string") return undefined;
    out.push({ name: str(item.name) ?? "", email: item.email });
  }
  // The save endpoint rejects empty recipient lists (min 1 item); no recipients is null.
  return out.length > 0 ? out : null;
}

/**
 * `fallbackFrom` is used when the draft has no `from` field: the draft GET
 * endpoint returns only `identity_id`, so the caller resolves the sender.
 */
export function draftPayloadFromApi(data: unknown, draftUuid: string, fallbackFrom?: Recipient): DraftPayload | null {
  if (!isRecord(data)) return null;
  const body = typeof data.body === "string" ? data.body : extractBody(data.body)?.value;
  const subject = data.subject === null ? "" : str(data.subject);
  const to = narrowRecipients(data.to);
  const cc = narrowRecipients(data.cc);
  const bcc = narrowRecipients(data.bcc);
  const fromList = narrowRecipients(Array.isArray(data.from) ? data.from : data.from ? [data.from] : null);
  const from = fromList?.[0] ?? fallbackFrom;
  if (body === undefined || subject === undefined || to === undefined || cc === undefined || bcc === undefined || !from) {
    return null;
  }
  const attachments: string[] = [];
  for (const att of Array.isArray(data.attachments) ? data.attachments : []) {
    if (typeof att === "string") attachments.push(att);
    else if (isRecord(att) && typeof att.uuid === "string") attachments.push(att.uuid);
    else return null;
  }
  return {
    uuid: draftUuid,
    subject,
    body,
    quote: null,
    mime_type: str(data.mime_type) ?? "text/html",
    from: { id: null, name: from.name, email: from.email },
    reply_to: narrowRecipients(Array.isArray(data.reply_to) ? data.reply_to : data.reply_to ? [data.reply_to] : null)?.[0] ?? from,
    to,
    cc,
    bcc,
    references: str(data.references) ?? "",
    in_reply_to: str(data.in_reply_to) ?? null,
    in_reply_to_uid: str(data.in_reply_to_uid) ?? null,
    forwarded_uid: null,
    attachments,
    identity_id: data.identity_id === null || data.identity_id === undefined ? null : String(data.identity_id),
    ack_request: bool(data.ack_request) ?? false,
    st_uuid: null,
    uid: str(data.uid) ?? null,
    resource: null,
    priority: str(data.priority) ?? "normal",
    encrypted: false,
    encryption_password: "",
    event_poll_uuid: null,
    action: "save",
    delay: 0,
  };
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class MailClient {
  private readonly token: string;
  private readonly mailApiBase: string;
  private readonly managerApiBase: string;
  private readonly defaultMailbox: string | undefined;
  private mailboxes: MailboxInfo[] | null = null;
  private readonly folderCache = new Map<string, { at: number; folders: MailFolder[] }>();
  private readonly identitiesCache = new Map<string, JsonRecord[]>();
  /**
   * Draft payloads saved in this process, keyed by draft UUID. The API needs
   * the full payload on every save, so updates start from this copy. The
   * client is created once per process so the cache survives HTTP sessions.
   */
  private readonly draftsCache = new Map<string, DraftPayload>();

  constructor(token: string, options: MailClientOptions = {}) {
    this.token = token;
    this.mailApiBase = options.mailApiBase ?? DEFAULT_MAIL_API_BASE;
    this.managerApiBase = options.managerApiBase ?? DEFAULT_MANAGER_API_BASE;
    this.defaultMailbox = options.defaultMailbox?.trim() || undefined;
  }

  private async fetchOk(url: string, init: MailRequestInit = {}): Promise<Response> {
    const response = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...init.headers,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      const text = await response.text();
      throw new MailApiError(
        `Mail API request failed: ${response.status} ${response.statusText}\n${text.slice(0, 500)}`,
        response.status,
        errorCode(text),
      );
    }
    return response;
  }

  /** JSON request against the mail API; returns `data` of a successful envelope. */
  private async apiRequest(path: string, init: MailRequestInit = {}, base = this.mailApiBase): Promise<unknown> {
    const headers = { "Content-Type": "application/json", ...init.headers };
    const response = await this.fetchOk(`${base}${path}`, { ...init, headers });
    const json: unknown = await response.json();
    if (!isRecord(json) || json.result !== "success") {
      // A 2xx answer that is not a success envelope is not a clear no: `refused` stays false.
      throw new MailApiError(`Mail API returned an error: ${JSON.stringify(json).slice(0, 500)}`, response.status);
    }
    return json.data;
  }

  // ---- Mailboxes and folders ---------------------------------------------

  async listMailboxes(): Promise<MailboxInfo[]> {
    if (!this.mailboxes) {
      const data = await this.apiRequest("/mailbox?with=aliases,permissions,accountId,count_users");
      this.mailboxes = records(data).map((m) => ({
        uuid: str(m.uuid) ?? "",
        email: str(m.email) ?? "",
        mailbox: str(m.mailbox) ?? "",
        is_primary: bool(m.is_primary) ?? false,
        hosting_id: num(m.hosting_id) ?? null,
        aliases: strings(m.aliases),
      })).filter((m) => m.uuid);
    }
    return this.mailboxes;
  }

  /**
   * Pick a mailbox by email address or UUID; without a selector, use the
   * configured default or else the first mailbox the token can see.
   */
  async resolveMailbox(selector?: string): Promise<MailboxInfo> {
    const mailboxes = await this.listMailboxes();
    if (mailboxes.length === 0) {
      throw new Error("No mailboxes found. Check that the token has the workspace:mail scope.");
    }
    const wanted = (selector?.trim() || this.defaultMailbox)?.toLowerCase();
    if (!wanted) return mailboxes[0];
    const match = mailboxes.find((m) => m.uuid.toLowerCase() === wanted || m.email.toLowerCase() === wanted);
    if (!match) {
      throw new Error(`Mailbox ${wanted} not found. Available: ${mailboxes.map((m) => m.email).join(", ")}`);
    }
    return match;
  }

  async listFolders(mailboxUuid: string): Promise<MailFolder[]> {
    const cached = this.folderCache.get(mailboxUuid);
    if (cached && Date.now() - cached.at < FOLDER_CACHE_TTL_MS) return cached.folders;

    const data = await this.apiRequest(`/mail/${encodeURIComponent(mailboxUuid)}/folder?with=ik-static`);
    const flatten = (folders: JsonRecord[], prefix = ""): MailFolder[] => {
      const result: MailFolder[] = [];
      for (const folder of folders) {
        const name = str(folder.name) ?? "";
        const fullPath = prefix ? `${prefix}${str(folder.separator) ?? "/"}${name}` : name;
        result.push({
          id: str(folder.id) ?? String(folder.id ?? ""),
          name,
          path: fullPath,
          role: str(folder.role) ?? null,
          unread_count: num(folder.unread_count) ?? null,
          total_count: num(folder.total_count) ?? null,
        });
        result.push(...flatten(records(folder.children), fullPath));
      }
      return result;
    };
    const folders = flatten(records(data));
    this.folderCache.set(mailboxUuid, { at: Date.now(), folders });
    return folders;
  }

  /**
   * Accept a folder id, a role (INBOX, SENT, DRAFT, TRASH, ARCHIVE, SPAM) or a
   * folder path; without one, use the inbox.
   */
  async resolveFolderId(mailboxUuid: string, folder?: string): Promise<string> {
    const folders = await this.listFolders(mailboxUuid);
    const wanted = (folder?.trim() || "INBOX").toLowerCase();
    const match =
      folders.find((f) => f.id.toLowerCase() === wanted) ??
      folders.find((f) => f.role?.toLowerCase() === wanted) ??
      folders.find((f) => f.path.toLowerCase() === wanted);
    if (match) return match.id;
    if (!folder) throw new Error("INBOX folder not found");
    // Unknown to the cached list: pass it through as an id and let the API decide.
    return folder.trim();
  }

  // ---- Reading -------------------------------------------------------------

  async listEmails(
    mailboxUuid: string,
    folderId: string,
    options: { limit: number; offset: number; unseen?: boolean; flagged?: boolean },
  ): Promise<ThreadSummary[]> {
    if (options.unseen && options.flagged) {
      throw new Error("The mail API supports only one filter at a time; request unseen or flagged, not both.");
    }
    const params = new URLSearchParams({
      offset: String(options.offset),
      thread: "on",
      severywhere: "0",
      limit: String(options.limit),
    });
    const filter = options.unseen ? "unseen" : options.flagged ? "starred" : null;
    if (filter) params.set("filters", filter);
    const data = await this.apiRequest(
      `/mail/${encodeURIComponent(mailboxUuid)}/folder/${encodeURIComponent(folderId)}/message?${params}`,
    );
    return records(isRecord(data) ? data.threads : undefined).map(threadSummary);
  }

  async searchEmails(
    mailboxUuid: string,
    options: {
      query?: string;
      from?: string;
      to?: string;
      subject?: string;
      since?: string;
      before?: string;
      folderId?: string;
      limit: number;
      offset: number;
    },
  ): Promise<ThreadSummary[]> {
    const { query, from, to, subject, since, before } = options;
    if (!query && !from && !to && !subject && !since && !before) {
      throw new Error("At least one search filter (query, from, to, subject, since, or before) must be provided.");
    }
    // Without a folder, search every folder; the API still needs a base folder.
    const everywhere = !options.folderId;
    const folderId = options.folderId ?? (await this.resolveFolderId(mailboxUuid));

    const params = new URLSearchParams({
      offset: String(options.offset),
      thread: "off",
      severywhere: everywhere ? "1" : "0",
      limit: String(options.limit),
    });
    if (query) params.set("scontains", query);
    if (from) params.set("sfrom", from);
    if (to) params.set("sto", to);
    if (subject) params.set("ssubject", subject);
    if (since) params.set("sfromdate", `${since} 00:00:00`);
    if (before) params.set("stodate", `${before} 00:00:00`);

    const data = await this.apiRequest(
      `/mail/${encodeURIComponent(mailboxUuid)}/folder/${encodeURIComponent(folderId)}/message?${params}`,
    );
    return records(isRecord(data) ? data.threads : undefined).map(threadSummary);
  }

  private async fetchMessage(mailboxUuid: string, folderId: string, messageId: string): Promise<JsonRecord> {
    const data = await this.apiRequest(
      `/mail/${encodeURIComponent(mailboxUuid)}/folder/${encodeURIComponent(folderId)}/message/${encodeURIComponent(messageId)}?prefered_format=html&with=auto_uncrypt,thread_context`,
    );
    if (!isRecord(data)) throw new Error(`Message ${messageId} not found`);
    return data;
  }

  async readEmail(mailboxUuid: string, folderId: string, messageId: string, options: EmailBodyOptions) {
    const data = await this.fetchMessage(mailboxUuid, folderId, messageId);
    const body = extractBody(data.body);
    let content = "";
    if (body) {
      const isHtml = body.type.includes("html");
      if (options.format === "html") content = isHtml ? sanitiseHtml(body.value) : body.value;
      else content = isHtml ? htmlToText(body.value) : body.value;
    }
    const { text, truncated } = truncateText(content, options.maxChars);
    const uid = (str(data.uid) ?? messageId).split("@")[0];

    const attachments: AttachmentInfo[] = records(data.attachments).map((att) => {
      const resource = str(att.resource);
      return {
        id: resource ? resource.split("/").pop() ?? "" : String(att.part_id ?? ""),
        filename: str(att.name) ?? "attachment",
        mime_type: str(att.mime_type) ?? "application/octet-stream",
        size: num(att.size) ?? 0,
      };
    });

    return {
      uid,
      folder_id: folderId,
      /** Pass as `in_reply_to_uid` when drafting a reply. */
      reply_to_uid: `${uid}@${folderId}`,
      msg_id: str(data.msg_id) ?? null,
      subject: str(data.subject) || "(no subject)",
      from: formatAddresses(data.from),
      to: formatAddresses(data.to),
      cc: formatAddresses(data.cc),
      // null when the API did not return the field, so a caller can tell «no Bcc» from «unknown».
      bcc: Array.isArray(data.bcc) ? formatAddresses(data.bcc) : null,
      reply_to: formatAddresses(data.reply_to),
      in_reply_to: str(data.in_reply_to) ?? null,
      references: str(data.references) ?? null,
      date: str(data.date) ?? null,
      seen: bool(data.seen) ?? null,
      flagged: bool(data.flagged) ?? null,
      body_format: options.format,
      body: text,
      body_truncated: truncated,
      ...(truncated ? { body_total_chars: content.length } : {}),
      attachments,
    };
  }

  async downloadAttachment(
    mailboxUuid: string,
    folderId: string,
    messageId: string,
    attachmentId: string,
    maxBytes: number,
  ): Promise<{ filename: string; mimeType: string; bytes: Uint8Array }> {
    const url = `${this.mailApiBase}/mail/${encodeURIComponent(mailboxUuid)}/folder/${encodeURIComponent(folderId)}/message/${encodeURIComponent(messageId)}/attachment/${encodeURIComponent(attachmentId)}`;
    const response = await this.fetchOk(url);
    const announced = Number(response.headers.get("content-length") ?? "0");
    if (announced > maxBytes) {
      await response.body?.cancel();
      throw new Error(`Attachment too large (${announced} bytes, max ${maxBytes} bytes)`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new Error(`Attachment too large (${bytes.byteLength} bytes, max ${maxBytes} bytes)`);
    }
    return {
      filename: parseFilename(response.headers.get("content-disposition") ?? "", attachmentId),
      mimeType: normaliseMimeType(response.headers.get("content-type")),
      bytes,
    };
  }

  // ---- Drafts --------------------------------------------------------------

  /** The mailbox's signatures and defaults, always fetched fresh so a change in kSuite shows up in the next draft. */
  private async fetchSignatureSet(mailbox: MailboxInfo): Promise<SignatureSet> {
    if (mailbox.hosting_id === null || !mailbox.mailbox) {
      throw new Error("Mailbox is missing hosting_id or mailbox name; cannot load identities");
    }
    const data = await this.apiRequest(
      `/mail_hostings/${mailbox.hosting_id}/mailboxes/${encodeURIComponent(mailbox.mailbox)}/signatures`,
      {},
      this.managerApiBase,
    );
    if (!isRecord(data) || !Array.isArray(data.signatures)) throw new Error("Unexpected signatures response");
    const id = (value: unknown) => (value === null || value === undefined || value === 0 ? null : String(value));
    return {
      signatures: records(data.signatures),
      defaultId: id(data.default_signature_id),
      defaultReplyId: id(data.default_reply_signature_id),
    };
  }

  private async getIdentities(mailbox: MailboxInfo): Promise<JsonRecord[]> {
    const cached = this.identitiesCache.get(mailbox.uuid);
    if (cached) return cached;
    const { signatures } = await this.fetchSignatureSet(mailbox);
    this.identitiesCache.set(mailbox.uuid, signatures);
    return signatures;
  }

  /**
   * The HTML body for a draft. With `signature` on (the default) the mailbox
   * identity's own signature follows the text; a failed lookup is an error
   * rather than a silently unsigned draft.
   */
  private async buildBody(
    mailbox: MailboxInfo,
    text: string,
    fromEmail: string,
    isReply: boolean,
    signature: boolean,
  ): Promise<{ html: string; signature: { applied: boolean; id: string | null; name: string | null; reason?: string } }> {
    if (!signature) return { html: createHtmlBody(text), signature: { applied: false, id: null, name: null, reason: "disabled" } };
    let picked: JsonRecord | null;
    try {
      picked = pickSignature(await this.fetchSignatureSet(mailbox), fromEmail, isReply);
    } catch (error) {
      throw new Error(
        `Could not load the signature for ${mailbox.email} (${error instanceof Error ? error.message : String(error)}); retry, or pass signature: false for a draft without one`,
      );
    }
    const content = picked ? str(picked.content) : undefined;
    if (!picked || !content) {
      return { html: createHtmlBody(text), signature: { applied: false, id: null, name: null, reason: "no signature configured for this sender" } };
    }
    const meta = { id: picked.id !== undefined ? String(picked.id) : null, name: str(picked.name) ?? null };
    if (bodyHasSignature(text, content)) {
      return { html: createHtmlBody(text), signature: { applied: false, ...meta, reason: "body already contains the signature" } };
    }
    return { html: createHtmlBody(text, content), signature: { applied: true, ...meta } };
  }

  private async resolveFrom(
    mailbox: MailboxInfo,
    fromEmailParam?: string,
    fromNameParam?: string,
  ): Promise<{ email: string; name: string; identityId: string | null; warnings: string[] }> {
    const warnings: string[] = [];
    const allowedEmails = [mailbox.email, ...mailbox.aliases].filter((e) => e.trim().length > 0);

    let fromEmail = mailbox.email;
    if (fromEmailParam) {
      const requested = fromEmailParam.trim().toLowerCase();
      const match = allowedEmails.find((e) => e.toLowerCase() === requested);
      if (!match) {
        throw new Error(
          `from_email "${fromEmailParam}" is not allowed: use the mailbox address or one of its aliases (${allowedEmails.join(", ")})`,
        );
      }
      fromEmail = match;
    }

    // The API builds the From header from the sending identity (identity_id):
    // - identity_id set  -> signature sender + signature full_name
    // - identity_id null -> default identity sender + account profile display name
    // The from.name payload field is ignored by the API.
    let identity: JsonRecord | null = null;
    try {
      const identities = await this.getIdentities(mailbox);
      const candidates = identities.filter((s) => str(s.sender)?.toLowerCase() === fromEmail.toLowerCase());
      if (fromNameParam) {
        const requested = fromNameParam.trim().toLowerCase();
        identity = candidates.find((s) => str(s.full_name)?.trim().toLowerCase() === requested) ?? null;
        if (!identity) {
          warnings.push(
            `No identity named "${fromNameParam}" for ${fromEmail}: the display name comes from the matching identity or the account profile, not from from_name`,
          );
        }
      }
      if (!identity) {
        // A signature with an empty full_name would produce an anonymous From header
        const named = candidates.filter((s) => (str(s.full_name)?.trim().length ?? 0) > 0);
        identity = named.find((s) => s.is_default === true) ?? named[0] ?? null;
      }
      if (fromEmailParam && !identity && fromEmail.toLowerCase() !== mailbox.email.toLowerCase()) {
        warnings.push(
          `No sending identity exists for ${fromEmail}: the API will send from the default identity address instead. Create an identity for this alias in kMail to use it`,
        );
      }
    } catch {
      // Identities are optional: on failure the API falls back to the account profile display name
    }

    const identityName = identity ? str(identity.full_name) : undefined;
    return {
      email: fromEmail,
      name: identityName || fromNameParam || fromEmail.split("@")[0],
      identityId: identity && identity.id !== undefined ? String(identity.id) : null,
      warnings,
    };
  }

  private async resolveThreadingHeaders(
    mailboxUuid: string,
    inReplyToUid: string,
  ): Promise<{ inReplyTo: string; references: string }> {
    const atIndex = inReplyToUid.lastIndexOf("@");
    if (atIndex === -1) {
      throw new Error(`Invalid in_reply_to_uid format: ${inReplyToUid}. Expected format: 'UID@folder_id'`);
    }
    const uid = inReplyToUid.substring(0, atIndex);
    const folderId = inReplyToUid.substring(atIndex + 1);
    const source = await this.fetchMessage(mailboxUuid, folderId, uid);

    const sourceMsgId = str(source.msg_id);
    if (!sourceMsgId) {
      throw new Error(`Source message ${inReplyToUid} has no msg_id; cannot build threading headers`);
    }
    const headers = isRecord(source.headers) ? source.headers : {};
    const sourceRefs = str(headers.references) ?? str(headers.References) ?? "";
    const refParts = sourceRefs.split(/\s+/).filter((r) => r.length > 0);
    if (!refParts.includes(sourceMsgId)) refParts.push(sourceMsgId);
    return { inReplyTo: sourceMsgId, references: refParts.join(" ") };
  }

  private async uploadAttachment(mailboxUuid: string, attachment: DraftAttachmentInput): Promise<string> {
    // Header set as used by the official server; the API reads the raw body.
    const response = await this.fetchOk(`${this.mailApiBase}/mail/${encodeURIComponent(mailboxUuid)}/draft/attachment`, {
      method: "POST",
      body: new Uint8Array(attachment.content),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "x-ws-attachment-disposition": "attachment",
        "x-ws-attachment-filename": attachment.filename,
        "x-ws-attachment-mime-type": attachment.mimeType,
      },
    });
    const json: unknown = await response.json();
    const uuid = isRecord(json) && json.result === "success" && isRecord(json.data) ? str(json.data.uuid) : undefined;
    if (!uuid) throw new Error(`Failed to upload attachment: ${JSON.stringify(json).slice(0, 500)}`);
    return uuid;
  }

  private rememberDraft(draftUuid: string, payload: DraftPayload): void {
    this.draftsCache.delete(draftUuid);
    this.draftsCache.set(draftUuid, payload);
    while (this.draftsCache.size > MAX_CACHED_DRAFTS) {
      const oldest = this.draftsCache.keys().next().value;
      if (oldest === undefined) break;
      this.draftsCache.delete(oldest);
    }
  }

  /** Sender of a fetched draft from its identity_id; undefined if it cannot be resolved. */
  private async draftSender(mailboxUuid: string, data: unknown): Promise<Recipient | undefined> {
    if (!isRecord(data) || data.identity_id === null || data.identity_id === undefined) return undefined;
    const mailbox = await this.resolveMailbox(mailboxUuid);
    const identity = (await this.getIdentities(mailbox)).find((s) => String(s.id) === String(data.identity_id));
    const email = identity ? str(identity.sender) : undefined;
    if (!identity || !email) return undefined;
    return { name: str(identity.full_name) ?? "", email };
  }

  /**
   * Draft state to build the next save from: the copy saved by this process,
   * or the draft fetched from the API when every needed field can be read.
   * A partially understood draft is never written back.
   */
  private async loadDraft(mailboxUuid: string, draftUuid: string): Promise<DraftPayload> {
    const cached = this.draftsCache.get(draftUuid);
    if (cached) return { ...cached };
    const data = await this.apiRequest(`/mail/${encodeURIComponent(mailboxUuid)}/draft/${encodeURIComponent(draftUuid)}`);
    const payload = draftPayloadFromApi(data, draftUuid, await this.draftSender(mailboxUuid, data));
    if (!payload) {
      throw new Error(
        `Draft ${draftUuid} was not created by this server process and could not be read safely. Delete it and create a new draft instead.`,
      );
    }
    return payload;
  }

  async createDraft(mailboxSelector: string | undefined, input: DraftInput) {
    const mailbox = await this.resolveMailbox(mailboxSelector);

    let inReplyTo = input.inReplyTo ?? null;
    let references = input.references ?? "";
    if (input.inReplyToUid && (!input.inReplyTo || !input.references)) {
      const threading = await this.resolveThreadingHeaders(mailbox.uuid, input.inReplyToUid);
      if (!input.inReplyTo) inReplyTo = threading.inReplyTo;
      if (!input.references) references = threading.references;
    }

    const from = await this.resolveFrom(mailbox, input.fromEmail, input.fromName);
    const body = await this.buildBody(mailbox, input.body, from.email, inReplyTo !== null, input.signature ?? true);
    const payload: DraftPayload = {
      uuid: null,
      subject: input.subject,
      body: body.html,
      quote: null,
      mime_type: "text/html",
      from: { id: null, name: from.name, email: from.email },
      reply_to: { name: from.name, email: from.email },
      to: parseRecipients(input.to),
      cc: parseRecipients(input.cc),
      bcc: parseRecipients(input.bcc),
      references,
      in_reply_to: inReplyTo,
      in_reply_to_uid: input.inReplyToUid ?? null,
      forwarded_uid: null,
      attachments: [],
      identity_id: from.identityId,
      ack_request: false,
      st_uuid: null,
      uid: null,
      resource: null,
      priority: "normal",
      encrypted: false,
      encryption_password: "",
      event_poll_uuid: null,
      action: "save",
      delay: 0,
    };

    const data = await this.apiRequest(`/mail/${encodeURIComponent(mailbox.uuid)}/draft`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const draftUuid = isRecord(data) ? str(data.uuid) : undefined;
    if (!draftUuid) throw new Error(`Failed to create draft: ${JSON.stringify(data).slice(0, 500)}`);
    payload.uuid = draftUuid;
    payload.uid = isRecord(data) ? str(data.uid) ?? null : null;
    this.rememberDraft(draftUuid, payload);

    // Attachments are added with a follow-up save, as in the official server.
    let attachmentCount = 0;
    if (input.attachments?.length) {
      const updated = await this.updateDraft(mailbox.uuid, draftUuid, { attachments: input.attachments });
      attachmentCount = updated.attachments;
    }

    return {
      mailbox: mailbox.email,
      draft_uuid: draftUuid,
      uid: payload.uid,
      subject: input.subject,
      to: input.to,
      cc: input.cc ?? null,
      bcc: input.bcc ?? null,
      in_reply_to: inReplyTo,
      attachments: attachmentCount,
      resolved_from: { email: from.email, name: from.name, identity_id: from.identityId },
      signature: body.signature,
      ...(from.warnings.length > 0 ? { warnings: from.warnings } : {}),
    };
  }

  async updateDraft(mailboxUuid: string, draftUuid: string, changes: DraftChanges) {
    const payload = await this.loadDraft(mailboxUuid, draftUuid);
    if (changes.to !== undefined) payload.to = parseRecipients(changes.to);
    if (changes.subject !== undefined) payload.subject = changes.subject;
    let signature: Awaited<ReturnType<MailClient["buildBody"]>>["signature"] | undefined;
    if (changes.body !== undefined) {
      const mailbox = await this.resolveMailbox(mailboxUuid);
      const body = await this.buildBody(mailbox, changes.body, payload.from.email, payload.in_reply_to !== null, changes.signature ?? true);
      payload.body = body.html;
      signature = body.signature;
    }
    if (changes.cc !== undefined) payload.cc = parseRecipients(changes.cc);
    if (changes.bcc !== undefined) payload.bcc = parseRecipients(changes.bcc);
    if (changes.attachments?.length) {
      for (const attachment of changes.attachments) {
        payload.attachments.push(await this.uploadAttachment(mailboxUuid, attachment));
      }
    }
    payload.action = "save";
    payload.uuid = draftUuid;
    payload.resource = `/api/mail/${mailboxUuid}/draft/${draftUuid}`;

    const data = await this.apiRequest(`/mail/${encodeURIComponent(mailboxUuid)}/draft/${encodeURIComponent(draftUuid)}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    payload.uid = (isRecord(data) ? str(data.uid) : undefined) ?? payload.uid;
    this.rememberDraft(draftUuid, payload);

    return {
      draft_uuid: draftUuid,
      uid: payload.uid,
      subject: payload.subject,
      to: payload.to?.map((r) => r.email).join(", ") ?? "",
      cc: payload.cc?.map((r) => r.email).join(", ") ?? "",
      bcc: payload.bcc?.map((r) => r.email).join(", ") ?? "",
      attachments: payload.attachments.length,
      ...(signature ? { signature } : {}),
    };
  }

  async sendDraft(mailboxUuid: string, draftUuid: string, delaySeconds: number): Promise<unknown> {
    const payload = await this.loadDraft(mailboxUuid, draftUuid);
    payload.action = "send";
    payload.delay = delaySeconds;
    payload.uuid = draftUuid;
    payload.resource = `/api/mail/${mailboxUuid}/draft/${draftUuid}`;
    const data = await this.apiRequest(`/mail/${encodeURIComponent(mailboxUuid)}/draft/${encodeURIComponent(draftUuid)}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    this.draftsCache.delete(draftUuid);
    return data;
  }

  /**
   * The draft as it is stored at Infomaniak right now, never the copy cached
   * by this process: a draft may have been edited in kMail since it was
   * saved here. Throws MailApiError with status 404 when it no longer exists.
   */
  async fetchDraft(mailboxUuid: string, draftUuid: string): Promise<FetchedDraft> {
    let data: unknown;
    try {
      data = await this.apiRequest(`/mail/${encodeURIComponent(mailboxUuid)}/draft/${encodeURIComponent(draftUuid)}`);
    } catch (error) {
      // Only "draft not found" for this request means the draft is gone; a 404 of a later lookup does not.
      if (error instanceof MailApiError && error.draftNotFound) throw new DraftGoneError(draftUuid);
      throw error;
    }
    // The API returns no sender, only identity_id. A draft without one is sent from the mailbox's
    // default identity (the API ignores the name given here); an identity that cannot be found is not guessed.
    const noIdentity = isRecord(data) && (data.identity_id === null || data.identity_id === undefined);
    const sender = noIdentity
      ? { name: "", email: (await this.resolveMailbox(mailboxUuid)).email }
      : await this.draftSender(mailboxUuid, data);
    const payload = draftPayloadFromApi(data, draftUuid, sender);
    if (!payload) throw new Error(`Draft ${draftUuid} could not be read safely, so it is not sent.`);
    if (isRecord(data)) {
      // The send payload is rebuilt from the fields above. Parts it cannot carry would be lost silently.
      const quote = typeof data.quote === "string" ? data.quote.trim() : "";
      if (quote || data.forwarded_uid || data.encrypted === true) {
        throw new Error(`Draft ${draftUuid} has a quoted, forwarded or encrypted part this server cannot send faithfully; send it from kMail.`);
      }
      // kMail sends a scheduled draft itself; queueing it as well would send it twice.
      // (`schedule_date` is the field the live draft GET returns; null when not scheduled.)
      if (data.schedule_date) {
        throw new Error(`Draft ${draftUuid} is already scheduled in kMail (${String(data.schedule_date)}); cancel that schedule first.`);
      }
    }
    const emails = (list: Recipient[] | null) => (list ?? []).map((r) => r.email.trim().toLowerCase());
    const raw = isRecord(data) && Array.isArray(data.attachments) ? data.attachments : [];
    const attachments = raw.map((att: unknown, i: number) => {
      if (isRecord(att) && typeof att.name === "string") return `${att.name}|${num(att.size) ?? ""}`;
      return payload.attachments[i] ?? "";
    });
    return {
      snapshot: {
        to: emails(payload.to),
        cc: emails(payload.cc),
        bcc: emails(payload.bcc),
        subject: payload.subject,
        text: payload.mime_type === "text/plain" ? payload.body.trim() : htmlToText(payload.body),
        attachments,
        inReplyTo: payload.in_reply_to,
        from: `${payload.from.email.trim().toLowerCase()}#${payload.identity_id ?? ""}`,
        replyTo: payload.reply_to.email.trim().toLowerCase(),
        links: [...payload.body.matchAll(/\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)].map((m) => m[1] ?? m[2] ?? m[3] ?? ""),
      },
      payload,
    };
  }

  /** Send a draft exactly as fetchDraft returned it. */
  async sendFetchedDraft(mailboxUuid: string, draftUuid: string, fetched: FetchedDraft): Promise<unknown> {
    const payload = { ...(fetched.payload as DraftPayload) };
    payload.action = "send";
    payload.delay = 0;
    payload.uuid = draftUuid;
    payload.resource = `/api/mail/${mailboxUuid}/draft/${draftUuid}`;
    const data = await this.apiRequest(`/mail/${encodeURIComponent(mailboxUuid)}/draft/${encodeURIComponent(draftUuid)}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    this.draftsCache.delete(draftUuid);
    return data;
  }

  async deleteDraft(mailboxUuid: string, draftUuid: string): Promise<{ deleted: string }> {
    await this.apiRequest(`/mail/${encodeURIComponent(mailboxUuid)}/draft/${encodeURIComponent(draftUuid)}`, {
      method: "DELETE",
    });
    this.draftsCache.delete(draftUuid);
    return { deleted: draftUuid };
  }

  // ---- Message state -------------------------------------------------------

  async markEmails(mailboxUuid: string, folderId: string, messageIds: string[], seen: boolean) {
    const uids = formatUids(messageIds, folderId);
    await this.apiRequest(`/mail/${encodeURIComponent(mailboxUuid)}/message/${seen ? "seen" : "unseen"}`, {
      method: "POST",
      body: JSON.stringify({ uids }),
    });
    return { result: "success", marked: uids.length, seen };
  }

  async flagEmails(mailboxUuid: string, folderId: string, messageIds: string[], flagged: boolean) {
    const uids = formatUids(messageIds, folderId);
    await this.apiRequest(`/mail/${encodeURIComponent(mailboxUuid)}/message/${flagged ? "star" : "unstar"}`, {
      method: "POST",
      body: JSON.stringify({ uids }),
    });
    return { result: "success", flagged, count: uids.length };
  }

  async moveEmails(mailboxUuid: string, messageIds: string[], fromFolderId: string, toFolderId: string) {
    const uids = formatUids(messageIds, fromFolderId);
    await this.apiRequest(`/mail/${encodeURIComponent(mailboxUuid)}/message/move`, {
      method: "POST",
      body: JSON.stringify({ uids, to: toFolderId, move_reactions: false }),
    });
    return { result: "success", moved: uids.length, to: toFolderId };
  }
}
