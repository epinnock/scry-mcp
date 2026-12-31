/**
 * The two network hops behind the browser simulator tools (feature simulator-mcp, contract sections 2 and 3):
 *
 * 1. Dashboard: `/api/agent/simulator/*` with the signed X-Scry-Caller. It lists and creates projects and mints a
 *    pass for one project. Only the dashboard mints passes.
 * 2. Simulator service: `POST <SIMULATOR_URL>/mcp/<project id>` (JSON-RPC `tools/call`) with that pass.
 *
 * Rules:
 * - A pass lives only in this object's memory, keyed by user and project, until 60 s before it expires.
 * - It is sent only to the host in `SIMULATOR_URL`, over https, and redirects are never followed. An `address` in the
 *   dashboard's answer is not used.
 * - A call is sent a second time only after an HTTP 401 (which means it did not run). A timeout, a dropped
 *   connection or a 5xx is reported, never repeated: the call may have run.
 * - No error message carries a pass, an argument, a file path or screen text.
 */
import type { ApiResult, DashboardAgentClient } from "../issues/client";
import { readBodyCapped } from "../stock/body";
import { cleanName, type Workspace } from "./format";

/** The simulator service's project id shape; anything else never reaches a URL. */
const PROJECT_ID = /^[a-z0-9]{20}$/;

/** The whole tool call, both hops and the retry. MCP clients commonly give up at 60 s. */
export const CALL_DEADLINE_MS = 58_000;
/** Listing projects and minting a pass. */
const DASHBOARD_TIMEOUT_MS = 15_000;
/** Creating a project makes files in the service and a record in the dashboard. */
const CREATE_TIMEOUT_MS = 30_000;
const PASS_REFRESH_MARGIN_MS = 60_000;
const PASS_MAX_LIFE_S = 300;
/** A screenshot is at most 6e6 base64 characters; a file at most 1 MB of text. */
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_CHARS = 6_000_000;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** A refusal or failure, with words for the agent. `code` is a fixed word, safe for logs. */
export class SimulatorError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly detail: Record<string, unknown> = {},
    readonly status?: number,
  ) {
    super(message);
    this.name = "SimulatorError";
  }
}

export type SimulatorContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: "image/png" };
export interface SimulatorAnswer {
  isError: boolean;
  content: SimulatorContent[];
  /** The service's stable word for a failure (or for "nothing was drawn"); "" when it sends none. */
  code: string;
  /** The person's link to this project. */
  url: string;
}

interface Pass {
  pass: string;
  url: string;
  name: string;
  refreshAtMs: number;
}

const CHAT_PROTOCOL = "2025-06-18";
export const CHAT_SESSION = /^[0-9a-f]{32}\.[0-9a-f]{64}$/;
interface ChatRoute {
  deadline: number;
  session?: string;
  threadId?: string;
  waitUntil?: (done: Promise<void>) => void;
}
interface CallOptions {
  changes: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
  chat?: ChatRoute;
}
interface Packet {
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}
interface WireAnswer {
  message: Record<string, unknown>;
  pass: Pass;
  session?: string | null;
}
function uncertainty(opts: CallOptions): string {
  if (!opts.changes) return "";
  return opts.chat ? " Check the conversation in Studio before trying again. Do not repeat the message." : UNSURE;
}

export interface SimulatorClientOptions {
  /** A dashboard client with this request timeout, or null when the dashboard address or secret is missing. */
  dashboard: (timeoutMs: number) => DashboardAgentClient | null;
  /** The signed-in user's id; passes are kept per user. */
  owner: () => string | undefined;
  /** The `SIMULATOR_URL` var. */
  serviceUrl: () => string | undefined;
  requestId?: () => string | undefined;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

export const UNSURE = " It may or may not have happened: check with simulator_read_file or simulator_read_screen before doing it again.";
const MISCONFIGURED = "The Scry MCP server is not set up for the browser simulator. Ask the operator.";
const BAD_ANSWER = "Scry sent an answer this connector doesn't understand.";
const UNREACHABLE =
  "The simulator service could not be reached at its address. Nothing was done. Your project is not affected, so don't create another one; ask whoever runs Scry.";

const isAbort = (e: unknown): boolean => e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError");

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** A link a person can be given: https, no query or fragment (so it can carry no pass or key). */
function safeLink(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 500 || /\s/.test(value)) return undefined;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !u.search && !u.hash && !u.username && !u.password ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The dashboard's own error words for a create that left nothing behind (it undoes a half-made project). */
const NOT_CREATED: Record<string, [string, string, boolean]> = {
  project_limit: ["PROJECT_LIMIT", "That workspace already has the most simulator projects it can have. Delete one in the Scry dashboard, or use another workspace.", false],
  no_writable_workspace: ["NO_WRITABLE_WORKSPACE", "You have no workspace where you may create simulator projects. Ask the person to check their workspaces in the Scry dashboard, or to make or join a team workspace, then try again.", false],
  invalid_request: ["INVALID_ARGUMENTS", "Scry did not accept that project name or template. Nothing was created; try a shorter, plain name.", false],
  service_unavailable: ["SERVICE_UNAVAILABLE", "The simulator service could not make the project. Nothing was created; try again.", true],
  not_saved: ["NOT_SAVED", "Scry could not save the project. Nothing was created; try again.", true],
  not_configured: ["NOT_CONFIGURED", "The browser simulator is not set up on this Scry server. Nothing was created; ask the operator.", false],
};

/** A dashboard refusal as the agent should hear it. `forProject`: the pass route, where 404 can also mean the id. */
function dashboardRefusal(answer: Extract<ApiResult, { ok: false }>, forProject: boolean): SimulatorError {
  const { status, body, retryAfter } = answer;
  const error = typeof body.error === "string" ? body.error : "";
  const make = (code: string, message: string, retryable = false, detail: Record<string, unknown> = {}) =>
    new SimulatorError(code, message, retryable, detail, status);
  if (error === "not_configured") {
    return make("NOT_CONFIGURED", "The browser simulator is not set up on this Scry server. Nothing was done; ask the operator.");
  }
  if (status === 404) {
    return forProject
      ? make("NOT_FOUND", "There is no simulator project with that project_id that you can open, or the browser simulator isn't turned on for your Scry account. simulator_projects lists yours.")
      : make("NOT_ON", "The browser simulator isn't turned on for your Scry account yet.");
  }
  if (error === "read_only") {
    return make("READ_ONLY", "You can see this project but not change it: your role in its workspace is read only. Ask a workspace admin.");
  }
  if (status === 403) return make("ACCESS_DENIED", "Your Scry account may not do this in that workspace.");
  if (error === "choose_workspace" && Array.isArray(body.workspaces)) {
    const workspaces = body.workspaces.map(w => ({ id: cleanName(record(w).id), name: cleanName(record(w).name) }));
    return make("CHOOSE_WORKSPACE", "You can create projects in more than one workspace. Ask the person which one, then call simulator_start again with that workspace_id.", false, { workspaces });
  }
  if (status === 429) {
    const wait = /^\d+$/.test(retryAfter ?? "") ? `${retryAfter} s` : "a minute";
    return make("RATE_LIMITED", `Too many requests. Nothing was done; try again in ${wait}.`, true);
  }
  if (status === 401) return make("SERVER_MISCONFIGURED", "The Scry dashboard did not accept this server's sign-in check. Ask the operator.");
  if (error === "internal_error") return make(`DASHBOARD_${status}`, "Something went wrong in the Scry dashboard. Try again later.", true);
  if (status >= 500) return make(`DASHBOARD_${status}`, `The Scry dashboard answered ${status}. Try again later.`, true);
  const words = [body.message, body.error].find(v => typeof v === "string" && v) as string | undefined;
  const reason = words ? `: ${cleanName(words)}` : "";
  return make("REFUSED", `The Scry dashboard refused this (${status})${reason}.`);
}

export class SimulatorClient {
  private passes = new Map<string, Pass>();
  private pending = new Map<string, Promise<Pass>>();

  constructor(private readonly options: SimulatorClientOptions) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private owner(): string {
    const owner = this.options.owner();
    if (!owner) throw new SimulatorError("SERVER_MISCONFIGURED", "This Scry session is not signed in. Reconnect the Scry connector.");
    return owner;
  }

  /** The configured service origin. Nothing else is ever sent a pass. */
  private origin(): string {
    try {
      const u = new URL(this.options.serviceUrl()?.trim() ?? "");
      if (u.protocol === "https:") return u.origin;
    } catch {
      // Falls through to the refusal below.
    }
    throw new SimulatorError("SERVER_MISCONFIGURED", MISCONFIGURED);
  }

  private async dashboard(timeoutMs: number, call: (c: DashboardAgentClient) => Promise<ApiResult>, unsure = ""): Promise<ApiResult> {
    const client = this.options.dashboard(timeoutMs);
    if (!client) throw new SimulatorError("SERVER_MISCONFIGURED", MISCONFIGURED);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // The race also covers a body that stalls after the headers.
      return await Promise.race([
        call(client),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new DOMException("timed out", "TimeoutError")), timeoutMs);
        }),
      ]);
    } catch (error) {
      if (String(error).includes("SCRY_AGENT_ASSERTION_SECRET")) throw new SimulatorError("SERVER_MISCONFIGURED", MISCONFIGURED);
      const timeout = isAbort(error);
      throw new SimulatorError(
        timeout ? "TIMEOUT" : "DASHBOARD_UNREACHABLE",
        `${timeout ? "The Scry dashboard did not answer in time." : "Could not reach the Scry dashboard."}${unsure}`,
        !unsure,
      );
    } finally {
      clearTimeout(timer ?? null);
    }
  }

  async projects(): Promise<Workspace[]> {
    const answer = await this.dashboard(DASHBOARD_TIMEOUT_MS, c => c.simulatorProjects());
    if (!answer.ok) throw dashboardRefusal(answer, false);
    const list = answer.data.workspaces;
    if (!Array.isArray(list)) throw new SimulatorError("BAD_ANSWER", BAD_ANSWER);
    return list.map(raw => {
      const w = record(raw);
      const projects = Array.isArray(w.projects) ? w.projects : [];
      return {
        id: String(w.id ?? ""),
        name: String(w.name ?? ""),
        canWrite: w.canWrite === true,
        projects: projects.map(p => {
          const row = record(p);
          return { id: String(row.id ?? ""), name: String(row.name ?? ""), updatedAt: row.updatedAt, url: safeLink(row.url) };
        }),
      };
    });
  }

  /** Never sent twice: a timeout leaves the project possibly made. */
  async create(body: { name: string; from: "starter" | "empty"; workspaceId?: string }): Promise<{ id: string; name: string; url: string }> {
    const unsure = " The project may or may not have been created: check simulator_projects before trying again.";
    const answer = await this.dashboard(CREATE_TIMEOUT_MS, c => c.simulatorCreateProject(body), unsure);
    if (!answer.ok) {
      const error = typeof answer.body.error === "string" ? answer.body.error : "";
      if (Object.hasOwn(NOT_CREATED, error)) {
        const [code, message, retryable] = NOT_CREATED[error];
        throw new SimulatorError(code, message, retryable, {}, answer.status);
      }
      if (answer.status === 404 && body.workspaceId) {
        throw new SimulatorError("NOT_FOUND", "There is no workspace with that workspace_id that you belong to, or the browser simulator isn't turned on for your Scry account. simulator_projects lists your workspaces.", false, {}, 404);
      }
      const refusal = dashboardRefusal(answer, false);
      if (answer.status < 500) throw refusal;
      throw new SimulatorError(refusal.code, `The Scry dashboard answered ${answer.status}.${unsure}`, false, {}, answer.status);
    }
    const p = record(answer.data.project);
    const url = safeLink(p.url);
    if (typeof p.id !== "string" || !PROJECT_ID.test(p.id) || !url) throw new SimulatorError("BAD_ANSWER", `${BAD_ANSWER}${unsure}`);
    return { id: p.id, name: typeof p.name === "string" ? p.name : body.name, url };
  }

  /** Never sent twice: a timeout leaves the picture possibly saved. No pass: the dashboard does the whole copy. */
  async picture(projectId: string, body: Record<string, unknown>, timeoutMs: number, unsure: string): Promise<ApiResult> {
    this.checkProjectId(projectId);
    this.owner();
    return this.dashboard(timeoutMs, c => c.simulatorPicture(projectId, body), unsure);
  }

  private checkProjectId(projectId: string): void {
    if (!PROJECT_ID.test(projectId)) {
      throw new SimulatorError("NOT_FOUND", "That is not a simulator project_id. simulator_projects lists yours.");
    }
  }

  private async pass(projectId: string): Promise<Pass> {
    const key = `${this.owner()}\n${projectId}`;
    for (const [other, p] of this.passes) if (this.now() >= p.refreshAtMs) this.passes.delete(other);
    const cached = this.passes.get(key);
    if (cached) return cached;
    let pending = this.pending.get(key);
    if (!pending) {
      pending = this.mint(projectId, key).finally(() => this.pending.delete(key));
      this.pending.set(key, pending);
    }
    return pending;
  }

  private async mint(projectId: string, key: string): Promise<Pass> {
    // A server that is not set up asks for no pass.
    this.origin();
    const answer = await this.dashboard(DASHBOARD_TIMEOUT_MS, c => c.simulatorPass(projectId));
    if (!answer.ok) throw dashboardRefusal(answer, true);
    const { pass, expiresInS, url, name } = answer.data;
    const link = safeLink(url);
    // A header value: printable, no spaces.
    if (typeof pass !== "string" || !/^[\x21-\x7e]{8,4096}$/.test(pass) || !link || link.includes(pass)) {
      throw new SimulatorError("BAD_ANSWER", BAD_ANSWER);
    }
    const lifeS = Math.min(PASS_MAX_LIFE_S, Number(expiresInS) || PASS_MAX_LIFE_S);
    const fresh = { pass, url: link, name: typeof name === "string" ? name : "", refreshAtMs: this.now() + lifeS * 1000 - PASS_REFRESH_MARGIN_MS };
    this.passes.set(key, fresh);
    return fresh;
  }

  /** The project's name and link, after the dashboard agreed this person may change it. */
  async open(projectId: string): Promise<{ id: string; name: string; url: string }> {
    this.checkProjectId(projectId);
    // Always asked afresh: a cached pass would still answer after the person's access was removed.
    const key = `${this.owner()}\n${projectId}`;
    this.passes.delete(key);
    const { name, url } = await this.mint(projectId, key);
    return { id: projectId, name, url };
  }

  /** A hosted chat transport belongs to one project on the configured service. Never use the dashboard's link. */
  async initializeChat(projectId: string, deadline: number): Promise<string> {
    const opts = { changes: false, timeoutMs: 12_000, chat: { deadline } };
    const packet = {
      method: "initialize", id: crypto.randomUUID(),
      params: { protocolVersion: CHAT_PROTOCOL, capabilities: {}, clientInfo: { name: "scry-mcp", version: "1.0.0" } },
    };
    const { message, session } = await this.exchange(projectId, packet, opts);
    if (record(message.result).protocolVersion !== CHAT_PROTOCOL || !session || !CHAT_SESSION.test(session)) {
      throw new SimulatorError("CHAT_UNAVAILABLE", "The simulator cannot pair a hosted chat right now. Your other tools still work.");
    }
    await this.exchange(projectId, { method: "notifications/initialized" }, { ...opts, chat: { deadline, session } });
    return session;
  }

  /** A non-chat call never has a session header or metadata. Chat request IDs also address cancellations. */
  async call(
    projectId: string,
    tool: string,
    args: Record<string, unknown>,
    opts: CallOptions,
  ): Promise<SimulatorAnswer> {
    const threadId = opts.chat?.threadId;
    const packet = {
      method: "tools/call", id: opts.chat ? crypto.randomUUID() : 1,
      params: { name: tool, arguments: args, ...(threadId && { _meta: { threadId } }) },
    };
    const { message, pass } = await this.exchange(projectId, packet, opts);
    return readAnswer(message, pass, uncertainty(opts));
  }

  private async exchange(projectId: string, packet: Packet, opts: CallOptions): Promise<WireAnswer> {
    this.checkProjectId(projectId);
    const deadline = opts.chat?.deadline ?? Date.now() + CALL_DEADLINE_MS;
    const key = `${this.owner()}\n${projectId}`;
    const address = `${this.origin()}/mcp/${projectId}`;
    for (let attempt = 0; ; attempt++) {
      const pass = await this.pass(projectId);
      const left = Math.min(opts.timeoutMs, deadline - Date.now());
      if (left <= 0 || opts.signal?.aborted) throw new SimulatorError("TIMEOUT", "Out of time before the simulator was asked. Nothing was done.", true);
      const answer = await this.send(address, pass, packet, left, opts);
      if (answer !== "unauthorized") return answer;
      // Drop only the pass that was refused: a parallel call may already hold a newer one.
      if (this.passes.get(key)?.pass === pass.pass) this.passes.delete(key);
      if (attempt > 0) {
        throw new SimulatorError("PASS_REFUSED", "The simulator did not accept this server's pass. Nothing was done. Try again later.", false, {}, 401);
      }
    }
  }

  private post(address: string, pass: Pass, packet: Packet, signal: AbortSignal, chat?: ChatRoute) {
    const requestId = this.options.requestId?.();
    return (this.options.fetchImpl ?? fetch)(address, {
      method: "POST",
      redirect: "manual",
      headers: {
        authorization: `Bearer ${pass.pass}`,
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": "scry-mcp",
        ...(requestId && { "x-scry-request-id": requestId }),
        ...(chat && { "x-scry-simulator-chat": "1", "mcp-protocol-version": CHAT_PROTOCOL }),
        ...(chat?.session && { "mcp-session-id": chat.session }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...packet }),
      signal,
    });
  }

  // Intermediaries can buffer a response after its caller has left. Explicitly retire a pending listen
  // on that same private route. No retry, reason, arguments, or other caller-selected metadata.
  private async cancel(address: string, pass: Pass, requestId: unknown, chat: ChatRoute): Promise<void> {
    const packet = { method: "notifications/cancelled", params: { requestId } };
    const response = await this.post(address, pass, packet, AbortSignal.timeout(3000), chat);
    await response.body?.cancel();
  }

  private async send(
    address: string,
    pass: Pass,
    packet: Packet,
    timeoutMs: number,
    opts: CallOptions,
  ): Promise<WireAnswer | "unauthorized"> {
    const unsure = uncertainty(opts);
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, timeoutMs);
    opts.signal?.addEventListener("abort", abort, { once: true });
    try {
      const response = await this.post(address, pass, packet, controller.signal, opts.chat);
      return await this.readResponse(response, controller.signal, pass, packet, opts);
    } catch (error) {
      // An interrupted fetch can leave a wait behind. A completed refusal or bad reply has already ended it.
      const interrupted = controller.signal.aborted || !(error instanceof SimulatorError);
      if (interrupted && opts.chat?.waitUntil && packet.params?.name === "chat_listen") {
        opts.chat.waitUntil(this.cancel(address, pass, packet.id, opts.chat).catch(() => {}));
      }
      if (error instanceof SimulatorError) throw error;
      // The deadline may show as an abort, or as the body reader's own deadline error.
      const timeout = controller.signal.aborted || isAbort(error);
      throw new SimulatorError(
        timeout ? "TIMEOUT" : "SIMULATOR_UNREACHABLE",
        `${timeout ? "The simulator did not answer in time." : "The connection to the simulator failed."}${unsure}`,
        !opts.changes,
      );
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", abort);
    }
  }

  private async readResponse(response: Response, signal: AbortSignal, pass: Pass, packet: Packet, opts: CallOptions): Promise<WireAnswer | "unauthorized"> {
    if (response.status === 401) {
      await response.body?.cancel();
      return "unauthorized";
    }
    if (response.status === 202 && packet.method === "notifications/initialized") {
      await response.body?.cancel();
      return { message: {}, pass };
    }
    const unsure = uncertainty(opts);
    if (response.status !== 200) return await this.refused(response, signal, unsure);
    const text = await readBodyCapped(response, signal, opts.chat ? 256 * 1024 : MAX_ANSWER_BYTES);
    const message = parseMessage(text, unsure);
    if (opts.chat && (message.jsonrpc !== "2.0" || message.id !== packet.id)) {
      throw new SimulatorError("BAD_ANSWER", BAD_ANSWER + unsure);
    }
    return { message, pass, session: response.headers.get("mcp-session-id") };
  }

  /** An HTTP answer that is neither 200 nor 401. */
  private async refused(response: Response, signal: AbortSignal, unsure: string): Promise<never> {
    const { status } = response;
    if (status === 0 || (status >= 300 && status < 400)) {
      await response.body?.cancel();
      throw new SimulatorError("REDIRECT_REFUSED", `The simulator tried to redirect this request, which is not followed. Ask the operator.${unsure}`);
    }
    let code = "";
    try {
      const body = record(JSON.parse(await readBodyCapped(response, signal, 8 * 1024)));
      code = String(record(body.error).code ?? "");
    } catch {
      // The status alone decides.
    }
    const make = (name: string, message: string, retryable = false) => new SimulatorError(name, message, retryable, {}, status);
    if (status === 403 && code === "read_only") throw make("READ_ONLY", "You can see this project but not change it. Nothing was done.");
    if (status === 403 && code === "unchecked") throw make("UNCHECKED", "Scry could not check your access just now. Nothing was done; try again.", true);
    if (status === 403) throw make("ACCESS_DENIED", "You do not have access to this project. Nothing was done.");
    // Only the service's own word says a project is missing. Any other 404 comes from an address that does not serve it.
    if (status === 404 && code === "not_found") throw make("NOT_FOUND", "The simulator has no such project. Nothing was done.");
    if (status === 404) throw make("SIMULATOR_UNREACHABLE", UNREACHABLE);
    if (status === 413) throw make("TOO_BIG", "The request is too big for the simulator. Nothing was done.");
    if (status === 429) throw make("RATE_LIMITED", "Too many calls to the simulator. Nothing was done; wait a minute.", true);
    throw make(`SIMULATOR_${status}`, `The simulator answered ${status}.${unsure}`, !unsure);
  }
}

function parseMessage(text: string, unsure: string): Record<string, unknown> {
  const bad = () => new SimulatorError("BAD_ANSWER", `${BAD_ANSWER}${unsure}`);
  let message: Record<string, unknown>;
  try {
    message = record(JSON.parse(text));
  } catch {
    throw bad();
  }
  if (message.error !== undefined) {
    // A JSON-RPC error is about the request itself: the tool did not run.
    throw new SimulatorError("SIMULATOR_UNSUPPORTED", "The simulator did not take this request. Nothing was done.");
  }
  return message;
}

/** The JSON-RPC answer, keeping only text and PNG blocks, and never the pass. */
function readAnswer(message: Record<string, unknown>, pass: Pass, unsure: string): SimulatorAnswer {
  const result = record(message.result);
  const content: SimulatorContent[] = [];
  for (const raw of Array.isArray(result.content) ? result.content : []) {
    const block = record(raw);
    if (block.type === "text" && typeof block.text === "string") {
      content.push({ type: "text", text: block.text.split(pass.pass).join("[pass]") });
    } else if (block.type === "image" && block.mimeType === "image/png" && typeof block.data === "string" && block.data.length <= MAX_IMAGE_CHARS && BASE64.test(block.data)) {
      content.push({ type: "image", data: block.data, mimeType: "image/png" });
    }
  }
  if (content.length === 0) throw new SimulatorError("BAD_ANSWER", BAD_ANSWER + unsure);
  const code = record(result._meta).error;
  return { isError: result.isError === true, content, code: typeof code === "string" ? code : "", url: pass.url };
}
