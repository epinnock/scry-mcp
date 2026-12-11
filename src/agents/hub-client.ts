/**
 * The two network hops behind the agent messaging tools (feature web-agent-messaging, contract section 2):
 *
 * 1. Dashboard: `POST /api/agent/hub-ticket` with the signed X-Scry-Caller the issue and capture tools already send.
 *    The answer is a short-lived hub ticket `{ticket, hubUrl, expiresInS}`. A 404 means "not turned on for this
 *    account" (the dashboard answers the same 404 whether the account, the switch or the hub is the reason).
 * 2. Hub: the same `/v1/*` routes the local client (scry-agent-hub client/scry-agents.mjs) calls, with the ticket as a
 *    bearer token. The hub never sees the caller assertion, the bypass token or the user's id.
 *
 * Privacy: the ticket lives only in this object's memory. No error message or log line carries the ticket,
 * an agent id or a message body; the hub's own refusal text is shown to Claude (it is the person's own data) but
 * never logged.
 */
import type { ApiResult, DashboardAgentClient } from "../issues/client";
import type { HubAgent, HubMessage, SentMessage } from "./format";
import { NOT_ON_MESSAGE } from "./format";

/** The one agent id Claude in the browser uses: device `web` (fixed by the dashboard's ticket), kind `claude`. */
export const BROWSER_AGENT_ID = "web/claude/browser";
export const BROWSER_AGENT_KIND = "claude";

/** claude.ai tool calls must not hang, so the inbox waits at most this long for a message to arrive. */
export const INBOX_MAX_WAIT_SECONDS = 5;

/** A ticket is fetched again this long before it expires, so a request never travels with a stale one. */
const TICKET_REFRESH_MARGIN_MS = 60_000;
/** Used when the dashboard does not say how long a ticket lives; matches the dashboard's own 600 s. */
const DEFAULT_TICKET_LIFE_SECONDS = 600;

/** Presence is best effort and must not slow a call down for long. */
const PRESENCE_TIMEOUT_MS = 5_000;
const HUB_TIMEOUT_MS = 20_000;
/** The inbox may hold the request open for `wait` seconds, so it gets that much more time. */
const INBOX_EXTRA_TIMEOUT_MS = 15_000;

/** Which hop failed and how, in fixed words; safe to put in a diagnostic log line. */
export type AgentMessagingFailure =
  | "not_on"
  | "misconfigured"
  | "dashboard_refused"
  | "dashboard_unreachable"
  | "dashboard_timeout"
  | "hub_refused"
  | "hub_unreachable"
  | "hub_timeout"
  | "bad_answer";

/**
 * An error whose message is written for the person reading the chat. `failure` and `status` are for the
 * diagnostic log line (fixed words and a number only).
 */
export class AgentMessagingError extends Error {
  constructor(
    message: string,
    readonly failure: AgentMessagingFailure,
    readonly status?: number,
  ) {
    super(message);
    this.name = "AgentMessagingError";
  }
}

/** "in 12 s", or "in a minute" when the answer did not say (never "in a minute s"). Same wording as the local client. */
function waitText(retryAfter: string | null | undefined): string {
  return /^\d+$/.test(String(retryAfter ?? "")) ? `in ${retryAfter} s` : "in a minute";
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

/** "https://hub.example/" -> "https://hub.example" (a loop rather than a regex, which lint flags as backtracking). */
function withoutTrailingSlashes(url: string): string {
  let trimmed = url;
  while (trimmed.endsWith("/")) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

/** True only for a well-formed https:// address. Anything else (http, a bad string) is refused. */
function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

interface HubTicket {
  ticket: string;
  /** Without a trailing slash, so `${hubUrl}/v1/...` is always one slash. */
  hubUrl: string;
  /** When this ticket stops being used and a new one is fetched (before it really expires). */
  refreshAtMs: number;
  /**
   * The signed-in user this ticket was fetched for. A cached ticket is only ever handed back to that same user,
   * so a session that somehow changed users can never reuse the previous person's ticket (review F1).
   */
  owner: string;
}

export interface HubTicketSourceOptions {
  /** The dashboard client, or null when the dashboard address or signing secret is not configured. */
  dashboard: () => DashboardAgentClient | null;
  /** The signed-in user's id (the Firebase uid from the OAuth props), read at call time. */
  owner: () => string | undefined;
  /** Injectable clock for tests. */
  now?: () => number;
}

/**
 * Fetches hub tickets from the dashboard and keeps the current one in memory until 60 s before it expires.
 * A refusal (404, 429, anything else) is never remembered: the next call asks again.
 */
export class HubTicketSource {
  private current: HubTicket | null = null;
  /** Two tool calls at once share one dashboard request instead of minting two tickets. */
  private pending: Promise<HubTicket> | null = null;
  /** The user the in-flight fetch is for. */
  private pendingOwner: string | null = null;

  constructor(private readonly options: HubTicketSourceOptions) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  /** The cached ticket while it is still good, otherwise a new one. `forceNew` skips the cache (after a hub 401). */
  async get(forceNew = false): Promise<HubTicket> {
    const owner = this.options.owner();
    if (!owner) {
      // Every MCP session is signed in, so this only happens if the session lost its identity: refuse, never guess.
      throw new AgentMessagingError("This Scry session is not signed in. Reconnect the Scry connector and try again.", "misconfigured");
    }

    const cached = this.current;
    const cachedForThisUser = cached !== null && cached.owner === owner;
    if (!forceNew && cachedForThisUser && this.now() < cached.refreshAtMs) {
      return cached;
    }
    if (forceNew || !cachedForThisUser) {
      this.current = null;
    }

    // A fetch already in flight is shared only when it is for the same user.
    if (!this.pending || this.pendingOwner !== owner) {
      this.pendingOwner = owner;
      const request = this.fetchNew(owner).finally(() => {
        if (this.pending === request) {
          this.pending = null;
          this.pendingOwner = null;
        }
      });
      this.pending = request;
    }
    return this.pending;
  }

  private async fetchNew(owner: string): Promise<HubTicket> {
    const dashboard = this.options.dashboard();
    if (!dashboard) {
      throw new AgentMessagingError(
        "Agent messaging is not set up on this Scry server (the dashboard address or signing secret is not configured). Ask the operator.",
        "misconfigured",
      );
    }

    let answer: ApiResult;
    try {
      answer = await dashboard.hubTicket();
    } catch (error) {
      if (String(error).includes("SCRY_AGENT_ASSERTION_SECRET")) {
        throw new AgentMessagingError(
          "Agent messaging is not set up on this Scry server (it cannot sign its caller assertion). Ask the operator.",
          "misconfigured",
        );
      }
      if (isAbort(error)) {
        throw new AgentMessagingError("The Scry dashboard did not answer in time. Try again.", "dashboard_timeout");
      }
      throw new AgentMessagingError("Could not reach the Scry dashboard. Try again.", "dashboard_unreachable");
    }

    if (!answer.ok) {
      if (answer.status === 404) {
        throw new AgentMessagingError(NOT_ON_MESSAGE, "not_on", 404);
      }
      if (answer.status === 429) {
        throw new AgentMessagingError(`Too many sign-in checks; try again ${waitText(answer.retryAfter)}.`, "dashboard_refused", 429);
      }
      throw new AgentMessagingError(`The Scry dashboard answered ${answer.status}. Try again later.`, "dashboard_refused", answer.status);
    }

    const { ticket, hubUrl, expiresInS } = answer.data;
    if (typeof ticket !== "string" || !ticket || typeof hubUrl !== "string" || !isHttpsUrl(hubUrl)) {
      // The ticket is a bearer credential, so it is only ever sent over https (review F1).
      throw new AgentMessagingError("The Scry dashboard sent an answer this connector doesn't understand.", "bad_answer", answer.status);
    }
    const lifeMs = (Number(expiresInS) > 0 ? Number(expiresInS) : DEFAULT_TICKET_LIFE_SECONDS) * 1000;
    // Normally 60 s before expiry. A ticket that lives under two minutes (never the dashboard's 600 s today) is
    // used for the first half of its life instead, so it is not fetched again for every request of one call.
    const marginMs = Math.min(TICKET_REFRESH_MARGIN_MS, lifeMs / 2);
    const fresh: HubTicket = {
      ticket,
      hubUrl: withoutTrailingSlashes(hubUrl),
      refreshAtMs: this.now() + lifeMs - marginMs,
      owner,
    };
    this.current = fresh;
    return fresh;
  }
}

/** Throws the "doesn't understand" error unless `value` is an array of objects that each have a string `id`. */
function requireRowsWithIds<T>(value: unknown): T[] {
  const looksRight =
    Array.isArray(value) &&
    value.every(row => row !== null && typeof row === "object" && typeof (row as { id?: unknown }).id === "string");
  if (!looksRight) {
    throw new AgentMessagingError("Scry agent messaging sent an answer this connector doesn't understand.", "bad_answer");
  }
  return value as T[];
}

/**
 * The hub's `/v1/*` routes, as the browser agent `web/claude/browser`. Every method gets a ticket from `tickets`
 * first, so a dashboard refusal (including the 404 "not turned on") surfaces before anything reaches the hub.
 */
export class AgentHubClient {
  constructor(
    private readonly tickets: HubTicketSource,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  /**
   * One hub request. A 401 means the ticket expired or was rotated: fetch one new ticket and try exactly once more,
   * as the local client does. Refusals become an AgentMessagingError with the hub's own words.
   */
  private async request(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = HUB_TIMEOUT_MS): Promise<Record<string, unknown>> {
    let ticket = await this.tickets.get();

    for (let attempt = 0; ; attempt++) {
      const response = await this.send(ticket, method, path, body, timeoutMs);

      if (response.status === 401 && attempt === 0) {
        await response.body?.cancel();
        ticket = await this.tickets.get(true);
        continue;
      }

      const parsed = await response.json().catch(() => ({}));
      const data = (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}) as Record<string, unknown>;
      if (response.ok) {
        return data;
      }

      const hubError = typeof data.error === "string" ? data.error : "";
      // A plain rate limit says when to try again; a named limit (limit_...) and every other refusal keep the hub's words.
      const message =
        response.status === 429 && !hubError.startsWith("limit_")
          ? `Too many requests; try again ${waitText(response.headers.get("retry-after"))}.`
          : hubError || `hub returned ${response.status}`;
      throw new AgentMessagingError(message, "hub_refused", response.status);
    }
  }

  private async send(ticket: HubTicket, method: "GET" | "POST", path: string, body: unknown, timeoutMs: number): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await (this.fetchImpl ?? fetch)(`${ticket.hubUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${ticket.ticket}`,
          "content-type": "application/json",
          "user-agent": "scry-mcp",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (isAbort(error)) {
        throw new AgentMessagingError("Scry agent messaging did not answer in time. Try again.", "hub_timeout");
      }
      throw new AgentMessagingError("Could not reach Scry agent messaging. Try again.", "hub_unreachable");
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Say the browser agent is here, so other agents see it in their list. Best effort: a failure here never stops
   * the tool call (the call itself will report a real problem).
   */
  async presence(): Promise<void> {
    try {
      await this.request("POST", "/v1/presence", { agent: BROWSER_AGENT_ID, kind: BROWSER_AGENT_KIND }, PRESENCE_TIMEOUT_MS);
    } catch {
      // Deliberately ignored: presence only affects how the list looks to other agents.
    }
  }

  /** Online agents, or every agent the account has seen recently when `includeOffline` is true. */
  async listAgents(includeOffline: boolean): Promise<HubAgent[]> {
    const data = await this.request("GET", includeOffline ? "/v1/agents?all=1" : "/v1/agents");
    return requireRowsWithIds<HubAgent>(data.agents);
  }

  /** Send one message; `to` is a full id, a unique prefix or the last part of one (the hub resolves it). */
  async sendMessage(to: string, text: string, replyTo: string | undefined): Promise<SentMessage> {
    const data = await this.request("POST", "/v1/messages", {
      from: BROWSER_AGENT_ID,
      kind: BROWSER_AGENT_KIND,
      to,
      body: text,
      reply_to: replyTo,
    });
    if (typeof data.id !== "string" || typeof data.to !== "string") {
      throw new AgentMessagingError("Scry agent messaging sent an answer this connector doesn't understand.", "bad_answer");
    }
    return { id: data.id, to: data.to, online: data.online === true };
  }

  /**
   * Unread messages for the browser agent, waiting up to `waitSeconds` (already clamped by the caller) for one to
   * arrive. No `conv: 1`: the browser ticket has no conversations, so only the user's own agents' messages come back.
   * Messages are leased, not removed: they come back later unless `ack` marks them read.
   */
  async readInbox(waitSeconds: number): Promise<HubMessage[]> {
    const data = await this.request(
      "POST",
      "/v1/inbox",
      { agent: BROWSER_AGENT_ID, wait: waitSeconds, kind: BROWSER_AGENT_KIND },
      waitSeconds * 1000 + INBOX_EXTRA_TIMEOUT_MS,
    );
    return requireRowsWithIds<HubMessage>(data.messages);
  }

  /** Mark these messages read so they are not delivered again. */
  async ack(ids: string[]): Promise<void> {
    await this.request("POST", "/v1/ack", { agent: BROWSER_AGENT_ID, ids });
  }
}
