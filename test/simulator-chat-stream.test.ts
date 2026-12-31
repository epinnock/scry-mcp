import { describe, expect, it, vi } from "vitest";
import { withChatStreams } from "../src/simulator/chat-stream";

function fixture(transport: "sse" | "streamable-http", enabled = "1", stream = true) {
  const close = vi.fn(async (_tag: string) => {});
  const idFromName = vi.fn((id: string) => id);
  const waitUntil = vi.fn();
  const env = {
    SIMULATOR_TOOLS_ENABLED: "1", SIMULATOR_CHAT_TOOLS_ENABLED: enabled,
    MCP_OBJECT: {
      idFromName, newUniqueId: () => "new-session", get: () => ({ closeChatStream: close }),
    },
  } as unknown as Env;
  const ctx = { waitUntil } as unknown as ExecutionContext;
  const received: Request[] = [];
  const wrapped = withChatStreams({
    fetch(request: Request) {
      received.push(request);
      return new Response("ok", { headers: { "content-type": stream ? "text/event-stream" : "application/json" } });
    },
  }, transport);
  return {
    received, close, waitUntil, idFromName,
    async send(method: string, id?: string, query = "") {
      const controller = new AbortController();
      const req = new Request("https://example.test/" + (transport === "sse" ? "sse" : "mcp") + query, {
        method, signal: controller.signal, headers: id ? { "mcp-session-id": id } : {},
        body: method === "POST" ? "unchanged" : undefined,
      });
      await (await wrapped.fetch(req, env, ctx)).text();
      return { controller, req, forwarded: received.at(-1)! };
    },
  };
}

describe("hosted chat response streams", () => {
  it("assigns an independent internal tag to each POST and retires just the closed response", async () => {
    const f = fixture("streamable-http");
    const first = await f.send("POST", "one", "?_pk=caller&visible=untouched");
    const second = await f.send("POST", "one");
    const firstUrl = new URL(first.forwarded.url);
    const tag = firstUrl.searchParams.get("_pk");
    expect(tag).toMatch(/^[0-9a-f-]{36}$/);
    expect(firstUrl.searchParams.getAll("_pk")).toEqual([tag]);
    expect(firstUrl.searchParams.get("visible")).toBe("untouched");
    expect(new URL(second.forwarded.url).searchParams.get("_pk")).not.toBe(tag);
    expect(await first.forwarded.text()).toBe("unchanged");
    expect(f.close).not.toHaveBeenCalled();
    first.controller.abort();
    expect(f.idFromName).toHaveBeenCalledWith("streamable-http:one");
    expect(f.close.mock.calls).toEqual([[tag]]);
    expect(f.waitUntil).toHaveBeenCalledOnce();
    second.controller.abort();
    expect(f.close).toHaveBeenCalledTimes(2);
  });

  it.each([["", "new-session"], ["?sessionId=existing", "existing"]])("uses the correct SSE session for %s", async (query, id) => {
    const f = fixture("sse");
    const { controller, forwarded } = await f.send("GET", undefined, query);
    const url = new URL(forwarded.url);
    expect(url.searchParams.get("sessionId")).toBe(id);
    controller.abort();
    expect(f.idFromName).toHaveBeenCalledWith("sse:" + id);
    expect(f.close.mock.calls).toEqual([[url.searchParams.get("_pk")]]);
  });

  it("leaves regular requests alone when chat is off or no stream session is involved", async () => {
    for (const [f, method, id] of [
      [fixture("streamable-http", "0"), "POST", "one"],
      [fixture("streamable-http"), "POST", undefined],
      [fixture("streamable-http"), "GET", "one"],
      [fixture("sse"), "POST", "one"],
    ] as const) {
      const { req, controller, forwarded } = await f.send(method, id);
      expect(forwarded).toBe(req);
      controller.abort();
      expect(f.close).not.toHaveBeenCalled();
    }
    const f = fixture("streamable-http", "1", false);
    (await f.send("POST", "one")).controller.abort();
    expect(f.close).not.toHaveBeenCalled();
  });
});
