/**
 * An MCP session belongs to the signed-in user who opened it.
 *
 * A request that names a session is matched to that user before the transport handles it. Any other
 * user, and a session that does not exist, get the same "Session not found" answer, so clients start
 * a new session. Each transport's session id is read exactly where and how the `agents` handler reads
 * it; keep the two in step when upgrading that package (test/session-owner.test.ts).
 */
type Handler = { fetch(request: Request, env: never, ctx: never): Response | Promise<Response> };
type SessionObject = { isSessionOwner(uid: string): Promise<boolean> };

export function ownedSessions(handler: Handler, transport: "streamable-http" | "sse") {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const sessionId =
        transport === "sse" ? new URL(request.url).searchParams.get("sessionId") : request.headers.get("mcp-session-id");
      if (sessionId && request.method !== "OPTIONS") {
        const uid = (ctx as ExecutionContext & { props?: { firebaseUid?: string } }).props?.firebaseUid;
        const namespace = (env as unknown as { MCP_OBJECT: DurableObjectNamespace }).MCP_OBJECT;
        // The Durable Object name the transport handler uses.
        const session = namespace.get(namespace.idFromName(`${transport}:${sessionId}`)) as unknown as SessionObject;
        if (!uid || !(await session.isSessionOwner(uid))) {
          return Response.json(
            { jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null },
            { status: 404, headers: { "Access-Control-Allow-Origin": "*" } },
          );
        }
      }
      return handler.fetch(request, env as never, ctx as never);
    },
  };
}
