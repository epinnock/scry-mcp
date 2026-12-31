/**
 * An MCP session is usable only by the signed-in user who opened it.
 * Real Worker entry: tokens are issued by OAuthProvider (register, completeAuthorization, /token).
 * Run with vitest.session.config.ts (part of `npm test`).
 */
import { describe, it, expect, beforeAll } from "vitest";
import { SELF, env, createExecutionContext } from "cloudflare:test";
import { getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { ScryMCP } from "../src/mcp";

const ORIGIN = "https://mcp.test";
const REDIRECT = "https://client.test/cb";
const options = {
  apiHandlers: { "/mcp": { fetch: () => new Response() } },
  defaultHandler: { fetch: () => new Response() },
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
};
const propsFor = (uid: string) => ({ firebaseUid: uid, email: `${uid}@example.test`, displayName: uid, emailVerified: true });

type Grant = { access: string; refresh: () => Promise<string> };

async function signIn(uid: string): Promise<Grant> {
  const reg = await SELF.fetch(`${ORIGIN}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = "v".repeat(64);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(hash))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const { redirectTo } = await getOAuthApi(options as never, env as never).completeAuthorization({
    request: { responseType: "code", clientId: client_id, redirectUri: REDIRECT, scope: [], state: "s", codeChallenge: challenge, codeChallengeMethod: "S256" },
    userId: uid,
    metadata: {},
    scope: [],
    props: propsFor(uid),
  });
  const token = async (form: Record<string, string>) => {
    const res = await SELF.fetch(`${ORIGIN}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id, ...form }).toString(),
    });
    return (await res.json()) as { access_token: string; refresh_token: string };
  };
  const first = await token({ grant_type: "authorization_code", code: new URL(redirectTo).searchParams.get("code")!, redirect_uri: REDIRECT, code_verifier: verifier });
  return {
    access: first.access_token,
    refresh: async () => (await token({ grant_type: "refresh_token", refresh_token: first.refresh_token })).access_token,
  };
}

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
const whoami = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "whoami", arguments: {} } });
const uidIn = (text: string | null) => /\\"uid\\": \\"([a-z0-9-]+)\\"/.exec(text ?? "")?.[1] ?? null;

function headers(token: string, extra: Record<string, string> = {}) {
  return { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...extra };
}
function post(path: string, token: string, body: unknown, extra: Record<string, string> = {}) {
  return SELF.fetch(`${ORIGIN}${path}`, { method: "POST", headers: headers(token, extra), body: JSON.stringify(body) });
}

/** The first SSE event of an answer (the local runtime does not always end a /mcp stream). */
async function firstEvent(res: Response): Promise<string> {
  if (!res.headers.get("content-type")?.includes("event-stream") || !res.body) return res.text();
  const reader = res.body.getReader();
  let text = "";
  while (!text.includes("\n\n")) {
    const got = await Promise.race([reader.read(), new Promise<null>(r => setTimeout(() => r(null), 4000))]);
    if (!got || got.done) break;
    text += new TextDecoder().decode(got.value);
  }
  reader.cancel().catch(() => {});
  return text;
}

/** whoami over /mcp: [status, the user the server answered as]. */
async function mcpWhoami(token: string, sid: string, id: number, path = "/mcp"): Promise<[number, string | null]> {
  const res = await post(path, token, whoami(id), { "mcp-session-id": sid });
  return [res.status, uidIn(await firstEvent(res))];
}
async function mcpOpen(token: string): Promise<string> {
  const res = await post("/mcp", token, init);
  const sid = res.headers.get("mcp-session-id")!;
  await firstEvent(res);
  return sid;
}

/** An SSE stream; `next` resolves with the next chunk, or null if nothing arrives in time. */
async function sseStream(res: Response) {
  if (res.status !== 200) return { status: res.status, path: "", sid: "", next: async () => null as string | null, close: async () => {} };
  const reader = res.body!.getReader();
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  const next = async (ms = 1500): Promise<string | null> => {
    pending ??= reader.read();
    const got = await Promise.race([pending, new Promise<null>(r => setTimeout(() => r(null), ms))]);
    if (!got) return null;
    pending = null;
    return got.done ? null : new TextDecoder().decode(got.value);
  };
  const path = /data: (\S+)/.exec((await next()) ?? "")?.[1] ?? "";
  const sid = new URL(path, ORIGIN).searchParams.get("sessionId") ?? "";
  return { status: res.status, path, sid, next, close: () => reader.cancel().catch(() => {}) };
}
async function sseGet(token: string, query = "", path = "/sse") {
  return sseStream(await SELF.fetch(`${ORIGIN}${path}${query}`, { headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" } }));
}
/** A stream that has been initialized and is ready for tool calls. */
async function sseOpen(token: string) {
  const stream = await sseGet(token);
  await (await post(stream.path, token, init)).text();
  await stream.next();
  return stream;
}

describe("simulator tools are in the first tools/list only for allowed accounts", () => {
  function expectSimulatorTools(text: string, expectedOther: number) {
    const names = Array.from(text.matchAll(/"name":"(simulator_[a-z_]+)"/g), match => match[1]);
    const chat = names.filter(name => name.startsWith("simulator_chat_"));
    expect(names.length - chat.length).toBe(expectedOther);
    const enabled = expectedOther > 0 && env.SIMULATOR_CHAT_TOOLS_ENABLED === "1";
    expect(chat.sort()).toEqual(enabled
      ? ["simulator_chat_connect", "simulator_chat_disconnect", "simulator_chat_listen", "simulator_chat_reply"]
      : []);
  }

  it.each([["allowed-1", 22], ["other-1", 0]])("%s sees %i non-chat simulator tools and the permitted chat tools over /mcp", async (uid, expected) => {
    const { access } = await signIn(uid);
    const sid = await mcpOpen(access);
    const res = await post("/mcp", access, { jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-session-id": sid });
    const text = await firstEvent(res);
    expect(text).toContain('"whoami"');
    expectSimulatorTools(text, expected);
  });

  it.each([["allowed-2", 22], ["other-2", 0]])("%s sees %i non-chat simulator tools and the permitted chat tools over /sse", async (uid, expected) => {
    const { access } = await signIn(uid);
    const stream = await sseOpen(access);
    await (await post(stream.path, access, { jsonrpc: "2.0", id: 2, method: "tools/list" })).text();
    // A long answer arrives in several chunks.
    let text = "";
    while (!text.includes("\n\n")) {
      const chunk = await stream.next(5000);
      if (chunk === null) break;
      text += chunk;
    }
    await stream.close();
    expect(text).toContain('"whoami"');
    expectSimulatorTools(text, expected);
  });
});

describe("MCP session ownership", { timeout: 30_000 }, () => {
  let owner: Grant;
  let other: Grant;
  beforeAll(async () => {
    owner = await signIn("owner-1");
    other = await signIn("other-1");
  });

  describe("/mcp", () => {
    it("answers only the user who opened the session", async () => {
      const sid = await mcpOpen(owner.access);
      expect(await mcpWhoami(owner.access, sid, 2)).toEqual([200, "owner-1"]);
      expect(await mcpWhoami(other.access, sid, 3)).toEqual([404, null]);
      expect(await mcpWhoami(owner.access, sid, 4)).toEqual([200, "owner-1"]);
    });

    it("keeps working for the owner with a refreshed token", async () => {
      const sid = await mcpOpen(owner.access);
      const fresh = await owner.refresh();
      expect(fresh).not.toBe(owner.access);
      expect(await mcpWhoami(fresh, sid, 2)).toEqual([200, "owner-1"]);
    });

    it.each(["GET", "DELETE", "PUT"])("%s with another user's session is not found", async method => {
      const sid = await mcpOpen(owner.access);
      const send = (token: string) => SELF.fetch(`${ORIGIN}/mcp`, { method, headers: headers(token, { "mcp-session-id": sid }) });
      expect((await send(other.access)).status).toBe(404);
      expect((await send(owner.access)).status).toBe(405); // the transport's own answer
    });

    it("applies to every spelling of the request the transport accepts", async () => {
      const sid = await mcpOpen(owner.access);
      // Header name in another case.
      expect((await post("/mcp", other.access, whoami(2), { "Mcp-Session-ID": sid })).status).toBe(404);
      // Extra or repeated query parameters are ignored; the header still decides.
      expect((await mcpWhoami(other.access, sid, 3, "/mcp?sessionId=x&sessionId=y"))[0]).toBe(404);
      // A repeated header is read as one joined value, which names no session.
      const twice = new Headers(headers(other.access));
      twice.append("mcp-session-id", sid);
      twice.append("mcp-session-id", sid);
      expect((await SELF.fetch(`${ORIGIN}/mcp`, { method: "POST", headers: twice, body: JSON.stringify(whoami(4)) })).status).toBe(404);
      // Other paths under the prefix never reach a session.
      for (const path of ["/mcp/", "/mcp/message", "/MCP", "/Mcp"]) {
        const [status, uid] = await mcpWhoami(other.access, sid, 5, path);
        expect([path, status === 200, uid]).toEqual([path, false, null]);
      }
      // The session id is not taken from the query.
      const byQuery = await post(`/mcp?sessionId=${sid}&mcp-session-id=${sid}`, other.access, whoami(6));
      expect(byQuery.status).toBe(400);
    });

    it("treats an id in another letter case as a different session", async () => {
      const sid = await mcpOpen(owner.access);
      expect((await mcpWhoami(other.access, sid.toUpperCase(), 2))[0]).toBe(404);
      expect((await mcpWhoami(owner.access, sid.toUpperCase(), 3))[0]).toBe(404);
    });

    it("keeps working for a session opened before this check existed", async () => {
      // The transport handler on its own is what the Worker mounted before.
      const ctx = createExecutionContext() as ExecutionContext & { props?: unknown };
      ctx.props = propsFor("owner-1");
      const request = new Request(`${ORIGIN}/mcp`, { method: "POST", headers: headers("unused"), body: JSON.stringify(init) });
      const res = await ScryMCP.serve("/mcp").fetch(request, env as never, ctx);
      const sid = res.headers.get("mcp-session-id")!;
      await firstEvent(res);
      expect(await mcpWhoami(owner.access, sid, 2)).toEqual([200, "owner-1"]);
      expect(await mcpWhoami(other.access, sid, 3)).toEqual([404, null]);
    });
  });

  describe("/sse", () => {
    it("accepts messages only from the user who opened the stream", async () => {
      const stream = await sseOpen(owner.access);
      expect((await post(stream.path, other.access, whoami(2))).status).toBe(404);
      expect(await stream.next()).toBeNull();
      await stream.close();
    });

    it("does not let another user join a session by id", async () => {
      const stream = await sseOpen(owner.access);
      expect((await sseGet(other.access, `?sessionId=${stream.sid}`)).status).toBe(404);
      await (await post(stream.path, owner.access, whoami(2))).text();
      expect(uidIn(await stream.next())).toBe("owner-1");
      await stream.close();
      await new Promise(r => setTimeout(r, 500));
      expect((await sseGet(other.access, `?sessionId=${stream.sid}`)).status).toBe(404);
    });

    it("does not open a session under an id the caller chose", async () => {
      expect((await sseGet(other.access, "?sessionId=chosen-by-caller")).status).toBe(404);
    });

    it("keeps working for the owner with a refreshed token", async () => {
      const stream = await sseOpen(owner.access);
      const fresh = await owner.refresh();
      expect((await post(stream.path, fresh, whoami(2))).status).toBe(202);
      expect(uidIn(await stream.next())).toBe("owner-1");
      await stream.close();
      // Reconnecting, as clients do: a new stream with the new token.
      const again = await sseOpen(fresh);
      await (await post(again.path, fresh, whoami(3))).text();
      expect(uidIn(await again.next())).toBe("owner-1");
      await again.close();
    });

    it("applies to every spelling of the request the transport accepts", async () => {
      const stream = await sseOpen(owner.access);
      const { sid } = stream;
      const firstEncoded = "%" + sid.charCodeAt(0).toString(16) + sid.slice(1);
      for (const query of [`?sessionId=${sid}&sessionId=x`, `?session%49d=${sid}`, `?sessionId=${firstEncoded}`]) {
        expect([query, (await post(`/sse/message${query}`, other.access, whoami(2))).status]).toEqual([query, 404]);
        expect([query, (await sseGet(other.access, query)).status]).toEqual([query, 404]);
      }
      // A first value that names no session wins over a later real one.
      expect((await post(`/sse/message?sessionId=x&sessionId=${sid}`, other.access, whoami(3))).status).toBe(404);
      // Other paths under the prefix, and other parameter spellings, never reach the session.
      for (const path of [`/sse/message/?sessionId=${sid}`, `/sse/Message?sessionId=${sid}`, `/SSE/message?sessionId=${sid}`, `/sse/message?sessionid=${sid}`]) {
        expect([path, (await post(path, other.access, whoami(4))).status === 202]).toEqual([path, false]);
      }
      // The session id is not taken from a header.
      expect((await post("/sse/message", other.access, whoami(5), { "mcp-session-id": sid })).status).not.toBe(202);
      expect(await stream.next()).toBeNull();
      await stream.close();
    });

    it("keeps working for a session opened before this check existed", async () => {
      const ctx = createExecutionContext() as ExecutionContext & { props?: unknown };
      ctx.props = propsFor("owner-1");
      const request = new Request(`${ORIGIN}/sse`, { headers: { accept: "text/event-stream" } });
      const stream = await sseStream(await ScryMCP.serveSSE("/sse").fetch(request, env as never, ctx));
      await (await post(stream.path, owner.access, init)).text();
      await stream.next();
      expect((await post(stream.path, other.access, whoami(2))).status).toBe(404);
      await (await post(stream.path, owner.access, whoami(3))).text();
      expect(uidIn(await stream.next())).toBe("owner-1");
      await stream.close();
    });
  });
});
