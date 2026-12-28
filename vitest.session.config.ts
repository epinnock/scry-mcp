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
          // The only upstream: a dashboard that allows accounts named "allowed-*" to use the simulator.
          outboundService: (request: Request) => {
            const url = new URL(request.url);
            if (url.host !== "dashboard.example.test" || url.pathname !== "/api/agent/simulator/projects") {
              return new Response("no network in tests", { status: 599 });
            }
            const claims = request.headers.get("x-scry-caller")?.split(".")[1] ?? "";
            const sub = String(JSON.parse(atob(claims.replaceAll("-", "+").replaceAll("_", "/"))).sub);
            return sub.startsWith("allowed-")
              ? Response.json({ workspaces: [] })
              : Response.json({ error: "not_found" }, { status: 404 });
          },
          bindings: {
            SIMULATOR_TOOLS_ENABLED: "1", SCRY_DASHBOARD_API_URL: "https://dashboard.example.test",
            SCRY_AGENT_ASSERTION_SECRET: "sim-agent-assertion-secret",
            CREDITS_MODE: "off", LLM_GATEWAY_URL: "", LANGFUSE_ENABLED: "0", ANALYTICS_SINKS: "log" },
        },
      },
    },
  },
});
