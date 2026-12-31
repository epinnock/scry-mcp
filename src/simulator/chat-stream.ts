/**
 * agents bridges each /mcp POST and each legacy /sse GET to a WebSocket. Cancelling the response
 * reader does not close that socket in the pinned SDK. Attach a fresh, server-chosen PartyServer tag
 * to the internal upgrade so a dropped response can release only its own waits. The tag is routing
 * data. OAuth and session ownership have already been checked before this adapter is reached.
 */
type Handler = { fetch(request: Request, env: never, ctx: never): Response | Promise<Response> };
type Session = { closeChatStream(tag: string): Promise<void> };

export function withChatStreams(handler: Handler, transport: "sse" | "streamable-http") {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext) {
      const serve = (r: Request) => handler.fetch(r, env as never, ctx as never);
      const sse = transport === "sse";
      if (env.SIMULATOR_TOOLS_ENABLED !== "1" || env.SIMULATOR_CHAT_TOOLS_ENABLED !== "1" ||
          request.method !== (sse ? "GET" : "POST")) return serve(request);
      const url = new URL(request.url);
      // A legacy GET creates its session here using the same namespace generator as agents. The SSE
      // message endpoint still carries the same sessionId. A sessionless POST can only initialize.
      const id = sse
        ? url.searchParams.get("sessionId") || env.MCP_OBJECT.newUniqueId().toString()
        : request.headers.get("mcp-session-id");
      if (!id) return serve(request);
      if (sse) url.searchParams.set("sessionId", id);
      const tag = crypto.randomUUID();
      url.searchParams.set("_pk", tag);
      const response = await serve(new Request(url.toString(), request));
      if (response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
        // The compatibility flag enable_request_signal lets this run even if the first event has not arrived.
        const disconnect = () => {
          const session = env.MCP_OBJECT.get(env.MCP_OBJECT.idFromName(`${transport}:${id}`)) as unknown as Session;
          ctx.waitUntil(session.closeChatStream(tag).catch(() => {}));
        };
        if (request.signal.aborted) disconnect();
        else request.signal.addEventListener("abort", disconnect, { once: true });
      }
      return response;
    },
  };
}
