// Session tests run the whole Worker (src/index.ts) with real tokens and live streams. The open
// streams need one worker without isolated storage, so they have their own config. No outbound network.
import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig({
  test: {
    include: ["test/session-owner.test.ts"],
    deps: { optimizer: { ssr: { include: ["ajv", "ajv-formats"] } } },
    poolOptions: {
      workers: {
        singleWorker: true,
        isolatedStorage: false,
        main: "./src/index.ts",
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          compatibilityDate: "2025-03-10",
          compatibilityFlags: ["nodejs_compat"],
          kvNamespaces: ["OAUTH_KV"],
          outboundService: () => new Response("no network in tests", { status: 599 }),
          bindings: { CREDITS_MODE: "off", LLM_GATEWAY_URL: "", LANGFUSE_ENABLED: "0", ANALYTICS_SINKS: "log" },
        },
      },
    },
  },
});
