/**
 * Tests for the HTTP transport against the real Express app and MCP server.
 */

import { describe, it, expect } from "vitest";
import request from "supertest";
import { createHttpApp, parseCorsOrigins, type HttpServerOptions, type SessionAccess } from "./http.js";
import { createMcpServer } from "../server.js";
import { InfomaniakClient } from "../infomaniak-client.js";
import { MailClient } from "../mail-client.js";
import { policyFromEnv } from "../tool-policy.js";

const TOKEN = "test-secret-token";
const ACCEPT = "application/json, text/event-stream";

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
};

const QUEUE_TOKEN = "test-queue-token";

function app(options: HttpServerOptions = { authToken: TOKEN }) {
  const createServer = (access: SessionAccess) =>
    createMcpServer(
      { client: new InfomaniakClient({ token: "t" }), mailClient: new MailClient("t") },
      { policy: { ...policyFromEnv({}), mailQueue: access.queue } },
    );
  return createHttpApp(createServer, options);
}

/** Open a session with a token and return its id and the listed tool names. */
async function listToolsAs(a: ReturnType<typeof app>, token: string) {
  const init = await request(a).post("/mcp").set("Authorization", `Bearer ${token}`).set("Accept", ACCEPT).send(initialize);
  const sessionId = init.headers["mcp-session-id"] as string;
  const list = await request(a)
    .post("/mcp")
    .set("Authorization", `Bearer ${token}`)
    .set("Accept", ACCEPT)
    .set("Mcp-Session-Id", sessionId)
    .send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  return { sessionId, status: init.status, names: sseJson(list.text).result?.tools?.map((t) => t.name) ?? [] };
}

/** Responses arrive as SSE; return the JSON of the first data line. */
function sseJson(text: string): { result?: { tools?: { name: string }[] } } {
  const line = text.split("\n").find((l) => l.startsWith("data: "));
  if (!line) throw new Error(`No SSE data in: ${text}`);
  return JSON.parse(line.slice(6));
}

describe("startup", () => {
  it("refuses to build without a token unless no-auth is explicitly allowed", () => {
    expect(() => app({})).toThrow(/MCP_AUTH_TOKEN/);
    expect(() => app({ allowNoAuth: true })).not.toThrow();
  });
});

describe("/health", () => {
  it("answers without authentication and reveals no configuration", async () => {
    const res = await request(app()).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });
});

describe("bearer authentication", () => {
  it("rejects /mcp without or with a wrong token", async () => {
    const a = app();
    expect((await request(a).post("/mcp").set("Accept", ACCEPT).send(initialize)).status).toBe(401);
    expect((await request(a).post("/mcp").set("Authorization", "Bearer nope").send(initialize)).status).toBe(401);
    expect((await request(a).get("/mcp")).status).toBe(401);
    expect((await request(a).delete("/mcp")).status).toBe(401);
  });

  it("no longer exposes a session listing", async () => {
    const res = await request(app()).get("/mcp/sessions").set("Authorization", `Bearer ${TOKEN}`);
    expect(res.status).not.toBe(200);
  });

  it("initializes and lists tools with the right token", async () => {
    const a = app();
    const init = await request(a)
      .post("/mcp")
      .set("Authorization", `Bearer ${TOKEN}`)
      .set("Accept", ACCEPT)
      .send(initialize);
    expect(init.status).toBe(200);
    const sessionId = init.headers["mcp-session-id"];
    expect(sessionId).toBeTruthy();

    await request(a)
      .post("/mcp")
      .set("Authorization", `Bearer ${TOKEN}`)
      .set("Accept", ACCEPT)
      .set("Mcp-Session-Id", sessionId)
      .send({ jsonrpc: "2.0", method: "notifications/initialized" });

    const list = await request(a)
      .post("/mcp")
      .set("Authorization", `Bearer ${TOKEN}`)
      .set("Accept", ACCEPT)
      .set("Mcp-Session-Id", sessionId)
      .send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(list.status).toBe(200);
    const names = sseJson(list.text).result?.tools?.map((t) => t.name) ?? [];
    expect(names).toContain("infomaniak_mail_list_emails");
    expect(names).not.toContain("infomaniak_renew_domain");
  });

  it("returns 404 for an unknown session", async () => {
    const res = await request(app())
      .post("/mcp")
      .set("Authorization", `Bearer ${TOKEN}`)
      .set("Accept", ACCEPT)
      .set("Mcp-Session-Id", "unknown")
      .send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(res.status).toBe(404);
  });
});

describe("queue key", () => {
  const options = { authToken: TOKEN, queueToken: QUEUE_TOKEN };

  it("gives the mail queue tools only to a session opened with the queue key", async () => {
    const a = app(options);
    const plain = await listToolsAs(a, TOKEN);
    const queue = await listToolsAs(a, QUEUE_TOKEN);
    expect(plain.status).toBe(200);
    expect(queue.status).toBe(200);
    expect(plain.names).toContain("infomaniak_mail_create_draft");
    expect(plain.names).not.toContain("infomaniak_mail_queue_add");
    expect(queue.names).toContain("infomaniak_mail_create_draft");
    expect(queue.names).toContain("infomaniak_mail_queue_add");
    expect(queue.names).toContain("infomaniak_mail_queue_cancel");
  });

  it("refuses a queue tool call from the common key", async () => {
    const a = app(options);
    const { sessionId } = await listToolsAs(a, TOKEN);
    const call = await request(a)
      .post("/mcp")
      .set("Authorization", `Bearer ${TOKEN}`)
      .set("Accept", ACCEPT)
      .set("Mcp-Session-Id", sessionId)
      .send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "infomaniak_mail_queue_add", arguments: { draft_uuid: "d", send_at: "2027-01-11T09:00:00+01:00" } } });
    expect(call.text).toMatch(/queue key/);
  });

  it("does not let the common key use a session opened with the queue key, or the reverse", async () => {
    const a = app(options);
    const queue = await listToolsAs(a, QUEUE_TOKEN);
    const plain = await listToolsAs(a, TOKEN);
    const list = (token: string, sessionId: string) =>
      request(a)
        .post("/mcp")
        .set("Authorization", `Bearer ${token}`)
        .set("Accept", ACCEPT)
        .set("Mcp-Session-Id", sessionId)
        .send({ jsonrpc: "2.0", id: 4, method: "tools/list" });
    expect((await list(TOKEN, queue.sessionId)).status).toBe(404);
    expect((await list(QUEUE_TOKEN, plain.sessionId)).status).toBe(404);
    expect((await request(a).delete("/mcp").set("Authorization", `Bearer ${TOKEN}`).set("Mcp-Session-Id", queue.sessionId)).status).toBe(404);
    expect((await list(QUEUE_TOKEN, queue.sessionId)).status).toBe(200);
  });

  it("works per request in stateless mode", async () => {
    const a = app({ ...options, stateless: true });
    const list = (token: string) =>
      request(a).post("/mcp").set("Authorization", `Bearer ${token}`).set("Accept", ACCEPT).send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = async (token: string) => sseJson((await list(token)).text).result?.tools?.map((t) => t.name) ?? [];
    expect(await names(TOKEN)).not.toContain("infomaniak_mail_queue_add");
    expect(await names(QUEUE_TOKEN)).toContain("infomaniak_mail_queue_add");
  });

  it("must differ from the common key and needs authentication", () => {
    expect(() => app({ authToken: TOKEN, queueToken: TOKEN })).toThrow(/must differ/);
    expect(() => app({ allowNoAuth: true, queueToken: QUEUE_TOKEN })).toThrow(/needs MCP_AUTH_TOKEN/);
  });

  it("still rejects an unknown token", async () => {
    const res = await request(app(options)).post("/mcp").set("Authorization", "Bearer nope").set("Accept", ACCEPT).send(initialize);
    expect(res.status).toBe(401);
  });
});

describe("CORS", () => {
  it("sends no CORS headers by default", async () => {
    const res = await request(app()).options("/mcp").set("Origin", "https://app.example.com");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("answers preflights for configured origins without requiring the token", async () => {
    const res = await request(app({ authToken: TOKEN, corsOrigins: ["https://app.example.com"] }))
      .options("/mcp")
      .set("Origin", "https://app.example.com")
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "authorization,content-type");
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("https://app.example.com");
    expect(res.headers["access-control-allow-headers"]).toMatch(/Authorization/);
  });

  it("parses MCP_CORS_ORIGINS", () => {
    expect(parseCorsOrigins(undefined)).toEqual([]);
    expect(parseCorsOrigins(" https://a.example.com, ,https://b.example.com")).toEqual([
      "https://a.example.com",
      "https://b.example.com",
    ]);
  });
});

describe("stateless mode", () => {
  it("serves tools/list without a session", async () => {
    const res = await request(app({ authToken: TOKEN, stateless: true }))
      .post("/mcp")
      .set("Authorization", `Bearer ${TOKEN}`)
      .set("Accept", ACCEPT)
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).toBe(200);
    expect(sseJson(res.text).result?.tools?.length).toBeGreaterThan(0);
  });
});
