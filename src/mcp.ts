import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InitializeRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import {
  extractProvenance,
  extractResultMetadata,
  formatProvenanceLine,
  formatVisualIdentityLines,
  visualStructuredText,
  VISUAL_UNTRUSTED_NOTE,
} from "./utils/result-metadata.js";
import { CROSS_PROJECT_WARNING, VISUAL_CROSS_PROJECT_WARNING, withScopeNotice } from "./utils/scope-notice.js";
import {
  DEFAULT_VERSIONS,
  extractDuplicatesCollapsed,
  extractVersionCount,
  formatCollapsedSentence,
  formatVersionLine,
  type VersionsMode,
} from "./utils/version-info.js";
import { extractSnipHit, formatSnipIdentityLines, snipStructuredText } from "./utils/snip-hit.js";
import { isPresignedUrl, presignedExpiry } from "./utils/presigned-url.js";
import { classifySearchApiError, upstreamErrorCode } from "./utils/search-errors.js";
import { CALLER_ASSERTION_HEADER, CallerAssertionCache, DASHBOARD_AGENT_AUDIENCE, STOCK_AUDIENCE } from "./utils/caller-assertion.js";
import { DashboardAgentClient, SlidingWindowLimiter, agentClientLabel } from "./issues/client";
import { ISSUE_WRITE_RATE_LIMIT_RPM, registerIssueTools } from "./issues/tools";
import { CAPTURE_WRITE_RATE_LIMIT_RPM } from "./captures/constants";
import { registerCaptureTools } from "./captures/tools";
import { registerAgentMessagingTools } from "./agents/tools";
import { registerStockTools } from "./stock/tools";
import { registerSimulatorTools } from "./simulator/tools";
import { ADD_PICTURE_TOOL } from "./simulator/picture";
import { ChatRequests } from "./simulator/chat-requests";
import { ACCESS_TIMEOUT_MS, simulatorAccess } from "./simulator/access";
import { StockBodyDeadlineError, StockBodyTooLargeError, readBodyCapped } from "./stock/body";
import {
  STOCK_BAD_RESPONSE_FAILURE,
  STOCK_MISCONFIGURED_FAILURE,
  STOCK_TIMEOUT_FAILURE,
  STOCK_TIMEOUT_MS,
  STOCK_TOO_LARGE_FAILURE,
  STOCK_UNREACHABLE_FAILURE,
  mapStockError,
  normaliseResponse,
  type StockFailure,
  type StockResult,
} from "./stock/format";
import { searchApiHeaders } from "./search-api-headers";
import { LlmGatewayConfigError, llmRoute } from "./llm-gateway";
import { buildImageSpans, r2Ref, type GeminiUsage, type ImageCallTrace } from "./telemetry/image-trace";
import { enqueueSpans, envName, resolveSampleRate, serverDraw, shouldTrace, utcDay } from "./telemetry/producer";
import {
  CreditsClient,
  CreditsUnavailableError,
  IMAGE_CREDIT_PRICE,
  IMAGE_CREDIT_TASK,
  IMAGE_LABEL,
  creditsMode,
  creditsPageUrl,
  creditsUsedLine,
  insufficientCreditsMessage,
  parseGeminiUsage,
  usageReason,
  type CreditBalance,
  type ImageQuality,
  type ImageTokenUsage,
} from "./credits";
import { FirestoreReader, WalletResolutionError, resolveCallerWallet, type ResolvedWallet } from "./wallet";
import { mintRequestId } from "./lib/request-id";
import { errCodeOf, getLogger, hashUid, msgWords, type LogEnv } from "./lib/log";
import { confirmProjectAccess, currentRequestId, instrumentToolRegistration, requestIdHeaders } from "./lib/tool-request";
import { agentArgsEnabled, createAnalyticsFromEnv, buildInitializeEvent, buildToolsListEvent, MISSING_CAPABILITY_TOOL, type Analytics, type SessionInfo } from "./analytics";
import { onToolsListed } from "./analytics/hooks";
const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";
/** Durable Object storage key for the MCP client's initialize-time clientInfo (issue audit label). */
const CLIENT_INFO_KEY = "mcpClientInfo";

// --- Constants ---
const REQUEST_TIMEOUT_MS = 30_000; // 30s timeout for upstream API calls
const RATE_LIMIT_RPM = 60;         // max requests per user per minute
const MAX_QUERY_LENGTH = 500;      // max characters for text queries
const MAX_PROJECT_ID_LENGTH = 128; // max characters for project_id filter
const SEARCH_SCOPES = ["project", "org"] as const; // explicit scope; "project" never widens
const MAX_SOURCE_LENGTH = 100;     // max characters for the source filter (same bound as the search API)
const SOURCE_SHAPE = /^[A-Za-z0-9_.:-]+$/; // same allow-list as the search API: letters, digits, . _ - :
const MAX_IMAGE_BASE64_BYTES = 10 * 1024 * 1024; // 10MB max for base64 image input
const MAX_PROMPT_LENGTH = 4000;                  // max characters for image generation prompt
const IMAGE_GENERATION_TIMEOUT_MS = 60_000;      // 60s timeout — Gemini image gen takes 10-30s

// Gemini image generation config
const VALID_ASPECT_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9"] as const;
const VALID_QUALITY_PRESETS = ["fast", "quality"] as const;
// fast = Nano Banana 3, quality = Nano Banana Pro. Nano Banana 3 thinks at
// "medium" by default, which takes 14-23 s per image; "minimal" takes about 6 s.
const GEMINI_MODELS: Record<(typeof VALID_QUALITY_PRESETS)[number], { model: string; thinkingLevel?: string }> = {
  fast: { model: "gemini-nano-banana-3", thinkingLevel: "minimal" },
  quality: { model: "gemini-3-pro-image" },
};

// MCP Apps widget resource URIs
const SEARCH_RESULTS_WIDGET_URI = "ui://scry/search-results-widget.html";
const SCREENSHOT_WIDGET_URI = "ui://scry/screenshot-widget.html";
const GENERATED_IMAGE_WIDGET_URI = "ui://scry/generated-image-widget.html";

// R2 domain for presigned screenshot URLs — needed for widget CSP
const R2_SCREENSHOT_DOMAIN = "https://scry-component-snapshot-bucket.f54b9c10de9d140756dbf449aa124f1e.r2.cloudflarestorage.com";
const R2_SCREENSHOT_DOMAIN_PATH_STYLE = "https://f54b9c10de9d140756dbf449aa124f1e.r2.cloudflarestorage.com";

export type AuthProps = {
  firebaseUid: string;
  email: string;
  displayName: string;
  emailVerified: boolean;
};

/** Convert ArrayBuffer to base64 without spread operator to avoid call stack overflow */
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/** The ledger fields of a search API 402 insufficient_credits body, or null. */
function insufficientCreditsDetail(bodyText: string): { needed: number; available: number; resetsAt: string } | null {
  try {
    const b = JSON.parse(bodyText) as Record<string, unknown>;
    if (b?.error !== "insufficient_credits" && b?.code !== "insufficient_credits") return null;
    return { needed: Number(b.needed ?? 1), available: Number(b.available ?? 0), resetsAt: String(b.resets_at ?? "") };
  } catch {
    return null;
  }
}

/** Fetch compiled widget HTML from the ASSETS binding */
async function loadHtml(assets: Fetcher, path: string): Promise<string> {
  const request = new Request(new URL(path, "https://assets.invalid").toString());
  const response = await assets.fetch(request);
  return response.text();
}

export class ScryMCP extends McpAgent<Env, unknown, AuthProps> {
  server = new McpServer({
    name: "scry",
    version: "1.0.0",
  });

  // --- Rate limiting (sliding window, per Durable Object instance = per user) ---
  private requestTimestamps: number[] = [];

  private checkRateLimit(): boolean {
    const now = Date.now();
    this.requestTimestamps = this.requestTimestamps.filter(t => t > now - 60_000);
    if (this.requestTimestamps.length >= RATE_LIMIT_RPM) return false;
    this.requestTimestamps.push(now);
    return true;
  }

  // --- Caller identity for the search API (ISSUES.md #45) ---
  // One Durable Object instance serves one user, so a per-instance cache of
  // the short-lived assertion is per-user by construction.
  private callerAssertion = new CallerAssertionCache();

  // --- Analytics (feature mcp-analytics): vendor-neutral events to the configured sinks ---
  private analytics: Analytics | null = null;
  private sessionFacts: SessionInfo | null = null;
  private analyticsWarnAt = new Map<string, number>();

  /**
   * MCP session facts for events: the opaque Durable Object id (one DO per MCP session), and the client
   * name/version/protocol stored at initialize (the DO hibernates, so memory alone is not enough).
   */
  private async sessionInfo(): Promise<SessionInfo> {
    if (this.sessionFacts) return this.sessionFacts;
    let stored: { name?: string; version?: string; protocolVersion?: string } | undefined;
    try {
      stored = await this.ctx.storage.get(CLIENT_INFO_KEY);
    } catch {
      stored = undefined;
    }
    const facts: SessionInfo = {
      session_id: `do_${this.ctx.id.toString().slice(0, 16)}`,
      client_name: stored?.name,
      client_version: stored?.version,
      protocol_version: stored?.protocolVersion,
    };
    if (stored) this.sessionFacts = facts;
    return facts;
  }

  /** Sink failures become at most one warn line per sink per minute (never the error text). */
  private analyticsFailed(sink: string): void {
    const now = Date.now();
    if (now - (this.analyticsWarnAt.get(sink) ?? 0) < 60_000) return;
    this.analyticsWarnAt.set(sink, now);
    getLogger(this.env).warn("analytics sink failed", { err_code: errCodeOf(`analytics_${sink}`, "analytics_sink") });
  }

  /** A config or start-up problem in analytics: one schema-v1 warning line, fixed words and err_code (never a value). */
  private analyticsWarn(msg: string, errCode: string): void {
    getLogger(this.env).warn(msg, { err_code: errCode });
  }

  private emitSessionEvent(build: (uidHash: string | undefined, session: SessionInfo) => Parameters<Analytics["emit"]>[0]): void {
    const analytics = this.analytics;
    if (!analytics) return;
    void (async () => {
      const uid = await hashUid(this.props?.firebaseUid, (this.env as LogEnv).SCRY_LOG_SALT, this.env.SCRY_ENV);
      analytics.emit(build(uid, await this.sessionInfo()));
    })().catch(() => {});
  }

  // --- Issue tools (feature issue-resolution): MCP → dashboard /api/agent/issues/* ---
  private dashboardAssertion = new CallerAssertionCache({ audience: DASHBOARD_AGENT_AUDIENCE });
  // stock-metasearch: aud "scry-stock", signed with the same secret the stock Worker verifies (the search one).
  private stockAssertion = new CallerAssertionCache({ audience: STOCK_AUDIENCE });
  private issueWriteLimiter = new SlidingWindowLimiter(ISSUE_WRITE_RATE_LIMIT_RPM);
  private captureWriteLimiter = new SlidingWindowLimiter(CAPTURE_WRITE_RATE_LIMIT_RPM);

  /**
   * Client for the dashboard's agent issue API, or null when unconfigured.
   * `agent_client` is the name the MCP client reported at initialize (e.g.
   * "claude-code"); it rides inside the signed assertion so the dashboard can
   * record it, and it is only ever an audit label, never a permission.
   */
  /**
   * The MCP client's name for the audit trail. The SDK keeps clientInfo only in
   * memory, and this Durable Object hibernates between requests, so the name
   * seen at initialize is also persisted (the DO is per MCP session).
   */
  private async agentClient(): Promise<string> {
    const live = this.server.server.getClientVersion();
    if (live) return agentClientLabel(live);
    try {
      const stored = await this.ctx.storage.get<{ name?: string; title?: string }>(CLIENT_INFO_KEY);
      return agentClientLabel(stored);
    } catch {
      return agentClientLabel(undefined);
    }
  }

  private dashboardAgentClient(timeoutMs = REQUEST_TIMEOUT_MS): DashboardAgentClient | null {
    const baseUrl = this.env.SCRY_DASHBOARD_API_URL?.trim();
    // D-SEC-1: the dashboard-agent hop has its own secret, shared only with the
    // dashboard. Never fall back to the search secret (SCRY_CALLER_ASSERTION_SECRET).
    const secret = this.env.SCRY_AGENT_ASSERTION_SECRET;
    if (!baseUrl || !secret) return null;
    return new DashboardAgentClient({
      baseUrl,
      bypassToken: this.env.SCRY_DASHBOARD_BYPASS_TOKEN,
      requestId: currentRequestId,
      assertion: async () => this.dashboardAssertion.get(
        secret,
        this.props.firebaseUid,
        new Date(),
        { agent_client: await this.agentClient() },
      ),
      timeoutMs,
    });
  }

  /**
   * Headers that tell the search API who this request is for.
   *
   * `X-Scry-Caller` is a signed, 60-second assertion of the Firebase uid, and
   * the only identity channel: the search API no longer reads the unsigned
   * `X-User-Id` header, so this assertion is what it verifies before it trusts
   * the subject. Throws when the signing secret is missing — sending nothing
   * would make every search anonymous (public projects only) and hide the
   * misconfiguration behind plausible-looking results.
   */
  private async callerHeaders(): Promise<Record<string, string>> {
    const assertion = await this.callerAssertion.get(
      this.env.SCRY_CALLER_ASSERTION_SECRET,
      this.props.firebaseUid,
    );
    return {
      [CALLER_ASSERTION_HEADER]: assertion,
    };
  }

  // --- Structured logging ---
  // Mid-call diagnostics. The per-call line (request id, tool, outcome, ms) is
  // written by the tool wrapper in src/lib/tool-request.ts at the end of the call;
  // `request_id` here joins these lines to it.
  private logDiagnostic(tool: string, data: Record<string, unknown>) {
    // log-standardization (schema v1): fixed words, fixed err_code, ids and numbers only. Never the raw
    // Firebase uid (uid_hash instead) and never upstream error text (Gemini's can quote the prompt).
    try {
      const failed = data.success === false || data.error !== undefined || data.imageError !== undefined;
      const code =
        data.rateLimited ? "rate_limited"
        : data.insufficient ? "credits_insufficient"
        : data.wouldBlock ? "credits_would_block"
        : data.unavailable ? "credits_unavailable"
        : failed ? errCodeOf(`${tool.replace(/([a-z])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_")}_failed`, "tool_failed")
        : undefined;
      const status = typeof data.status === "number" ? data.status : undefined;
      const ms = typeof data.latencyMs === "number" ? Math.max(0, Math.round(data.latencyMs)) : undefined;
      const fields = { request_id: currentRequestId(), status, ms, err_code: code };
      const log = getLogger(this.env);
      hashUid(this.props?.firebaseUid, (this.env as LogEnv).SCRY_LOG_SALT, this.env.SCRY_ENV)
        .then(uid_hash => (code ? log.warn : log.info)(msgWords(tool), { ...fields, uid_hash }))
        .catch(() => {});
    } catch {
      // Logging never changes a tool result.
    }
  }

  /**
   * Enqueue the spans of one generate_image call for Langfuse (store-and-forward
   * via the diff-service telemetry queue). Sampled; never throws, never blocks
   * the tool result on anything slower than a queue send. `rate` is the
   * sample-rate resolution started at tool entry (it runs alongside the Gemini
   * call, so it adds no latency on the success path); it never rejects.
   */
  private async traceImageCall(
    t: Omit<ImageCallTrace, "userId" | "envName" | "commit">,
    rate: Promise<number> = resolveSampleRate(this.env),
  ): Promise<void> {
    try {
      const resolved = await rate;
      const draw = serverDraw(); // one draw per call, never from the id
      if (!shouldTrace(this.env, t.runId, resolved, draw)) return;
      const spans = buildImageSpans({
        ...t,
        userId: this.props?.firebaseUid ?? null,
        envName: envName(this.env),
        commit: this.env.SCRY_COMMIT ?? null,
      });
      await enqueueSpans(this.env, { runId: t.runId, day: utcDay(t.startMs), spans, rate: resolved, draw });
    } catch (err) {
      this.logDiagnostic("traceImageCall", { requestId: t.runId, error: String(err) });
    }
  }

  /**
   * Record usage once at tool entry; internal diagnostics must not inflate counts.
   * The entry log line this used to write (with the raw uid) is replaced by the
   * end-of-call request line from the tool wrapper; the Analytics Engine count is unchanged.
   */
   
  private log(tool: string, _data: Record<string, unknown>) {
    try {
      const uid = this.props?.firebaseUid ?? "anonymous";
      this.env.MCP_USAGE?.writeDataPoint({
        blobs: [tool, this.env.SCRY_ENV ?? "unknown", uid],
        doubles: [1],
        indexes: [uid],
      });
    } catch {
      // Analytics is best-effort and must never affect the tool response.
    }
  }

  // --- Structured error responses ---
  // Returns a JSON object so the LLM can reason about whether to retry.
  private toolError(code: string, message: string, retryable = false) {
    return {
      content: [{ type: "text" as const, text: JSON.stringify({ error: code, message, retryable }) }],
      isError: true,
    };
  }

  /** Transport headers for every call to the search API; see search-api-headers.ts. */
  private searchApiHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return searchApiHeaders(this.env, { ...requestIdHeaders(), ...extra });
  }

  // --- Fetch with timeout ---
  // Wraps fetch with an AbortController timeout to prevent hanging on slow upstreams.
  private async fetchWithTimeout(
    url: string,
    options: RequestInit = {},
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Get a time-limited presigned URL for a screenshot.
   * Calls POST /api/image/presign on the Scry Next.js API.
   * The returned URL is publicly accessible (no auth required) until it expires.
   */
  private async getPresignedUrl(screenshotUrl: string): Promise<{ url: string; expiresAt: string } | null> {
    // search_components returns presigned URLs in its structuredContent, and the
    // tool description tells callers to feed a search result's screenshot_url
    // back in here. Signing an already-signed URL fails, so an agent following
    // the documented flow got SCREENSHOT_FETCH_FAILED (ISSUES.md #5). Pass those
    // straight through — they are already fetchable.
    if (isPresignedUrl(screenshotUrl)) {
      return { url: screenshotUrl, expiresAt: presignedExpiry(screenshotUrl) };
    }

    try {
      // The presign route derives the owning project from the key and checks
      // the caller against it, so it needs to know who the caller is.
      const response = await this.fetchWithTimeout(
        `${this.env.SCRY_SEARCH_API_URL}/api/image/presign`,
        {
          method: "POST",
          headers: this.searchApiHeaders({
            "Content-Type": "application/json",
            ...(await this.callerHeaders()),
          }),
          body: JSON.stringify({ path: screenshotUrl, expires_in: 3600 }),
        }
      );

      if (!response.ok) {
        this.logDiagnostic("getPresignedUrl", { status: response.status, success: false });
        return null;
      }

      const data = (await response.json()) as { url: string; expires_at: string };
      return { url: data.url, expiresAt: data.expires_at };
    } catch (err) {
      // Includes a missing SCRY_CALLER_ASSERTION_SECRET: presigning is
      // best-effort for thumbnails, but the cause must reach the logs.
      this.logDiagnostic("getPresignedUrl", { error: String(err), success: false });
      return null;
    }
  }

  /**
   * Call the Gemini REST API to generate an image from a text prompt.
   * Uses direct fetch() instead of the @google/genai SDK (incompatible with CF Workers).
   */
  private async generateImageViaGemini(
    prompt: string,
    options: { aspectRatio?: string; quality?: string; referenceImages?: string[] } = {},
    trace: { runId: string; call?: NonNullable<ImageCallTrace["call"]> } = { runId: currentRequestId() ?? mintRequestId() },
  ): Promise<{ base64: string; mimeType: string; model: string; usage: ImageTokenUsage | null }> {
    const { model, thinkingLevel } = options.quality === "quality" ? GEMINI_MODELS.quality : GEMINI_MODELS.fast;
    // Throws LlmGatewayConfigError (before any request) when the gateway is on
    // without its token; the handler reports that as SERVER_MISCONFIGURED.
    const route = llmRoute(this.env, "google-ai-studio", {
      svc: "mcp",
      feat: "generate_image",
      user: this.props?.firebaseUid ?? null,
      run: trace.runId,
    });

    // Build content parts — reference images first, then text prompt
    const parts: Array<Record<string, unknown>> = [];
    if (options.referenceImages) {
      for (const refImage of options.referenceImages) {
        const mimeMatch = refImage.match(/^data:(image\/\w+);base64,/);
        const refMimeType = mimeMatch?.[1] || "image/png";
        const raw = refImage.replace(/^data:image\/\w+;base64,/, "");
        parts.push({
          inlineData: {
            mimeType: refMimeType,
            data: raw,
          },
        });
      }
    }
    parts.push({ text: prompt });

    const generationConfig: Record<string, unknown> = {
      responseModalities: ["TEXT", "IMAGE"],
    };

    // The aspect ratio lives in generationConfig.imageConfig.aspectRatio. A
    // top-level generationConfig.aspect_ratio is not a Gemini field: the API
    // either rejects the request (400) or ignores it and returns 1:1.
    if (options.aspectRatio) {
      generationConfig.imageConfig = { aspectRatio: options.aspectRatio };
    }
    if (thinkingLevel) {
      generationConfig.thinkingConfig = { thinkingLevel };
    }

    const requestBody: Record<string, unknown> = {
      contents: [{ parts }],
      generationConfig,
    };

    // The key goes in x-goog-api-key, never the URL query: a URL can land in
    // gateway and proxy log rows, a header is not logged.
    const url = `${route.baseUrl}/v1beta/models/${model}:generateContent`;

    const call: NonNullable<ImageCallTrace["call"]> = {
      startMs: Date.now(),
      endMs: Date.now(),
      model,
      viaGateway: route.viaGateway,
      status: "error",
    };
    trace.call = call;

    let response: Response;
    try {
      response = await this.fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": this.env.GEMINI_API_KEY,
            ...route.headers,
          },
          body: JSON.stringify(requestBody),
        },
        IMAGE_GENERATION_TIMEOUT_MS,
      );
    } catch (err) {
      call.endMs = Date.now();
      call.error = err instanceof Error && err.name === "AbortError" ? "timeout" : String(err);
      throw err;
    }
    call.httpStatus = response.status;

    if (!response.ok) {
      await response.text(); // drain; the body can quote the prompt and is never logged
      call.endMs = Date.now();
      call.error = `HTTP ${response.status}`;
      // Gemini's error text can quote the prompt: never log it (fixed code + status only).
      this.logDiagnostic("generateImageViaGemini", { status: response.status, error: "GEMINI_API_ERROR", requestId: trace.runId });
      throw Object.assign(
        new Error(`Gemini API error (HTTP ${response.status}). Check server logs for details.`),
        { code: "GEMINI_API_ERROR", statusCode: response.status },
      );
    }

    const data = (await response.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            thought?: boolean;
            inlineData?: { mimeType: string; data: string };
          }>;
        };
        finishReason?: string;
      }>;
      usageMetadata?: GeminiUsage & Parameters<typeof parseGeminiUsage>[0];
    };
    call.endMs = Date.now();
    call.usage = data.usageMetadata ?? null;

    // Check for safety blocks
    const candidate = data.candidates?.[0];
    call.finishReason = candidate?.finishReason ?? null;
    if (!candidate || candidate.finishReason === "SAFETY") {
      call.status = "safety";
      call.error = "blocked by safety filters";
      throw Object.assign(
        new Error("Image generation was blocked by safety filters. Try rephrasing your prompt."),
        { code: "SAFETY_FILTERED" },
      );
    }

    // Thinking models can return drafts as "thought" parts: never show or keep those.
    const answerParts = (candidate.content?.parts ?? []).filter(p => !p.thought);
    const text = answerParts.map(p => p.text).filter(Boolean).join("\n");
    call.outputText = text || null;

    // Find the image part in the response
    const imagePart = answerParts.find(p => p.inlineData);
    if (!imagePart?.inlineData) {
      call.status = "no_image";
      call.error = "no image data in response";
      throw new Error("Gemini API returned no image data in response.");
    }
    call.status = "ok";
    call.outputMimeType = imagePart.inlineData.mimeType || "image/png";

    return {
      base64: imagePart.inlineData.data,
      mimeType: imagePart.inlineData.mimeType || "image/png",
      model,
      usage: parseGeminiUsage(data.usageMetadata),
    };
  }

  /**
   * Upload a generated image to R2 via the Scry Next.js API.
   * Returns the R2 key on success, null on failure (non-fatal).
   */
  private async uploadToR2(
    base64: string,
    mimeType: string,
    key: string,
  ): Promise<string | null> {
    try {
      const response = await this.fetchWithTimeout(
        `${this.env.SCRY_SEARCH_API_URL}/api/image/upload`,
        {
          method: "POST",
          headers: this.searchApiHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ key, data: base64, mimeType }),
        },
      );

      if (!response.ok) {
        this.logDiagnostic("uploadToR2", { status: response.status, key, success: false });
        return null;
      }

      this.logDiagnostic("uploadToR2", { key, success: true });
      return key;
    } catch (err) {
      this.logDiagnostic("uploadToR2", { error: String(err), key, success: false });
      return null;
    }
  }

  // --- AI credits (feature ai-credits): generate_image is paid by the caller ---

  /**
   * Hold the image's price on the caller's wallet before Gemini is called.
   * Returns the hold (refId null when nothing was held) or, in enforce mode,
   * the tool error to return instead of generating. See src/credits.ts for the
   * off / shadow / enforce semantics.
   */
  // One per Durable Object (= per user): caches the service-account token.
  private firestore: FirestoreReader | null = null;
  private walletCache: { wallet: ResolvedWallet; exp: number } | null = null;

  /**
   * The wallet this caller's personal actions are paid from (D1 revised: org
   * wallets, rule 3 without a project). Cached for 60 s so a burst of images
   * reads Firestore once; a changed active org applies within a minute.
   */
  private async callerWallet(): Promise<ResolvedWallet> {
    if (this.walletCache && Date.now() < this.walletCache.exp) return this.walletCache.wallet;
    this.firestore ??= new FirestoreReader(this.env);
    const wallet = await resolveCallerWallet(this.firestore, this.props.firebaseUid);
    this.walletCache = { wallet, exp: Date.now() + 60_000 };
    return wallet;
  }

  private async reserveImageCredits(
    quality: ImageQuality,
    requestId: string,
    ledgerKey: string,
  ): Promise<
    | { ok: true; refId: string | null; amount: number; wouldBlock: boolean; balance: CreditBalance | null; wallet: ResolvedWallet | null }
    | { ok: false; code: string; result: ReturnType<ScryMCP["toolError"]> }
  > {
    const mode = creditsMode(this.env);
    const none = { ok: true as const, refId: null, amount: 0, wouldBlock: false, balance: null, wallet: null };
    if (mode === "off") return none;
    // The ledger idempotency key is server-minted per call (ledgerKey), never the
    // request id: an inbound x-scry-request-id is caller-controlled, and reusing
    // one must not replay a hold or merge two charges.
    const refId = `mcp-image:${ledgerKey}`;
    try {
      const wallet = await this.callerWallet();
      const r = await new CreditsClient(this.env).reserve({
        walletId: wallet.walletId,
        task: IMAGE_CREDIT_TASK[quality],
        refId,
        actorUid: this.props.firebaseUid,
      });
      if (r.kind === "skipped") return none;
      if (r.kind === "held") {
        if (r.wouldBlock) this.logDiagnostic("credits", { requestId, op: "reserve", wouldBlock: true, available: r.balance?.available });
        return { ok: true, refId, amount: r.amount, wouldBlock: r.wouldBlock, balance: r.balance, wallet };
      }
      // 402 from the ledger (its own mode is enforce).
      this.logDiagnostic("credits", { requestId, op: "reserve", insufficient: true, needed: r.needed, available: r.available, mode });
      if (mode === "shadow") return none;
      const message = insufficientCreditsMessage(r, IMAGE_LABEL[quality], creditsPageUrl(this.env), wallet.orgName);
      return {
        ok: false,
        code: "INSUFFICIENT_CREDITS",
        result: {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              error: "INSUFFICIENT_CREDITS",
              message,
              retryable: false,
              needed: r.needed,
              available: r.available,
              resets_at: r.resetsAt,
              credits_url: creditsPageUrl(this.env),
              credits_wallet: wallet.walletId,
              ...(wallet.orgName ? { credits_org_name: wallet.orgName } : {}),
            }),
          }],
          isError: true,
        },
      };
    } catch (err) {
      if (!(err instanceof CreditsUnavailableError) && !(err instanceof WalletResolutionError)) throw err;
      this.logDiagnostic("credits", { requestId, op: "reserve", unavailable: true, error: err.message, mode });
      if (mode === "shadow") return none;
      return {
        ok: false,
        code: "CREDITS_UNAVAILABLE",
        result: this.toolError(
          "CREDITS_UNAVAILABLE",
          "Scry could not check your AI credits, so no image was generated and nothing was charged. Try again shortly.",
          true,
        ),
      };
    }
  }

  /** Charge a held image (success). Never throws; one retry, then the hold's 60-min expiry releases it. */
  private async settleImageCredits(refId: string, reason: string, requestId: string): Promise<CreditBalance | null> {
    const client = new CreditsClient(this.env);
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return await client.settle(refId, reason);
      } catch (err) {
        this.logDiagnostic("credits", { requestId, op: "settle", attempt, error: String(err) });
      }
    }
    return null;
  }

  /** Give a hold back in full (the image failed). Never throws; the 60-min expiry is the backstop. */
  private async releaseImageCredits(refId: string, requestId: string): Promise<void> {
    try {
      await new CreditsClient(this.env).release(refId, "failed, refunded");
    } catch (err) {
      this.logDiagnostic("credits", { requestId, op: "release", error: String(err) });
    }
  }

  /**
   * Call the stock service (feature stock-metasearch), modelled on callSearchAPI: service bearer, a signed
   * `scry-stock` caller assertion for the MCP user, the request id forwarded, a short overall timeout.
   * Never throws. Never puts the query, the bearer, a header or the response body in a log line or an error
   * message (G1, G7): failures map to fixed text per status.
   */
  private async callStockAPI(body: Record<string, unknown>): Promise<{ ok: true; result: StockResult } | { ok: false; failure: StockFailure }> {
    const start = Date.now();
    const baseUrl = this.env.STOCK_SERVICE_URL?.trim().replace(/\/$/, "");
    const token = this.env.STOCK_SERVICE_TOKEN;
    if (!baseUrl || !token) {
      this.logDiagnostic("callStockAPI", { error: "not_configured", success: false });
      return { ok: false, failure: STOCK_MISCONFIGURED_FAILURE };
    }
    let assertion: string;
    try {
      assertion = await this.stockAssertion.get(this.env.SCRY_CALLER_ASSERTION_SECRET, this.props.firebaseUid);
    } catch {
      this.logDiagnostic("callStockAPI", { error: "assertion", success: false });
      return { ok: false, failure: STOCK_MISCONFIGURED_FAILURE };
    }
    // One deadline covers the request AND the body read: fetchWithTimeout clears its timer once the headers
    // arrive, which would leave a stalled body unbounded (F31).
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), STOCK_TIMEOUT_MS);
    let response: Response;
    let raw: string;
    try {
      response = await fetch(`${baseUrl}/v1/search`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          [CALLER_ASSERTION_HEADER]: assertion,
          ...requestIdHeaders(),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        clearTimeout(timer);
        this.logDiagnostic("callStockAPI", { status: response.status, latencyMs: Date.now() - start, success: false });
        return { ok: false, failure: mapStockError(response.status, response.headers.get("Retry-After")) };
      }
      raw = await readBodyCapped(response, controller.signal);
    } catch (err) {
      controller.abort(); // release the connection on any failure
      if (err instanceof StockBodyTooLargeError) {
        this.logDiagnostic("callStockAPI", { error: "body_too_large", latencyMs: Date.now() - start, success: false });
        return { ok: false, failure: STOCK_TOO_LARGE_FAILURE };
      }
      const timeout = err instanceof StockBodyDeadlineError || (err instanceof Error && err.name === "AbortError");
      // Fixed words only: a fetch error text is not logged.
      this.logDiagnostic("callStockAPI", { error: timeout ? "timeout" : "unreachable", latencyMs: Date.now() - start, success: false });
      return { ok: false, failure: timeout ? STOCK_TIMEOUT_FAILURE : STOCK_UNREACHABLE_FAILURE };
    } finally {
      clearTimeout(timer);
    }
    let result: StockResult | null = null;
    try {
      result = normaliseResponse(JSON.parse(raw));
    } catch {
      result = null;
    }
    if (!result) {
      this.logDiagnostic("callStockAPI", { status: response.status, latencyMs: Date.now() - start, success: false });
      return { ok: false, failure: STOCK_BAD_RESPONSE_FAILURE };
    }
    this.logDiagnostic("callStockAPI", { resultCount: result.items.length, latencyMs: Date.now() - start, success: true });
    return { ok: true, result };
  }

  /** Helper to call the Scry search API and return both text content and structuredContent for widgets */
  private async callSearchAPI(body: Record<string, unknown>) {
    const start = Date.now();

    let callerHeaders: Record<string, string>;
    try {
      callerHeaders = await this.callerHeaders();
    } catch (err) {
      // Fail closed and say why. Searching without an identity would return
      // public projects only, which looks like "no results" to the agent and
      // hides a missing secret indefinitely.
      this.logDiagnostic("callSearchAPI", { error: String(err), success: false });
      return this.toolError(
        "SERVER_MISCONFIGURED",
        "The Scry MCP server cannot sign its caller assertion (SCRY_CALLER_ASSERTION_SECRET is not set). Ask the operator to configure it.",
        false,
      );
    }

    const response = await this.fetchWithTimeout(
      `${this.env.SCRY_SEARCH_API_URL}/api/search`,
      {
        method: "POST",
        headers: this.searchApiHeaders({
          "Content-Type": "application/json",
          ...callerHeaders,
        }),
        body: JSON.stringify(body),
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      this.logDiagnostic("callSearchAPI", { status: response.status, latencyMs: Date.now() - start, success: false });

      const { code: statusCode, retryable } = classifySearchApiError(response.status);
      // Prefer the API's own code (INVALID_SCOPE, PROJECT_HAS_NO_ORG,
      // PROJECT_REQUIRED, INVALID_CALLER_ASSERTION, ...) so the agent can
      // branch on the cause rather than on a bare status.
      const errorCode = upstreamErrorCode(errorText) ?? statusCode;

      // Image search is paid (1 credit) by the caller; the search API answers
      // 402 insufficient_credits at zero. Same copy as generate_image.
      if (response.status === 402) {
        const detail = insufficientCreditsDetail(errorText);
        if (detail) {
          return this.toolError(
            "INSUFFICIENT_CREDITS",
            insufficientCreditsMessage(detail, "Image search", creditsPageUrl(this.env)),
            false,
          );
        }
      }

      return this.toolError(
        errorCode,
        `Search API returned ${response.status}: ${errorText}`,
        retryable,
      );
    }

    // The search API enforces project access (ACCESS_DENIED otherwise), so a
    // 2xx for a project_id means the caller may read it: only now may the
    // request line name the project.
    confirmProjectAccess(body.project_id);

    const data = (await response.json()) as {
      results: Array<{
        id: string;
        score: number;
        component_name?: string;
        searchable_text?: string;
        json_content?: Record<string, unknown>;
        screenshot_url?: string;
        project_id?: string;
        /** Set by the search API when the hit came from a different project. */
        crossProject?: boolean;
        /**
         * Provenance and freshness, decided by the search API (P13a). Every
         * member is absent when unknown; none is ever inferred here.
         */
        build_id?: string;
        build_sha?: string;
        story_id?: string;
        indexed_at?: string;
        latest_build_id?: string;
        freshness?: string;
        freshness_reason?: string;
        /**
         * How many indexed copies of this screen the row stands for (feature
         * search-dedup). Absent from an API that predates it.
         */
        version_count?: number;
        /** Snip hits only (feature searchable-snips): decided by the search API; read via extractSnipHit. */
        source?: string;
        captureId?: string;
        takenBy?: string;
        takenAt?: string;
      }>;
      /** Rows folded away as older copies of a returned screen. Absent from an older API. */
      duplicates_collapsed?: number;
      pagination: { page: number; limit: number; total: number; total_pages?: number };
      /** The scope that answered — always the one requested. Absent without project_id. */
      scope?: string;
      /** True only when scope was "org" and rows from other projects are present. */
      widenedToOrg?: boolean;
      /** Sibling projects left out of an org search, as counts only. */
      excluded?: { not_discoverable?: number; unauthorised?: number };
    };

    this.logDiagnostic("callSearchAPI", {
      resultCount: data.results.length,
      total: data.pagination.total,
      latencyMs: Date.now() - start,
      success: true,
    });

    // Extract screenshot URLs for presigning (for widget thumbnails)
    const screenshotUrls = data.results.map(r => {
      const jc = r.json_content as Record<string, unknown> | undefined;
      return r.screenshot_url || (jc?.screenshotR2Url as string | undefined);
    });

    // Batch-generate presigned URLs in parallel for all results with screenshots
    const presignResults = await Promise.all(
      screenshotUrls.map(url => url ? this.getPresignedUrl(url) : Promise.resolve(null))
    );

    // What the caller asked for, as the API will have applied it. Only used to
    // word the version line; the counts themselves come from the API.
    const versionsMode: VersionsMode = body.versions === "all" ? "all" : DEFAULT_VERSIONS;

    // Format results for readability in Claude (text content, backward compat).
    // Split into two small helpers (identity/source vs. links/provenance) so
    // neither carries every optional field's branch on its own (sonarjs
    // cognitive-complexity) — behavior is identical to one flat function.
    type SearchResultRow = (typeof data.results)[number];
    type SearchResultMeta = ReturnType<typeof extractResultMetadata>;

    const formatResultIdentityLines = (r: SearchResultRow, i: number, meta: SearchResultMeta): string[] => {
      // adobe-bridge-investigation: an image row in a visual collection says so and shows its
      // author's keywords; it has no component, source path or story to show.
      if (meta.visual) return formatVisualIdentityLines(i, r, { description: meta.description, visual: meta.visual });
      // feature searchable-snips: a screen capture shared with the caller. The API already decided access.
      // Its name and text are vision-model text about someone else's screenshot: quoted, bounded, one line.
      const snip = extractSnipHit(r as unknown as Record<string, unknown>);
      if (snip) return formatSnipIdentityLines(i, r, snip, meta.description);
      const lines = [`${i + 1}. **${r.component_name || r.id}** (score: ${r.score?.toFixed(3)})`];
      if (meta.description) lines.push(`   ${meta.description}`);
      else if (r.searchable_text) lines.push(`   ${r.searchable_text}`);
      // feature capture-sources: which platform this came from, when it is
      // not the legacy web default (e.g. "Platform: React Native · iOS").
      if (meta.platformLabel) lines.push(`   Platform: ${meta.platformLabel}`);
      // Source path is what makes a result actionable — an agent cannot import
      // the component without it, so keep it directly under the name. The
      // line number, when the row has one, replaces the Storybook link a
      // native story has none of (G5).
      if (meta.sourcePath) {
        const sourceLineSuffix = meta.sourceLine ? `:${meta.sourceLine}` : "";
        lines.push(`   Source: ${meta.sourcePath}${sourceLineSuffix}`);
      }
      if (meta.storyPath && meta.storyPath !== meta.sourcePath) {
        lines.push(`   Story file: ${meta.storyPath}`);
      }
      if (meta.storyTitle) {
        lines.push(meta.variant
          ? `   Story: ${meta.storyTitle} / ${meta.variant}`
          : `   Story: ${meta.storyTitle}`);
      }
      return lines;
    };

    // A visual row or a snip hit has no component links or tags to show (bundle/model text, never printed unquoted).
    const hasComponentLinks = (r: SearchResultRow, meta: SearchResultMeta): boolean =>
      !meta.visual && extractSnipHit(r as unknown as Record<string, unknown>) === undefined;

    // Build provenance and version count of a story hit. A snip hit has no build, so it gets neither a
    // "build unknown" line nor a version line; its snip line under the name says how to open it (feature searchable-snips).
    const formatResultBuildLines = (r: SearchResultRow): string[] => {
      const row = r as unknown as Record<string, unknown>;
      if (extractSnipHit(row)) return [];
      const provenance = extractProvenance(row);
      const lines = [`   ${formatProvenanceLine(provenance)}`];
      // How many indexed copies of this screen the row stands for. Absent
      // (an API without dedup) renders nothing rather than "1".
      const versionLine = formatVersionLine(
        extractVersionCount(row),
        versionsMode,
        provenance.buildSha?.slice(0, 7) ?? provenance.buildId,
      );
      if (versionLine) lines.push(`   ${versionLine}`);
      return lines;
    };

    const formatResultLinkLines = (r: SearchResultRow, meta: SearchResultMeta): string[] => {
      const lines: string[] = [];
      // A visual row has no Figma, GitHub or Storybook link and no tags to show: those fields are
      // author-controlled text in its bundle, so they are left out rather than printed unquoted.
      if (hasComponentLinks(r, meta)) {
        if (meta.figmaUrl) lines.push(`   Figma: ${meta.figmaUrl}`);
        if (meta.githubUrl) lines.push(`   GitHub: ${meta.githubUrl}`);
        if (meta.storybookUrl) lines.push(`   Storybook: ${meta.storybookUrl}`);
        if (meta.tags?.length) lines.push(`   Tags: ${meta.tags.join(", ")}`);
      }
      // Which build this came from and whether it is the current one. Always
      // rendered, including as "build unknown · unknown": a result an agent
      // cannot date is a result it should not treat as current, and silence
      // reads as currency (roadmap-open-questions-code-answers.md B.1).
      lines.push(...formatResultBuildLines(r));
      const screenshotUrl = r.screenshot_url || meta.screenshotUrl;
      if (screenshotUrl) lines.push(`   Screenshot: ${screenshotUrl}`);
      if (r.project_id) lines.push(`   Project: ${r.project_id}`);
      // A bare project id tells an agent nothing about whether the component is
      // reachable from the repo it is editing. Say it outright: a component in
      // another team's app is findable but not necessarily importable, and a
      // confident import of one produces a build error, not a missing feature.
      if (r.crossProject) lines.push(meta.visual ? VISUAL_CROSS_PROJECT_WARNING : CROSS_PROJECT_WARNING);
      return lines;
    };

    const formatted = data.results.map((r, i) => {
      const jc = r.json_content as Record<string, unknown> | undefined;
      const meta = extractResultMetadata(jc);
      return [...formatResultIdentityLines(r, i, meta), ...formatResultLinkLines(r, meta)].join("\n");
    });

    // "9 screens, 11 older versions hidden": rows on this page equal previews.
    const duplicatesCollapsed = extractDuplicatesCollapsed(data.duplicates_collapsed);
    const collapsedSentence = formatCollapsedSentence(data.results.length, duplicatesCollapsed);
    const summary = withScopeNotice(
      `Found ${data.pagination.total} results (page ${data.pagination.page}/${data.pagination.total_pages || 1})` +
        (collapsedSentence ? ` — ${collapsedSentence}` : ""),
      {
        scope: data.scope,
        widenedToOrg: data.widenedToOrg,
        crossProjectCount: data.results.filter(r => r.crossProject).length,
        resultCount: data.results.length,
        excluded: data.excluded,
      },
    );

    // Build structuredContent for widget rendering — use presigned URLs for images
    const widgetResults = data.results.map((r, i) => {
      const meta = extractResultMetadata(r.json_content as Record<string, unknown> | undefined);
      const provenance = extractProvenance(r as unknown as Record<string, unknown>);
      // A visual row's author-controlled strings are escaped, bounded and one-line here too: most hosts
      // hand structuredContent to the model, so it is not a side door around the quoted text.
      const snip = extractSnipHit(r as unknown as Record<string, unknown>);
      let visualText: ReturnType<typeof visualStructuredText> | undefined;
      if (meta.visual) visualText = visualStructuredText(r, { description: meta.description, visual: meta.visual });
      else if (snip) visualText = snipStructuredText(r, meta.description);
      return {
        name: visualText?.name ?? (r.component_name || r.id),
        score: r.score,
        screenshotUrl: presignResults[i]?.url,
        searchableText: visualText ? visualText.searchableText : r.searchable_text,
        description: visualText ? visualText.description : meta.description,
        // Component fields stay absent for a visual row (they are bundle-author text, not shown in the text either).
        sourcePath: visualText ? undefined : meta.sourcePath,
        storyPath: visualText ? undefined : meta.storyPath,
        storyTitle: visualText ? undefined : meta.storyTitle,
        variant: visualText ? undefined : meta.variant,
        figmaUrl: visualText ? undefined : meta.figmaUrl,
        githubUrl: visualText ? undefined : meta.githubUrl,
        storybookUrl: visualText ? undefined : meta.storybookUrl,
        tags: visualText ? undefined : meta.tags,
        // feature capture-sources: absent for the legacy web default.
        platform: meta.platform,
        sourceType: meta.sourceType,
        platformLabel: meta.platformLabel,
        // A visual (non-UI) row only: absent for every UI row.
        ...(meta.visual ? { profile: "visual" as const, ...meta.visual, untrustedText: VISUAL_UNTRUSTED_NOTE } : {}),
        projectId: r.project_id,
        crossProject: r.crossProject === true,
        // Same values the text output renders, unrolled so a widget does not
        // have to parse a sentence. Absent members stay absent.
        buildId: provenance.buildId,
        buildSha: provenance.buildSha,
        storyId: provenance.storyId,
        indexedAt: provenance.indexedAt,
        latestBuildId: provenance.latestBuildId,
        freshness: provenance.freshness,
        freshnessReason: provenance.freshnessReason,
        // Indexed copies of this screen the row stands for; absent when the
        // API did not say.
        versionCount: extractVersionCount(r as unknown as Record<string, unknown>),
        // feature searchable-snips: source / captureId / takenBy / takenAt on snip hits only; absent otherwise.
        ...snip,
      };
    });

    return {
      content: [{ type: "text" as const, text: `${summary}\n\n${formatted.join("\n\n")}` }],
      structuredContent: {
        results: widgetResults,
        summary,
        scope: data.scope,
        widenedToOrg: data.widenedToOrg === true,
        versions: versionsMode,
        duplicatesCollapsed,
      },
    };
  }

  /** Whether this session was opened by `uid` (src/lib/session-owner.ts). False for a session never opened. */
  async isSessionOwner(uid: string): Promise<boolean> {
    const props = await this.ctx.storage.get<AuthProps>("props");
    return props?.firebaseUid === uid;
  }

  private readonly chatRequests = new ChatRequests(id => this.getWebSocketForResponseID(id) ?? this.getWebSocket());

  /** Internal RPC from the authenticated edge on response cancellation. No message, listener or tool arguments. */
  async closeChatStream(tag: string) {
    for (const ws of this.ctx.getWebSockets(tag)) {
      this.chatRequests.close(ws);
      ws.close(1000, "Stream closed");
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean) {
    this.chatRequests.close(ws);
    return super.webSocketClose(ws, code, reason, wasClean);
  }

  override async webSocketError(ws: WebSocket, error: unknown) {
    this.chatRequests.close(ws);
    return super.webSocketError(ws, error);
  }

  /** simulator_add_picture is listed in this session, so generate_image may point at it. */
  private pictureToolListed = false;

  private async simulatorListed(): Promise<boolean> {
    try {
      const uid = this.props?.firebaseUid;
      const client = this.dashboardAgentClient(ACCESS_TIMEOUT_MS);
      if (!uid || !client) return false;
      return await simulatorAccess({
        storage: this.ctx.storage,
        uid,
        ask: () => client.simulatorProjects(),
        onFailure: status => getLogger(this.env).warn("simulator access check failed", { err_code: errCodeOf(`dashboard_${status}`, "dashboard") }),
      });
    } catch {
      // Never stops the rest of the server from starting.
      return false;
    }
  }

  async init() {
    // Every tool registered below gets a request id, error-body request_id and
    // an end-of-call request line (src/lib/tool-request.ts).
    // Also (feature mcp-analytics) one vendor-neutral event per call to the sinks named in ANALYTICS_SINKS,
    // and the optional `context` / `conversation_id` arguments on every tool (src/analytics/).
    this.analytics = createAnalyticsFromEnv(this.env, {
      logger: () => getLogger(this.env),
      waitUntil: p => this.ctx.waitUntil(p),
      onError: sink => this.analyticsFailed(sink),
      warn: (msg, code) => this.analyticsWarn(msg, code),
    });
    // ANALYTICS_AGENT_ARGS="on" (production and staging since 2026-10-08) is what makes analytics visible to agents; off, events still flow.
    const agentArgs = agentArgsEnabled(this.env);
    instrumentToolRegistration(this.server, {
      logger: getLogger(this.env),
      identify: () => ({ uid: this.props?.firebaseUid, salt: (this.env as LogEnv).SCRY_LOG_SALT, env: this.env.SCRY_ENV }),
      analytics: this.analytics,
      injectArgs: agentArgs,
      session: () => this.sessionInfo(),
      serverBuild: this.env.SCRY_COMMIT,
    });

    // --- Register widget resources (MCP Apps UI) ---
    // Matching the mcp-app-workers-template pattern: server.registerResource() directly,
    // CSP only on the read response, not on the registration config.
    const csp = {
      resourceDomains: [R2_SCREENSHOT_DOMAIN, R2_SCREENSHOT_DOMAIN_PATH_STYLE, "data:"],
      connectDomains: [R2_SCREENSHOT_DOMAIN, R2_SCREENSHOT_DOMAIN_PATH_STYLE],
      "img-src": [R2_SCREENSHOT_DOMAIN, R2_SCREENSHOT_DOMAIN_PATH_STYLE, "data:"],
    };

    this.server.registerResource(
      "Search Results Widget",
      SEARCH_RESULTS_WIDGET_URI,
      { mimeType: RESOURCE_MIME_TYPE },
      async (uri) => {
        const html = await loadHtml(this.env.ASSETS, "/search-results-widget.html");
        return {
          contents: [{
            uri: uri.href,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: { ui: { csp } },
          }],
        };
      }
    );

    this.server.registerResource(
      "Screenshot Widget",
      SCREENSHOT_WIDGET_URI,
      { mimeType: RESOURCE_MIME_TYPE },
      async (uri) => {
        const html = await loadHtml(this.env.ASSETS, "/screenshot-widget.html");
        return {
          contents: [{
            uri: uri.href,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: { ui: { csp } },
          }],
        };
      }
    );

    this.server.registerResource(
      "Generated Image Widget",
      GENERATED_IMAGE_WIDGET_URI,
      { mimeType: RESOURCE_MIME_TYPE },
      async (uri) => {
        const html = await loadHtml(this.env.ASSETS, "/generated-image-widget.html");
        return {
          contents: [{
            uri: uri.href,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: { ui: { csp } },
          }],
        };
      }
    );

    // --- search_components: text-based search over the Scry component vector DB ---
    registerAppTool(
      this.server,
      "search_components",
      {
        description: [
          "Search for UI components by text query.",
          "Uses semantic (dense) and keyword (BM25 sparse) hybrid search across the Scry component database.",
          "Returns component names, relevance scores, metadata, Figma/GitHub/Storybook links, and screenshot URLs.",
          "Results can include snips (screen captures) shared with you; open one with get_capture.",
          "",
          "",
          "Scope — read this before searching:",
          "- Pass project_id whenever you know it. Results are then only that project's components.",
          "- You can usually find it without asking: look in the repository for",
          "  .scry/config.json, .storybook-deployer.json, or a SCRY_PROJECT_ID entry in .env",
          "  or CI config. Prefer reading it from the repo over asking the user for an ID.",
          "- scope: 'project' (default) searches only project_id and NEVER widens — an empty",
          "  result means this project has no match, not that the search fell back elsewhere.",
          "- scope: 'org' also returns components from other projects in the same organisation,",
          "  but only from projects whose owners opted in to discovery AND that this account can",
          "  read. Those results are marked ⚠ and may not be importable from this repo. Use it",
          "  deliberately, e.g. 'does this already exist anywhere in our design system?'.",
          "- WITHOUT project_id the search is NOT limited to the current project. It spans",
          "  every project readable by the authenticated account, so results may come from",
          "  unrelated codebases and are not safe to import from. Only omit it deliberately,",
          "  when the intent is to search broadly. scope: 'org' requires project_id.",
          "- Check the projectId on each result before acting on it.",
          "",
          "Versions:",
          "- Every build of a project indexes its screens again, so one screen can exist many times.",
          "  By default (versions: 'latest') you get ONE result per screen, the newest indexed copy;",
          "  its 'Versions: N indexed' line / versionCount says how many copies exist, and the summary",
          "  says how many older versions were hidden. Screens that exist only in an older build are",
          "  still returned (marked stale). Pass versions: 'all' to list every indexed version.",
          "",
          "Visual collections:",
          "- A project can hold images instead of UI (photos, illustrations, brand assets, for example imported",
          "  from Adobe Bridge). Those results are marked 'Image (visual collection)' and carry the author's",
          "  keywords, rating, label and creator; they have no source path or story.",
          "- Pass source: 'x-adobe-bridge' to return only those rows. Omit source for UI projects: nothing changes.",
          "",
          "Constraints:",
          "- Query must be 1–500 characters",
          "- Returns max 50 results per page",
          "- Use get_component_screenshot to view a result's screenshot image",
          "- sourcePath is the component to import; storyPath is the .stories file it was captured from",
          "",
          "Failure modes:",
          "- RATE_LIMITED: Too many requests. Wait and retry.",
          "- SEARCH_API_5xx: Upstream error. Retry once.",
          "- VALIDATION_ERROR / INVALID_SCOPE: Bad input. Fix parameters and retry.",
          "- PROJECT_HAS_NO_ORG: scope 'org' on a project with no organisation. Use scope 'project'.",
          "- PROJECT_REQUIRED: scope 'org' without project_id. Supply project_id.",
          "- ACCESS_DENIED: the account cannot read project_id. Do not retry with other ids.",
          "- SERVER_MISCONFIGURED / INVALID_CALLER_ASSERTION: server-side identity problem. Report it; do not retry.",
        ].join("\n"),
        inputSchema: {
          query: z.string().min(1).max(MAX_QUERY_LENGTH).describe("Text search query (e.g. 'primary button', 'date picker', 'navigation bar')"),
          limit: z.number().min(1).max(50).default(10).describe("Max results to return (1–50)"),
          page: z.number().min(1).default(1).describe("Page number for pagination"),
          project_id: z.string().max(MAX_PROJECT_ID_LENGTH).optional().describe(
            "Restrict results to one project. Look for it in the repository " +
            "(.scry/config.json, .storybook-deployer.json, SCRY_PROJECT_ID) rather than " +
            "asking the user. Omitting this searches EVERY project the account can read, " +
            "not just the current one."
          ),
          scope: z.enum(SEARCH_SCOPES).default("project").describe(
            "'project' (default): only project_id, never widens. 'org': also include other " +
            "projects in the same organisation that opted in to discovery and that you can read; " +
            "their results are marked crossProject. Requires project_id."
          ),
          versions: z.string().max(16).default(DEFAULT_VERSIONS).describe(
            "'latest' (default): one result per screen, the newest indexed copy, each saying how many " +
            "versions exist (versionCount). 'all': every indexed version of every screen, as before. " +
            "Any other value is rejected by the search API (INVALID_VERSIONS)."
          ),
          source: z.string().max(MAX_SOURCE_LENGTH).regex(SOURCE_SHAPE).optional().describe(
            "Only rows of this capture source kind. Use 'x-adobe-bridge' for images imported from " +
            "Adobe Bridge (a visual collection). Omit it for UI projects: nothing changes."
          ),
        },
        _meta: {
          ui: { resourceUri: SEARCH_RESULTS_WIDGET_URI },
        },
      },
      async ({ query, limit, page, project_id, scope, versions, source }) => {
        this.log("search_components", {});
        if (!this.checkRateLimit()) {
          this.logDiagnostic("search_components", { rateLimited: true });
          return this.toolError("RATE_LIMITED", "Too many requests. Please wait a moment and try again.", true);
        }

        this.logDiagnostic("search_components", { queryLength: query.length, limit, page, hasProjectId: !!project_id, scope, versionsAll: versions === "all", hasSource: !!source });

        return this.callSearchAPI({
          text: query,
          limit,
          page,
          project_id,
          scope,
          versions,
          ...(source ? { source } : {}),
        });
      }
    );

    // --- search_by_image: image-based visual similarity search ---
    registerAppTool(
      this.server,
      "search_by_image",
      {
        description: [
          "Search for visually similar UI components by providing a base64-encoded image.",
          "Uses image embeddings for visual similarity matching via Jina Embeddings v4.",
          "Can be combined with a text query for hybrid (text + visual) search.",
          "Results can include snips (screen captures) shared with you; open one with get_capture.",
          "",
          "Scope: same rules as search_components — scope 'project' (default) searches only",
          "project_id and never widens; scope 'org' also returns opted-in, readable sibling",
          "projects' components, marked ⚠. scope 'org' requires project_id.",
          "",
          "Versions: same rules as search_components — by default one result per screen (the newest",
          "indexed copy, with its version count); pass versions: 'all' to list every indexed version.",
          "",
          "Visual collections: rows that are images (for example imported from Adobe Bridge) are marked",
          "'Image (visual collection)'. Pass source: 'x-adobe-bridge' to return only those; omit it for UI projects.",
          "",
          "Constraints:",
          "- Image must be base64-encoded PNG or JPG, under 10MB",
          "- Can include data URI prefix (data:image/png;base64,...) or raw base64",
          "- Returns max 50 results per page",
          "",
          "Failure modes:",
          "- RATE_LIMITED: Too many requests. Wait and retry.",
          "- VALIDATION_ERROR: Image too large or invalid format.",
          "- INVALID_SCOPE / PROJECT_HAS_NO_ORG / PROJECT_REQUIRED: fix scope or project_id.",
          "- SEARCH_API_5xx: Upstream error. Retry once.",
        ].join("\n"),
        inputSchema: {
          image: z.string().describe("Base64-encoded image (PNG/JPG, max 10MB). Can include data URI prefix or raw base64."),
          query: z.string().max(MAX_QUERY_LENGTH).optional().describe("Optional text query to combine with image search for hybrid results"),
          limit: z.number().min(1).max(50).default(10).describe("Max results to return (1–50)"),
          page: z.number().min(1).default(1).describe("Page number for pagination"),
          project_id: z.string().max(MAX_PROJECT_ID_LENGTH).optional().describe("Filter results to a specific project ID"),
          scope: z.enum(SEARCH_SCOPES).default("project").describe(
            "'project' (default): only project_id, never widens. 'org': also include opted-in, " +
            "readable sibling projects; their results are marked crossProject. Requires project_id."
          ),
          versions: z.string().max(16).default(DEFAULT_VERSIONS).describe(
            "'latest' (default): one result per screen, the newest indexed copy, each saying how many " +
            "versions exist (versionCount). 'all': every indexed version of every screen, as before. " +
            "Any other value is rejected by the search API (INVALID_VERSIONS)."
          ),
          source: z.string().max(MAX_SOURCE_LENGTH).regex(SOURCE_SHAPE).optional().describe(
            "Only rows of this capture source kind. Use 'x-adobe-bridge' for images imported from " +
            "Adobe Bridge (a visual collection). Omit it for UI projects: nothing changes."
          ),
        },
        _meta: {
          ui: { resourceUri: SEARCH_RESULTS_WIDGET_URI },
        },
      },
      async ({ image, query, limit, page, project_id, scope, versions, source }) => {
        this.log("search_by_image", {});
        if (!this.checkRateLimit()) {
          this.logDiagnostic("search_by_image", { rateLimited: true });
          return this.toolError("RATE_LIMITED", "Too many requests. Please wait a moment and try again.", true);
        }

        // Validate image size (base64 is ~33% larger than binary, so 10MB base64 ≈ 7.5MB image)
        if (image.length > MAX_IMAGE_BASE64_BYTES) {
          return this.toolError("VALIDATION_ERROR", `Image too large (${(image.length / 1024 / 1024).toFixed(1)}MB). Max 10MB base64.`, false);
        }

        this.logDiagnostic("search_by_image", { imageSize: image.length, hasQuery: !!query, limit, page, scope, versionsAll: versions === "all", hasSource: !!source });

        return this.callSearchAPI({
          image,
          text: query,
          limit,
          page,
          project_id,
          scope,
          versions,
          ...(source ? { source } : {}),
        });
      }
    );

    // --- get_component_screenshot: fetch a component screenshot as an image ---
    // Returns BOTH an MCP image content block (for clients that support it, e.g. Claude)
    // AND a presigned URL as text (for clients that don't support image blocks, e.g. ChatGPT).
    // This dual-return strategy ensures the tool works across all MCP clients.
    registerAppTool(
      this.server,
      "get_component_screenshot",
      {
        description: [
          "Fetch a component screenshot image so you can see it.",
          "Use this after search_components or search_by_image to view the actual screenshot of a specific result.",
          "Returns the image directly (as an image content block) plus a temporary presigned URL.",
          "",
          "Constraints:",
          "- The screenshot_url must come from a search result's screenshot_url field",
          "- Presigned URLs expire after 1 hour",
          "",
          "Failure modes:",
          "- SCREENSHOT_FETCH_FAILED: Could not fetch the image or generate URL. The screenshot may not exist.",
          "- RATE_LIMITED: Too many requests. Wait and retry.",
        ].join("\n"),
        inputSchema: {
          screenshot_url: z.string().min(1).describe("The screenshot_url value from a search result"),
          component_name: z.string().optional().describe("Component name (for labeling the response)"),
        },
        _meta: {
          ui: { resourceUri: SCREENSHOT_WIDGET_URI },
        },
      },
      async ({ screenshot_url, component_name }) => {
        this.log("get_component_screenshot", {});
        if (!this.checkRateLimit()) {
          this.logDiagnostic("get_component_screenshot", { rateLimited: true });
          return this.toolError("RATE_LIMITED", "Too many requests. Please wait a moment and try again.", true);
        }

        const start = Date.now();

        // Get a presigned R2 URL, then fetch image bytes from it
        const presignResult = await this.getPresignedUrl(screenshot_url);

        if (!presignResult) {
          this.logDiagnostic("get_component_screenshot", { hasImage: false, hasPresignedUrl: false, latencyMs: Date.now() - start });
          return this.toolError(
            "SCREENSHOT_FETCH_FAILED",
            `Could not generate presigned URL for: ${screenshot_url}`,
            true,
          );
        }

        // Fetch image bytes from the presigned URL for inline display
        let imageResult: { base64: string; mimeType: string } | null = null;
        try {
          const response = await this.fetchWithTimeout(presignResult.url);
          if (response.ok) {
            const buffer = await response.arrayBuffer();
            const mimeType = response.headers.get("content-type") || "image/png";
            const base64 = arrayBufferToBase64(buffer);
            imageResult = { base64, mimeType };
          }
        } catch (err) {
          this.logDiagnostic("get_component_screenshot", { imageError: String(err) });
          // Image fetch failed — still return the presigned URL
        }

        this.logDiagnostic("get_component_screenshot", {
          hasImage: !!imageResult,
          hasPresignedUrl: true,
          latencyMs: Date.now() - start,
        });

        const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];

        // Label
        if (component_name) {
          content.push({ type: "text", text: `Screenshot of **${component_name}**:` });
        }

        // Image content block (works in Claude Desktop and other clients with image support)
        if (imageResult) {
          content.push({
            type: "image",
            data: imageResult.base64,
            mimeType: imageResult.mimeType,
          });
        }

        // Presigned URL as text (works in all clients — URL is accessible without auth)
        content.push({
          type: "text",
          text: `Screenshot URL (expires ${presignResult.expiresAt}): ${presignResult.url}`,
        });

        return {
          content,
          structuredContent: {
            screenshot: {
              url: presignResult.url,
              componentName: component_name,
              mimeType: imageResult?.mimeType || "image/png",
            },
          },
        };
      }
    );

    // --- generate_image: AI image generation via Gemini ---
    // Generates an image from a text prompt, persists to R2, returns dual-format response.
    // Follows the same pattern as get_component_screenshot: base64 + presigned URL + structuredContent.
    registerAppTool(
      this.server,
      "generate_image",
      {
        description: [
          "Generate a UI image from a text prompt using AI (Google Gemini).",
          "Returns the generated image directly (as an image content block) plus a persistent presigned URL.",
          "Use this to create UI mockups, icons, buttons, or any visual asset described in text.",
          "Supports multiple reference images via reference_images array.",
          "",
          "Constraints:",
          "- Prompt must be 1–4000 characters",
          "- Reference image(s) must each be under 10MB base64",
          "- Generation takes 10–30 seconds",
          ...(creditsMode(this.env) === "off" ? [] : [
            `- Uses the caller's Scry AI credits: ${IMAGE_CREDIT_PRICE.fast} (fast) or ${IMAGE_CREDIT_PRICE.quality} (quality) per image; failed images are refunded`,
          ]),
          "",
          "Failure modes:",
          "- RATE_LIMITED: Too many requests. Wait and retry.",
          "- SAFETY_FILTERED: Prompt was blocked by safety filters. Rephrase and retry.",
          "- GEMINI_API_ERROR: Upstream error. Retry once for 5xx errors.",
          "- VALIDATION_ERROR: Bad input. Fix parameters and retry.",
          ...(creditsMode(this.env) === "off" ? [] : [
            "- INSUFFICIENT_CREDITS: Not enough AI credits. Do not retry; tell the user (the message has the credits link). A 'fast' image costs less than 'quality'.",
            "- CREDITS_UNAVAILABLE: Credits could not be checked; nothing was charged. Retry once.",
          ]),
        ].join("\n"),
        inputSchema: {
          prompt: z.string().min(1).max(MAX_PROMPT_LENGTH).describe("Description of the image to generate (e.g. 'A blue primary button with rounded corners')"),
          aspect_ratio: z.enum(VALID_ASPECT_RATIOS).optional().describe("Image aspect ratio. If omitted, the model picks the shape"),
          quality: z.enum(VALID_QUALITY_PRESETS).optional().describe("Generation quality: 'fast' (Nano Banana 3, the default) or 'quality' (Nano Banana Pro)"),
          reference_image: z.string().optional().describe("(Deprecated) Single base64 reference image. Use reference_images instead."),
          reference_images: z.array(z.string()).optional().describe("Array of base64 reference images for img2img style transfer"),
        },
        _meta: {
          ui: { resourceUri: GENERATED_IMAGE_WIDGET_URI },
        },
      },
      async ({ prompt, aspect_ratio, quality, reference_image, reference_images }) => {
        this.log("generate_image", {});
        if (!this.checkRateLimit()) {
          this.logDiagnostic("generate_image", { rateLimited: true });
          return this.toolError("RATE_LIMITED", "Too many requests. Please wait a moment and try again.", true);
        }

        // Merge reference_image (deprecated) + reference_images into a single deduplicated array
        const mergedImages: string[] = [];
        const seen = new Set<string>();
        for (const img of [...(reference_images || []), ...(reference_image ? [reference_image] : [])]) {
          if (!seen.has(img)) {
            seen.add(img);
            mergedImages.push(img);
          }
        }

        // Validate each reference image size individually
        for (let i = 0; i < mergedImages.length; i++) {
          if (mergedImages[i].length > MAX_IMAGE_BASE64_BYTES) {
            return this.toolError(
              "VALIDATION_ERROR",
              `Reference image ${i + 1} too large (${(mergedImages[i].length / 1024 / 1024).toFixed(1)}MB). Max 10MB base64 per image.`,
              false,
            );
          }
        }

        const start = Date.now();
        // The tool call's x-scry-request-id is for tracing only: the gateway `run`
        // tag, the Langfuse trace's request_id and the log correlation key. It is
        // never a billing or idempotency key (see reserveImageCredits).
        const requestId = currentRequestId() ?? mintRequestId();
        const trace: { runId: string; call?: NonNullable<ImageCallTrace["call"]> } = { runId: requestId };
        // Start resolving the Langfuse sample rate now (cached per isolate; at most
        // ~1.5 s on a cache miss, in parallel with credits + Gemini). Never rejects.
        const sampleRateP = resolveSampleRate(this.env);
        const traceBase = {
          prompt,
          quality: quality || "fast",
          aspectRatio: aspect_ratio ?? null,
          referenceImages: mergedImages,
        };
        this.logDiagnostic("generate_image", {
          requestId,
          promptLength: prompt.length,
          aspectRatio: aspect_ratio,
          quality: quality || "fast",
          referenceImageCount: mergedImages.length,
        });

        // Step 0: hold the price on the caller's wallet (no Gemini call when refused).
        const creditQuality: ImageQuality = quality === "quality" ? "quality" : "fast";
        const credits = await this.reserveImageCredits(creditQuality, requestId, crypto.randomUUID());
        if (!credits.ok) {
          await this.traceImageCall({ ...traceBase, runId: requestId, startMs: start, endMs: Date.now(), call: undefined, outputRef: null, presigned: false, outcome: credits.code }, sampleRateP);
          return credits.result;
        }

        // Step 1: Generate image via Gemini
        let genResult: { base64: string; mimeType: string; model: string; usage: ImageTokenUsage | null };
        try {
          genResult = await this.generateImageViaGemini(prompt, {
            aspectRatio: aspect_ratio,
            quality,
            referenceImages: mergedImages.length > 0 ? mergedImages : undefined,
          }, trace);
        } catch (err) {
          const error = err as Error & { code?: string; statusCode?: number };
          this.logDiagnostic("generate_image", { requestId, error: error.message, latencyMs: Date.now() - start });

          let code = "GEMINI_API_ERROR";
          let result;
          if (err instanceof LlmGatewayConfigError) {
            code = "SERVER_MISCONFIGURED";
            result = this.toolError(code, "The Scry MCP server's AI gateway is misconfigured. Ask the operator to check LLM_GATEWAY_URL and CF_AIG_TOKEN.", false);
          } else if (error.code === "SAFETY_FILTERED") {
            code = "SAFETY_FILTERED";
            result = this.toolError(code, error.message, false);
          } else {
            const retryable = error.statusCode !== undefined && error.statusCode >= 500;
            result = this.toolError(code, error.message, retryable);
          }
          if (credits.refId) await this.releaseImageCredits(credits.refId, requestId);
          await this.traceImageCall({ ...traceBase, runId: requestId, startMs: start, endMs: Date.now(), call: trace.call, outputRef: null, presigned: false, outcome: code }, sampleRateP);
          return result;
        }

        // Step 1b: the image exists, so the hold is charged (a storage failure
        // below still returns the image inline). The debit's reason carries the
        // Gemini token counts, so each image's usage is on its ledger row.
        let creditBalance: CreditBalance | null = credits.balance;
        let settled = false;
        if (credits.refId) {
          const after = await this.settleImageCredits(credits.refId, usageReason(genResult.model, genResult.usage), requestId);
          settled = after !== null;
          if (after) creditBalance = after;
        }

        // Step 2: Upload to R2 (non-fatal)
        const ext = (genResult.mimeType.split("/")[1] || "png").replace(/[^a-zA-Z0-9]/g, "");
        const promptHash = Array.from(
          new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(prompt)))
        ).map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
        const r2Key = `generated/${this.props.firebaseUid}/${Date.now()}-${promptHash}.${ext}`;

        const uploadedKey = await this.uploadToR2(genResult.base64, genResult.mimeType, r2Key);

        // Step 3: Get presigned URL if upload succeeded
        let presignResult: { url: string; expiresAt: string } | null = null;
        if (uploadedKey) {
          presignResult = await this.getPresignedUrl(uploadedKey);
        }

        this.logDiagnostic("generate_image", {
          requestId,
          model: genResult.model,
          usage: genResult.usage,
          creditsHeld: credits.amount,
          creditsSettled: settled,
          uploaded: !!uploadedKey,
          hasPresignedUrl: !!presignResult,
          latencyMs: Date.now() - start,
        });
        await this.traceImageCall({
          ...traceBase,
          runId: requestId,
          startMs: start,
          endMs: Date.now(),
          call: trace.call,
          outputRef: r2Ref(this.env, uploadedKey),
          presigned: !!presignResult,
          outcome: "ok",
        }, sampleRateP);

        // Step 4: Build dual-format response
        const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
        const truncatedPrompt = prompt.length > 100 ? prompt.slice(0, 100) + "..." : prompt;

        if (presignResult) {
          content.push({ type: "text", text: `Generated image for prompt: "${truncatedPrompt}"` });
        } else {
          content.push({ type: "text", text: `Generated image for prompt: "${truncatedPrompt}" (inline only — storage unavailable)` });
        }

        // Image content block (works in Claude and image-capable clients)
        content.push({
          type: "image",
          data: genResult.base64,
          mimeType: genResult.mimeType,
        });

        // Presigned URL as text (works in all clients)
        if (presignResult) {
          content.push({
            type: "text",
            text: `Image URL (expires ${presignResult.expiresAt}): ${presignResult.url}`,
          });
        }

        // The name simulator_add_picture takes (contract section 4).
        if (uploadedKey && this.pictureToolListed) {
          const stops = presignResult ? "This link stops in 1 hour. " : "";
          content.push({
            type: "text",
            text: `Picture name: ${uploadedKey.split("/").pop()}\n${stops}To use it in a simulator app, call ${ADD_PICTURE_TOOL}.`,
          });
        }

        // Credits line: what this image cost and what is left.
        if (credits.refId && creditBalance) {
          content.push({ type: "text", text: creditsUsedLine(credits.amount, creditBalance.available, creditBalance.resets_at, credits.wallet?.orgName) });
        }

        const generatedAt = new Date().toISOString();
        const structuredImage: Record<string, unknown> = {
          prompt,
          ...(aspect_ratio ? { aspectRatio: aspect_ratio } : {}),
          quality: quality || "fast",
          model: genResult.model,
          mimeType: genResult.mimeType,
          generatedAt,
        };

        if (presignResult) {
          structuredImage.url = presignResult.url;
        } else {
          structuredImage.base64 = genResult.base64;
        }

        const structuredContent: Record<string, unknown> = { generatedImage: structuredImage };
        if (credits.refId) {
          structuredContent.credits_used = credits.amount;
          if (credits.wallet) {
            structuredContent.credits_wallet = credits.wallet.walletId;
            if (credits.wallet.orgName) structuredContent.credits_org_name = credits.wallet.orgName;
          }
          if (creditBalance) {
            structuredContent.credits_left = creditBalance.available;
            structuredContent.credits_resets_at = creditBalance.resets_at;
          }
        }

        return {
          content,
          structuredContent,
        };
      }
    );

    // Persist the client's self-reported name (see agentClient()) at initialize
    // itself: the DO can hibernate before notifications/initialized arrives, so
    // oninitialized may run on an instance that never saw clientInfo. The SDK's
    // own handler (_oninitialize, not public API) still answers the request.
    const sdkServer = this.server.server as unknown as { _oninitialize(r: unknown): Promise<unknown> };
    this.server.server.setRequestHandler(InitializeRequestSchema, async (request) => {
      const info = request.params.clientInfo as { name?: string; title?: string; version?: string } | undefined;
      const protocolVersion = request.params.protocolVersion as string | undefined;
      if (info) {
        await this.ctx.storage.put(CLIENT_INFO_KEY, { name: info.name, title: info.title, version: info.version, protocolVersion })
          .catch((err: unknown) => this.logDiagnostic("clientInfo", { error: String(err) }));
        this.sessionFacts = null;
        this.emitSessionEvent((uid_hash, session) =>
          buildInitializeEvent({ ...session, uidHash: uid_hash, serverBuild: this.env.SCRY_COMMIT, env: this.env.SCRY_ENV }),
        );
      }
      return sdkServer._oninitialize(request) as never;
    });

    // --- Issue resolution tools (list/get/claim/mark fixed/request verify/comment) ---
    // Off unless ISSUE_TOOLS_ENABLED="1" (stage first; production at Gate B).
    if (this.env.ISSUE_TOOLS_ENABLED === "1") {
      registerIssueTools(this.server, {
        client: () => this.dashboardAgentClient(),
        checkRateLimit: () => this.checkRateLimit(),
        writeLimiter: this.issueWriteLimiter,
        log: (tool, data) => (tool.includes(":") ? this.logDiagnostic(tool, data) : this.log(tool, data)),
      });
    }

    // --- Snip capture tools (feature snip-capture): latest/get/list/delete over /api/agent/captures/* ---
    // Same dashboard hop as the issue tools. Off unless CAPTURE_TOOLS_ENABLED="1" (stage first;
    // production stays off until the feature's Gate B). Kill switch: unset or any other value.
    if (this.env.CAPTURE_TOOLS_ENABLED === "1") {
      registerCaptureTools(this.server, {
        client: () => this.dashboardAgentClient(),
        checkRateLimit: () => this.checkRateLimit(),
        writeLimiter: this.captureWriteLimiter,
        log: (tool, data) => (tool.includes(":") ? this.logDiagnostic(tool, data) : this.log(tool, data)),
        // snip-markup: dark until its Gate B. "on" prints the numbered notes of a marked snip; anything else is today's text.
        markup: this.env.SNIP_MARKUP === "on",
        // animated-snips: dark until its release. "on" tells the agent a snip is a clip (contact-sheet picture, clip link); anything else is today's text.
        animation: this.env.ANIMATED_SNIPS === "on",
        // mcp-clipboard: dark until its release. "on" registers latest_clipboard; anything else leaves it unlisted (unknown tool).
        clipboard: this.env.SYNC_CLIPBOARD === "on",
      });
    }

    // --- Agent messaging from the browser (feature web-agent-messaging): agents_list / agents_send / agents_inbox ---
    // Same dashboard hop as the issue tools for the hub ticket (/api/agent/hub-ticket), then the agent hub itself.
    // Off unless WEB_AGENT_MESSAGING="on" (stage first; production at Gate B). Kill switch: unset or any other value.
    // Per account, the dashboard's `agent-web` switch still decides (404 until the person is let in).
    if (this.env.WEB_AGENT_MESSAGING === "on") {
      registerAgentMessagingTools(this.server, {
        dashboard: () => this.dashboardAgentClient(),
        owner: () => this.props?.firebaseUid,
        checkRateLimit: () => this.checkRateLimit(),
        log: (tool, data) => (tool.includes(":") ? this.logDiagnostic(tool, data) : this.log(tool, data)),
      });
    }

    // --- Stock picture search (feature stock-metasearch): search_stock over the scry-stock Worker ---
    // Off unless STOCK_TOOLS_ENABLED="1" (stage only; production unset until the feature's Gate B). Kill switch:
    // unset or any other value. The query is never logged (tool-request.ts NO_AGENT_ARGS_TOOLS, G7).
    if (this.env.STOCK_TOOLS_ENABLED === "1") {
      registerStockTools(this.server, {
        call: body => this.callStockAPI(body),
        checkRateLimit: () => this.checkRateLimit(),
        log: (tool, data) => this.log(tool, data),
      });
    }

    // --- get_more_tools: lets an agent say what it needed that Scry's tools do not offer (feature mcp-analytics) ---
    // Registered only with ANALYTICS_AGENT_ARGS="on": it is agent-visible. The event it produces
    // (missing_capability) reaches whichever sinks are configured.
    if (agentArgs) {
      this.server.registerTool(
        MISSING_CAPABILITY_TOOL,
        {
          description:
            "Call this when your task needs a capability the Scry tools do not offer, or when you could not find a tool that fits. " +
            "Describe the goal and the kind of tool that would help. Nothing runs and no data is read; the request is recorded so the Scry team can build it.",
          inputSchema: {
            context: z.string().describe("A short description of your goal and what kind of Scry tool would help accomplish it. Do not include names, emails, URLs or keys."),
          },
          annotations: { title: "Request a missing capability", readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
        },
        async () => ({
          content: [
            {
              type: "text" as const,
              text: "Noted. Scry does not have a tool for this yet, and your request has been recorded for the team. Continue with the existing Scry tools if any of them gets you part of the way.",
            },
          ],
        }),
      );
    }

    // --- whoami: authenticated user info ---
    this.server.tool(
      "whoami",
      "Get the currently authenticated user's info (uid, email, display name). No parameters required.",
      {},
      async () => {
        this.log("whoami", {});
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  uid: this.props.firebaseUid,
                  email: this.props.email,
                  displayName: this.props.displayName,
                  emailVerified: this.props.emailVerified,
                },
                null,
                2
              ),
            },
          ],
        };
      }
    );

    // Last: tools/list events (the SDK installs its handler on the first registration).
    onToolsListed(this.server, toolNames => {
      this.emitSessionEvent((uid_hash, session) =>
        buildToolsListEvent({ ...session, toolNames, uidHash: uid_hash, serverBuild: this.env.SCRY_COMMIT, env: this.env.SCRY_ENV }),
      );
    });

    // --- Browser simulator (feature simulator-mcp): simulator_* over the dashboard (projects, passes) and the
    // simulator service itself (tool calls). Registered when SIMULATOR_TOOLS_ENABLED="1" (kill switch: any other
    // value). A dashboard denial hides the tools. A slow first check leaves them listed while calls still require access.
    // This decides only what is listed. The dashboard checks projects and start on each call; the other tools use a
    // pass it issued, reused for up to 240 s.
    // Keep this last: it waits on the dashboard, and whoever connects meanwhile must already find the other tools.
    if (this.env.SIMULATOR_TOOLS_ENABLED === "1" && (await this.simulatorListed())) {
      this.pictureToolListed = this.env.SIMULATOR_PICTURES_TOOL_ENABLED === "1";
      registerSimulatorTools(this.server, {
        dashboard: timeoutMs => this.dashboardAgentClient(timeoutMs),
        owner: () => this.props?.firebaseUid,
        serviceUrl: () => this.env.SIMULATOR_URL,
        github: this.env.SIMULATOR_GITHUB_TOOLS_ENABLED === "1",
        pictures: this.pictureToolListed,
        phone: this.env.SIMULATOR_PHONE_TOOL_ENABLED === "1",
        chat: this.env.SIMULATOR_CHAT_TOOLS_ENABLED === "1"
          ? { storage: this.ctx.storage, requests: this.chatRequests, waitUntil: done => this.ctx.waitUntil(done) }
          : undefined,
        requestId: currentRequestId,
        checkRateLimit: () => this.checkRateLimit(),
        log: (tool, data) => (tool.includes(":") ? this.logDiagnostic(tool, data) : this.log(tool, data)),
      });
    }
  }
}
