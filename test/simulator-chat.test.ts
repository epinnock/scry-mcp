import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DashboardAgentClient } from "../src/issues/client";
import { ChatRequests } from "../src/simulator/chat-requests";
import { registerSimulatorTools } from "../src/simulator/tools";

// Public test fixtures, no outbound traffic. Exercise actual MCP schema validation and cancellation.
const project = "abcdefghij0123456789";
const other = "abcdefghij9876543210";
const host = "https://simulator.example.test";
const listener = "3".repeat(32);
const turn = "turn-in-test-12345";
const offer = { name: "Test", code: "ADEF0102", status: "pending", listener };
const sid = (i: number) => i.toString(16).padStart(32, "0") + "." + "b".repeat(64);
const ready = { protocolVersion: "2025-06-18", serverInfo: { name: "scry-simulator", version: "1" }, capabilities: { tools: {} } };
type Packet = { id?: string | number; method: string; params?: Record<string, any> };
type Seen = { packet: Packet; url: string; headers: Headers; signal?: AbortSignal | null; redirect?: string };
type Service = (request: Seen) => Response | Promise<Response> | undefined;
const response = (packet: Packet, result: object, session?: string) =>
  Response.json({ jsonrpc: "2.0", id: packet.id, result }, { headers: session ? { "mcp-session-id": session } : {} });
const json = (packet: Packet, body: unknown) =>
  response(packet, { content: [{ type: "text", text: JSON.stringify(body) }] });
const closed = new Set<() => Promise<void>>();
afterEach(async () => {
  for (const close of closed) await close();
  closed.clear();
  vi.restoreAllMocks();
});

function fixture() {
  const stored = new Map<string, string>();
  const state = { owner: "test-user", host, now: 1, access: true, minted: 0, initialized: 0, failPut: false };
  const seen: Seen[] = [], logs: unknown[] = [], cleanup: Promise<void>[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const packet: Packet = JSON.parse(String(init?.body));
    const s = { packet, headers: new Headers(init?.headers), signal: init?.signal, url: String(input), redirect: init?.redirect };
    seen.push(s);
    const override = callbacks.service?.(s);
    if (override) return override;
    if (packet.method === "initialize") return response(packet, ready, sid(++state.initialized));
    if (packet.method.startsWith("notifications/")) return new Response(null, { status: 202 });
    if (packet.params?.name === "chat_connect") return json(packet, offer);
    if (packet.params?.name === "chat_listen") return json(packet, { status: "timeout" });
    if (packet.params?.name === "chat_disconnect") return json(packet, { status: "disconnected" });
    return json(packet, { status: packet.params?.arguments?.progress ? "working" : "replied" });
  };
  const callbacks: { service?: Service } = {};
  const dashboard = { async simulatorPass(id: string) {
    if (!state.access) return { ok: false, status: 403, body: { error: "read_only" } };
    return { ok: true, data: { pass: "test_pass_" + ++state.minted, expiresInS: 300, url: "https://dashboard.example.test/" + id, address: "https://other.example.test" } };
  } };
  const open = async (store = stored) => {
    const server = new McpServer({ name: "test", version: "1.0" });
    const socket = { readyState: WebSocket.OPEN } as WebSocket;
    registerSimulatorTools(server, {
      owner: () => state.owner, serviceUrl: () => state.host, checkRateLimit: () => true,
      dashboard: () => dashboard as unknown as DashboardAgentClient, now: () => state.now,
      fetchImpl: fetchImpl as typeof fetch, log: (tool, info) => logs.push({ tool, info }),
      chat: {
        requests: new ChatRequests(() => socket),
        waitUntil: done => cleanup.push(done),
        storage: {
          get: async (key: string) => store.get(key),
          put: async (key: string, value: string) => {
            if (state.failPut) throw new Error("storage unavailable");
            store.set(key, value);
          },
        } as unknown as DurableObjectStorage,
      },
    });
    const client = new Client({ name: "test", version: "1.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    closed.add(async () => { await client.close(); await server.close(); });
    return async (tool: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>, signal?: AbortSignal) => {
      const input = { project_id: project, ...(tool === "connect" ? { name: "Test" } : { listener }), ...args };
      const reply = await client.callTool({ name: "simulator_chat_" + tool, arguments: input, _meta: meta }, undefined, { signal });
      const text = (reply.content as { text: string }[])[0].text;
      return { error: reply.isError, data: JSON.parse(text), code: reply._meta?.error };
    };
  };
  return { open, state, seen, stored, callbacks, logs, cleanup };
}

describe("hosted chat transport", () => {
  it("initializes only on opt-in and sends no project id, routing header or unrelated metadata in arguments", async () => {
    const f = fixture();
    const call = await f.open();
    expect((await call("listen")).error).toBe(true);
    expect(f.seen).toHaveLength(0);
    const meta = { threadId: "client-thread", trace: "do not forward", sessionId: "other", model: "private" };
    expect((await call("connect", { session: "untrusted", context: "not forwarded" }, meta)).data).toEqual(offer);
    expect(f.seen.map(s => s.packet.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    const [init, notify, connect] = f.seen;
    expect(init.packet.params?.protocolVersion).toBe(ready.protocolVersion);
    expect(init.headers.has("mcp-session-id")).toBe(false);
    expect(notify.headers.get("mcp-session-id")).toBe(sid(1));
    expect(notify.packet.id).toBeUndefined();
    expect(connect.packet.params).toEqual({ name: "chat_connect", arguments: { name: "Test" }, _meta: { threadId: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    for (const request of f.seen) {
      expect(request.url).toBe(host + "/mcp/" + project);
      expect(request.redirect).toBe("manual");
      expect(request.headers.get("authorization")).toBe("Bearer test_pass_1");
      expect(request.headers.get("x-scry-simulator-chat")).toBe("1");
    }
    expect(Array.from(f.stored.values())).toEqual([sid(1)]);
    expect(JSON.stringify([...f.stored])).not.toContain(project);
    expect(JSON.stringify([...f.stored])).not.toContain(listener);
    expect(JSON.stringify(f.seen)).not.toMatch(/client-thread|do not forward|untrusted|not forwarded/);
  });

  it("retains only the signed transport across hibernation and refreshes passes without changing the approved conversation", async () => {
    const f = fixture();
    await (await f.open())("connect");
    const call = await f.open();
    expect((await call("listen", { wait_s: 1 })).data).toEqual({ status: "timeout" });
    f.state.now += 301_000;
    await call("listen");
    expect(f.state.initialized).toBe(1);
    expect(f.state.minted).toBe(3);
    expect(f.seen.at(-1)?.headers.get("authorization")).toBe("Bearer test_pass_3");
    expect(f.seen.at(-1)?.headers.get("mcp-session-id")).toBe(sid(1));
    expect(f.seen.at(-1)?.packet.params).toEqual({ name: "chat_listen", arguments: { listener } });
  });

  it("isolates sessions, users, service origins and projects and never pairs implicitly when a route is missing", async () => {
    const f = fixture();
    const call = await f.open();
    await call("connect");
    const fresh = await f.open(new Map());
    expect((await fresh("reply", { text: "no", turn })).error).toBe(true);
    expect((await call("connect", { project_id: other, listener })).error).toBe(true);
    expect((await call("listen", { project_id: other })).error).toBe(true);
    f.state.owner = "another-user";
    expect((await call("listen")).error).toBe(true);
    f.state.owner = "test-user";
    f.state.host = "https://other.example.test";
    expect((await call("listen")).error).toBe(true);
    expect(f.seen).toHaveLength(3);
    f.state.host = host;
    await fresh("connect");
    await call("connect", { project_id: other });
    expect(f.state.initialized).toBe(3);
    expect(f.seen.at(-1)?.url).toBe(host + "/mcp/" + other);
    expect(f.seen.at(-1)?.headers.get("mcp-session-id")).toBe(sid(3));
    await call("listen");
    expect(f.seen.at(-1)?.headers.get("mcp-session-id")).toBe(sid(1));
  });

  it("keeps concurrent threads distinct on a shared transport, including the source metadata field", async () => {
    const f = fixture();
    const call = await f.open();
    await Promise.all([call("connect", {}, { threadId: "a" }), call("connect", {}, { threadId: "b" })]);
    await call("listen", {}, { sessionId: "a" });
    await call("listen", {}, { threadId: "a" });
    expect(f.state.initialized).toBe(1);
    const requests = f.seen.filter(s => s.packet.method === "tools/call");
    expect(new Set(requests.map(s => s.packet.id)).size).toBe(4);
    const threads = requests.map(s => s.packet.params?._meta.threadId);
    expect(new Set(threads).size).toBe(3);
    expect(threads.slice(0, 2)).toContain(threads[3]);
    expect(threads.slice(0, 2)).not.toContain(threads[2]);
    for (const threadId of ["", "   ", "a".repeat(257), 7, null]) {
      expect((await call("listen", {}, { threadId, sessionId: "a" })).error).toBe(true);
    }
    expect(f.seen).toHaveLength(6);
  });

  it("relays one turn with its attachment, progress, final answer and disconnect", async () => {
    const f = fixture();
    const call = await f.open();
    const message = { turn, text: "Question", attachments: [{ kind: "file", label: "index", text: "test text" }] };
    f.callbacks.service = ({ packet }) => packet.params?.name === "chat_listen" ? json(packet, { ...message, ignored: "private metadata" }) : undefined;
    await call("connect");
    expect((await call("listen", { wait_s: 45 })).data).toEqual(message);
    expect((await call("reply", { turn, text: "Working", progress: true })).data).toEqual({ status: "working" });
    expect((await call("reply", { turn, text: "Answer" })).data).toEqual({ status: "replied" });
    expect((await call("disconnect")).data).toEqual({ status: "disconnected" });
    expect(f.seen.at(-2)?.packet.params).toEqual({ name: "chat_reply", arguments: { turn, text: "Answer", listener } });
    expect(f.seen.at(-1)?.packet.params).toEqual({ name: "chat_disconnect", arguments: { listener } });
    expect(JSON.stringify(f.logs)).not.toMatch(/Question|Working|Answer|test text|33333|test_pass/);
  });

  it("cancels only the pending wait using its random request id and the same authenticated transport", async () => {
    const f = fixture();
    const call = await f.open();
    await call("connect");
    let started!: () => void, stopped!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const cancelled = new Promise<void>(resolve => { stopped = resolve; });
    f.callbacks.service = ({ packet, signal }) => {
      if (packet.method === "notifications/cancelled") stopped();
      if (packet.params?.name !== "chat_listen") return undefined;
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("left", "AbortError")), { once: true });
        started();
      });
    };
    const controller = new AbortController();
    const listen = call("listen", {}, undefined, controller.signal);
    await waiting;
    controller.abort();
    await expect(listen).rejects.toBeDefined();
    await cancelled;
    await Promise.all(f.cleanup);
    const request = f.seen.at(-2)!;
    const stop = f.seen.at(-1)!;
    expect(request.signal?.aborted).toBe(true);
    expect(stop.packet).toEqual({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: request.packet.id } });
    expect(stop.headers.get("mcp-session-id")).toBe(sid(1));
    expect(stop.headers.get("authorization")).toBe(request.headers.get("authorization"));
    expect(JSON.stringify(stop.packet)).not.toContain(listener);
  });

  it.each([403, 429])("does not send a cancellation after the service refuses a listen with %i", async status => {
    const f = fixture();
    const call = await f.open();
    await call("connect");
    const count = f.seen.length;
    f.callbacks.service = () => new Response("{}", { status });
    expect((await call("listen")).error).toBe(true);
    await Promise.all(f.cleanup);
    expect(f.seen.slice(count).map(s => s.packet.method)).toEqual(["tools/call"]);
  });

  it("withdraws an interrupted listen without repeating the call or forwarding the error", async () => {
    const f = fixture();
    const call = await f.open();
    await call("connect");
    const count = f.seen.length;
    f.callbacks.service = ({ packet }) => {
      if (packet.method === "tools/call") throw new TypeError("interrupted body");
      return new Response(null, { status: 202 });
    };
    const result = await call("listen");
    await Promise.all(f.cleanup);
    expect(result.error).toBe(true);
    expect(JSON.stringify(result)).not.toContain("interrupted body");
    expect(f.seen.slice(count).map(s => s.packet.method)).toEqual(["tools/call", "notifications/cancelled"]);
  });

  it("keeps the route during a pass rejection, retries a 401 once, and never replays an uncertain reply", async () => {
    const f = fixture();
    const call = await f.open();
    await call("connect");
    let first = true;
    f.callbacks.service = () => {
      if (!first) return undefined;
      first = false;
      return new Response("", { status: 401 });
    };
    expect((await call("listen")).data).toEqual({ status: "timeout" });
    expect(f.state.minted).toBe(2);
    expect(f.seen.at(-1)?.packet.id).toBe(f.seen.at(-2)?.packet.id);
    expect(f.seen.at(-1)?.headers.get("mcp-session-id")).toBe(sid(1));
    f.callbacks.service = () => { throw new Error("private error"); };
    const result = await call("reply", { turn, text: "private text" });
    expect(result.error).toBe(true);
    expect(result.data.retryable).toBe(false);
    expect(result.data.message).toMatch(/Studio/);
    expect(JSON.stringify(result)).not.toMatch(/private text|private error/);
    expect(f.seen.filter(s => s.packet.params?.name === "chat_reply")).toHaveLength(1);
  });

  it("requires access and durable storage before opening an offer", async () => {
    const f = fixture();
    const call = await f.open();
    f.state.access = false;
    expect((await call("connect")).data.error).toBe("READ_ONLY");
    expect(f.seen).toEqual([]);
    f.state.access = true;
    f.state.failPut = true;
    expect((await call("connect")).error).toBe(true);
    expect(f.seen.map(s => s.packet.method)).toEqual(["initialize", "notifications/initialized"]);
    f.state.failPut = false;
    expect((await call("connect")).data).toEqual(offer);
    f.state.access = false;
    f.state.now += 301_000;
    expect((await call("listen")).data.error).toBe("READ_ONLY");
    expect(f.seen.at(-1)?.packet.params?.name).toBe("chat_connect");
  });

  it.each([
    ["old service", ({ packet }: Seen) => response(packet, ready)],
    ["malformed session", ({ packet }: Seen) => response(packet, ready, "bad")],
    ["other response", () => response({ id: 7, method: "initialize" }, ready, sid(1))],
    ["redirect", () => new Response(null, { status: 302, headers: { location: "https://other.example.test" } })],
    ["missing result", () => Response.json({ method: "oops" })],
  ] as const)("stops at initialization on %s", async (_reason, handler) => {
    const f = fixture();
    f.callbacks.service = handler;
    const call = await f.open();
    expect((await call("connect")).error).toBe(true);
    expect(f.seen).toHaveLength(1);
    expect(f.stored.size).toBe(0);
  });

  it("says an interrupted wait kept its approval and may be listened to again", async () => {
    const f = fixture();
    const call = await f.open();
    await call("connect");
    f.callbacks.service = ({ packet }) => response(packet, {
      isError: true, _meta: { error: "interrupted" }, content: [{ type: "text", text: "upstream words" }],
    });
    const result = await call("listen");
    expect(result).toMatchObject({ error: true, code: "interrupted", data: { error: "SIMULATOR_ERROR", retryable: true, message: "The wait was interrupted. Your approval still stands. Call listen again." } });
  });

  it("returns a fixed failure for stopped turns, unknown errors and unexpected service content", async () => {
    const f = fixture();
    const call = await f.open();
    await call("connect");
    for (const error of ["stopped", "listener_required", "private_listener", "looks_like_a_secret", "constructor"]) {
      f.callbacks.service = ({ packet }) => response(packet, {
        isError: true, _meta: { error }, content: [{ type: "text", text: "upstream private diagnostic" }],
      });
      const result = await call("reply", { turn, text: "private body" });
      expect(result.error).toBe(true);
      expect(result.code).toBe(["stopped", "listener_required", "private_listener"].includes(error) ? error : "chat_error");
      expect(JSON.stringify(result)).not.toMatch(/diagnostic|private body|looks_like_a_secret|constructor/);
    }
    for (const body of [{ status: "replied" }, { turn, text: "private body" }, "private metadata"]) {
      f.callbacks.service = ({ packet }) => json(packet, body);
      const result = await call("listen");
      expect(result.error).toBe(true);
      expect(JSON.stringify(result)).not.toMatch(/private body|private metadata/);
    }
  });
});

describe("hosted response routing", () => {
  it("closing a socket aborts just its waits, and no pending result goes to a replacement", async () => {
    const first = { readyState: WebSocket.OPEN } as WebSocket, second = { readyState: WebSocket.OPEN } as WebSocket;
    const routes = new Map([["1", first], ["2", second], ["3", first]]);
    const active = new ChatRequests(id => routes.get(id) ?? null);
    const parent = new AbortController();
    let finish!: () => void;
    const paused = new Promise<void>(resolve => { finish = resolve; });
    const signals: AbortSignal[] = [];
    const response = async (signal: AbortSignal) => {
      signals.push(signal);
      await paused;
      return "private result";
    };
    const pending = [1, 2, 3].map(id => active.run(id, parent.signal, response));
    active.close(first);
    expect(signals.map(s => s.aborted)).toEqual([true, false, true]);
    finish();
    const results = await Promise.allSettled(pending);
    expect(results.map(s => s.status)).toEqual(["rejected", "fulfilled", "rejected"]);
    active.close(second);
    expect(signals[1].aborted).toBe(false);
  });

  it("drops the result on an in-flight response id change even before a close arrives", async () => {
    let socket = { readyState: WebSocket.OPEN } as WebSocket;
    const active = new ChatRequests(() => socket);
    const result = active.run("request", new AbortController().signal, async () => {
      socket = { readyState: WebSocket.OPEN } as WebSocket;
      return "private listener";
    });
    await expect(result).rejects.toMatchObject({ code: "DISCONNECTED" });
  });
});
