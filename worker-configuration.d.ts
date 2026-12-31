declare namespace Cloudflare {
  interface Env {
    OAUTH_KV: KVNamespace;
    OAUTH_PROVIDER: OAuthProvider;
    MCP_OBJECT: DurableObjectNamespace;
    MCP_USAGE?: AnalyticsEngineDataset;
    FIREBASE_API_KEY: string;
    FIREBASE_AUTH_DOMAIN: string;
    FIREBASE_PROJECT_ID: string;
    /** Firebase Admin service account (secrets) for the Firestore reads that resolve the credits wallet (src/wallet.ts). */
    FIREBASE_CLIENT_EMAIL?: string;
    FIREBASE_PRIVATE_KEY?: string;
    SCRY_SEARCH_API_URL: string;   // Base URL for the Scry Next.js search API (e.g. https://scry.example.com)
    SCRY_SEARCH_API_KEY: string;   // API key for authenticating to the search API
    SCRY_SEARCH_API_BYPASS_TOKEN?: string; // Optional. Vercel automation bypass token for a protected (staging) search API; unset in production
    /**
     * Secret shared with scry-nextjs (its SCRY_CALLER_ASSERTION_SECRET) that
     * signs the X-Scry-Caller assertion carrying the user's uid. Optional in the
     * type because a worker can be deployed without it; the search tools then
     * fail closed with SERVER_MISCONFIGURED rather than searching anonymously.
     */
    SCRY_CALLER_ASSERTION_SECRET?: string;
    /**
     * Secret shared ONLY with the dashboard (its SCRY_AGENT_ASSERTION_SECRET)
     * that signs X-Scry-Caller for aud "scry-dashboard-agent" (D-SEC-1). The
     * issue tools fail closed with SERVER_MISCONFIGURED when it is unset; they
     * never fall back to SCRY_CALLER_ASSERTION_SECRET.
     */
    SCRY_AGENT_ASSERTION_SECRET?: string;
    /** Dashboard base URL for the issue tools' /api/agent/issues/* (feature issue-resolution). */
    SCRY_DASHBOARD_API_URL?: string;
    /** Optional. Vercel automation bypass token for the protected stage dashboard; unset in production. */
    SCRY_DASHBOARD_BYPASS_TOKEN?: string;
    /** "1" registers the six issue tools. Off by default (production until Gate B). */
    ISSUE_TOOLS_ENABLED?: string;
    /** "1" registers the four snip capture tools (latest/get/list/delete_capture). Off by default (production until Gate B). */
    CAPTURE_TOOLS_ENABLED?: string;
    /** "on" makes latest_capture / get_capture print the numbered notes of a marked snip (feature snip-markup). Off by default; production off until Gate B. */
    SNIP_MARKUP?: string;
    /** "on" makes latest_capture / get_capture say a snip is a clip and print its signed MP4 link (feature animated-snips). Off by default; production off until the release. */
    ANIMATED_SNIPS?: string;
    /** "on" registers latest_clipboard (feature mcp-clipboard, the /sc skill), on top of CAPTURE_TOOLS_ENABLED. Off by default; production off until the release. */
    SYNC_CLIPBOARD?: string;
    /** web-agent-messaging: "on" registers agents_list / agents_send / agents_inbox; anything else leaves them unlisted. */
    WEB_AGENT_MESSAGING?: string;
    /** simulator-mcp: "1" registers the simulator_* tools. Stage and production "1". */
    SIMULATOR_TOOLS_ENABLED?: string;
    SIMULATOR_GITHUB_TOOLS_ENABLED?: string;
    SIMULATOR_CHAT_TOOLS_ENABLED?: string;
    SIMULATOR_PICTURES_TOOL_ENABLED?: string;
    SIMULATOR_PHONE_TOOL_ENABLED?: string;
    /** simulator-mcp: the simulator service; a project pass is sent to this host only. */
    SIMULATOR_URL?: string;
    /** "1" registers the search_stock tool (feature stock-metasearch). Off by default; production unset until Gate B. */
    STOCK_TOOLS_ENABLED?: string;
    /** scry-stock Worker base URL (callers use the workers.dev host). */
    STOCK_SERVICE_URL?: string;
    /** scry-stock service bearer (secret: `wrangler secret put STOCK_SERVICE_TOKEN`). Never logged. */
    STOCK_SERVICE_TOKEN?: string;
    GEMINI_API_KEY: string;        // Google Gemini API key for image generation (sent as x-goog-api-key)
    /** Cloudflare AI Gateway root (https://gateway.ai.cloudflare.com/v1/<account>/<gateway>). Unset = direct to the provider (kill switch). */
    LLM_GATEWAY_URL?: string;
    /** AI Gateway Run token for the authenticated gateway (secret). Required when LLM_GATEWAY_URL is set. */
    CF_AIG_TOKEN?: string;
    /** "1" = enqueue full traces for Langfuse on TELEMETRY_QUEUE. */
    LANGFUSE_ENABLED?: string;
    /** 0..1 share of calls traced (default 1). Fallback when the diff-service published rate is unavailable. */
    LANGFUSE_SAMPLE_RATE?: string;
    /** "0" = kill switch: ignore the diff-service /api/telemetry/sampling rate and use LANGFUSE_SAMPLE_RATE only. */
    LANGFUSE_DYNAMIC_SAMPLING?: string;
    /** Producer for the diff-service telemetry queue (scry-telemetry-<env>). */
    TELEMETRY_QUEUE?: Queue<import("./src/telemetry/producer").SpansMessage>;
    /** R2 bucket the search API stores generated images in (for scry-r2:// refs). Defaults by SCRY_ENV. */
    SCREENSHOT_BUCKET_NAME?: string;
    /** AI credits (feature ai-credits): off (default) | shadow | enforce. See src/credits.ts. */
    CREDITS_MODE?: string;
    /** scry-diff-service base URL for /api/credits/* (the ledger) and /api/telemetry/sampling. */
    CREDITS_API_URL?: string;
    /** scry-diff-service SERVICE_AUTH_TOKEN (secret), sent as a bearer to /api/credits/* and /api/telemetry/sampling. */
    CREDITS_API_TOKEN?: string;
    /** Credits page linked from INSUFFICIENT_CREDITS (default https://dashboard.scrymore.com/credits). */
    CREDITS_PAGE_URL?: string;
    /** Analytics sinks (feature mcp-analytics): csv of "log" | "posthog"; unset = "log". Production has no "posthog" until Gate B. */
    ANALYTICS_SINKS?: string;
    /** "on" = add `context` / `conversation_id` to every tool and register `get_more_tools` (feature mcp-analytics). Unset/off in production. */
    ANALYTICS_AGENT_ARGS?: string;
    /** PostHog project token (secret, per environment). Without it the posthog sink is absent. */
    POSTHOG_PROJECT_TOKEN?: string;
    /** PostHog ingest host (default https://us.i.posthog.com). */
    POSTHOG_HOST?: string;
    COOKIE_ENCRYPTION_KEY: string;
    DEV_BYPASS_AUTH?: string;
    SCRY_ENV?: "staging" | "production" | "dev";
    SCRY_COMMIT?: string;
    SCRY_BRANCH?: string;
    SCRY_BUILD_TIME?: string;
    SCRY_DEPLOY_ID?: string;
    SCRY_ACTOR?: string;
    /** Optional. When unset, Sentry initialises as a no-op rather than failing. */
    SENTRY_DSN?: string;
    SENTRY_RELEASE?: string;
    ASSETS: Fetcher;
  }
}

interface Env extends Cloudflare.Env {}
