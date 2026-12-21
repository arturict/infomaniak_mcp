import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, type ServerOptions } from "./server.js";
import { InfomaniakClient } from "./infomaniak-client.js";
import { MailClient } from "./mail-client.js";
import { policyFromEnv } from "./tool-policy.js";
import { MailQueue } from "./mail-queue.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mockFetch = vi.fn();

async function connect(options: ServerOptions, mailQueue: MailQueue | null = null) {
  const server = createMcpServer(
    {
      client: new InfomaniakClient({ token: "t", maxAttempts: 1 }),
      mailClient: new MailClient("t"),
      mailQueue,
    },
    options,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

beforeEach(() => {
  mockFetch.mockReset();
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MCP server with the default policy", () => {
  it("advertises read tools and hides writes and dangerous tools", async () => {
    const client = await connect({ policy: policyFromEnv({}) });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("infomaniak_mail_read_email");
    expect(names).toContain("infomaniak_kdrive_download_file");
    expect(names).not.toContain("infomaniak_renew_domain");
    expect(names).not.toContain("infomaniak_kdrive_upload_file");
  });

  it("refuses a hidden tool without calling the API", async () => {
    const client = await connect({ policy: policyFromEnv({}) });
    const result = await client.callTool({ name: "infomaniak_renew_domain", arguments: { domain: "example.com" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/refused/);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("mail queue tools", () => {
  const draft = {
    snapshot: {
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
    },
    payload: {},
  };

  it("queues, lists and cancels through the MCP tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mail-queue-server-"));
    try {
      const queue = new MailQueue({
        file: join(dir, "queue.json"),
        mail: {
          resolveMailbox: async () => ({ uuid: "mb", email: "artur@example.ch" }),
          fetchDraft: async () => draft,
          sendFetchedDraft: async () => ({}),
        },
        log: () => {},
      });
      const client = await connect({ policy: { ...policyFromEnv({}), mailQueue: true } }, queue);
      const text = (r: Awaited<ReturnType<typeof client.callTool>>) => (r.content as { text: string }[])[0].text;

      const sendAt = new Date(Date.now() + 3_600_000).toISOString();
      const added = await client.callTool({ name: "infomaniak_mail_queue_add", arguments: { draft_uuid: "d-1", send_at: sendAt } });
      expect(added.isError).toBeFalsy();
      const entry = JSON.parse(text(added));
      expect(entry).toMatchObject({ status: "queued", to: "kundin@example.ch", subject: "Hallo", send_at: sendAt });

      const listed = JSON.parse(text(await client.callTool({ name: "infomaniak_mail_queue_list", arguments: {} })));
      expect(listed.entries.map((e: { id: string }) => e.id)).toEqual([entry.id]);

      const bad = await client.callTool({ name: "infomaniak_mail_queue_add", arguments: { draft_uuid: "d-1", send_at: "2027-01-11T09:00:00" } });
      expect(bad.isError).toBe(true);

      const cancelled = JSON.parse(text(await client.callTool({ name: "infomaniak_mail_queue_cancel", arguments: { id: entry.id } })));
      expect(cancelled.status).toBe("cancelled");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hides the tools without the queue key and says so when no queue is configured", async () => {
    const plain = await connect({ policy: policyFromEnv({}) });
    expect((await plain.listTools()).tools.map((t) => t.name)).not.toContain("infomaniak_mail_queue_add");
    const refused = await plain.callTool({ name: "infomaniak_mail_queue_list", arguments: {} });
    expect(JSON.stringify(refused.content)).toMatch(/queue key/);

    const noQueue = await connect({ policy: { ...policyFromEnv({}), mailQueue: true } });
    const result = await noQueue.callTool({ name: "infomaniak_mail_queue_list", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/not configured/);
  });
});

describe("KDRIVE_ID default", () => {
  it("makes drive_id optional and fills it in", async () => {
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ result: "success", data: [] }) });
    const client = await connect({ policy: policyFromEnv({}), defaultDriveId: 99 });

    const listTool = (await client.listTools()).tools.find((t) => t.name === "infomaniak_list_kdrive_files");
    expect(listTool?.inputSchema.required ?? []).not.toContain("drive_id");

    const result = await client.callTool({ name: "infomaniak_list_kdrive_files", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(mockFetch.mock.calls[0][0]).toBe("https://api.infomaniak.com/3/drive/99/files/1/files");
  });
});
