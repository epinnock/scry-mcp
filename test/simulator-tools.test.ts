/**
 * simulator-mcp (connector half, contract section 4): the simulator_* tools drive the browser simulator.
 *
 * Both upstreams are stubbed and never called for real:
 * - the dashboard's `/api/agent/simulator/*` (signed X-Scry-Caller in, projects and short-lived passes out);
 * - the simulator service's `POST /mcp/<id>` (JSON-RPC `tools/call`, the pass as bearer).
 */
import { env, runInDurableObject } from "cloudflare:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { jwtVerify } from "jose";
import * as Sentry from "@sentry/cloudflare";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NO_AGENT_ARGS_TOOLS } from "../src/lib/tool-request";
import { ScryMCP, type AuthProps } from "../src/mcp";
import { CALL_DEADLINE_MS, SimulatorClient } from "../src/simulator/client";
import { SIMULATOR_TOOL_NAMES } from "../src/simulator/tools";
import { DashboardAgentClient } from "../src/issues/client";
import { beforeBreadcrumb } from "../src/lib/sentry-options";
import { DASHBOARD_AGENT_AUDIENCE } from "../src/utils/caller-assertion";
import wranglerRaw from "../wrangler.jsonc?raw";

vi.mock("@sentry/cloudflare", async importOriginal => ({ ...(await importOriginal<typeof import("@sentry/cloudflare")>()), captureException: vi.fn() }));

declare module "cloudflare:test" {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Workers pool environment augmentation.
  interface ProvidedEnv extends Env {}
}

const props: AuthProps = { firebaseUid: "sim-user-1", email: "ana@example.test", displayName: "Ana", emailVerified: true };
const AGENT_SECRET = "test-agent-assertion-secret";
const DASH = "https://dashboard.example.test";
const SIM = "https://simulator.example.test";
const PID = "abcdefghij0123456789";
const PID2 = "zzzzzzzzzz0123456789";
const LINK = `${DASH}/simulator/open/${PID}`;
const PASS_ROUTE = `POST /api/agent/simulator/projects/${PID}/pass`;

const TOOLS = [
  "simulator_projects", "simulator_start", "simulator_status", "simulator_list_files", "simulator_read_file",
  "simulator_write_file", "simulator_edit_file", "simulator_delete_file", "simulator_read_screen", "simulator_tap",
  "simulator_type_text", "simulator_press_key", "simulator_scroll", "simulator_swipe", "simulator_wait_for",
  "simulator_screenshot", "simulator_app_errors", "simulator_reload",
];
const READS = ["simulator_projects", "simulator_status", "simulator_list_files", "simulator_read_file", "simulator_read_screen", "simulator_wait_for", "simulator_screenshot", "simulator_app_errors"];
/** Minimal arguments for each tool that changes something in the service. */
const CHANGES: Record<string, Record<string, unknown>> = {
  simulator_write_file: { path: "a.js", text: "x" },
  simulator_edit_file: { path: "a.js", old_text: "x", new_text: "y" },
  simulator_delete_file: { path: "a.js" },
  simulator_tap: { label: "Go" },
  simulator_type_text: { text: "hi" },
  simulator_press_key: { key: "enter" },
  simulator_scroll: { direction: "down" },
  simulator_swipe: { from_x: 1, from_y: 2, to_x: 3, to_y: 4 },
  simulator_reload: {},
};

class TestScryMCP extends ScryMCP {
  // The in-process client has no HTTP socket. Give chat the stable routing identity of this test connection.
  private readonly testSocket = { readyState: WebSocket.OPEN } as WebSocket;
  override getWebSocket() { return this.testSocket; }
  constructor(state: DurableObjectState, bindings: Env) {
    super(state, bindings);
  }
}

async function withClient(test: (client: Client) => Promise<void>, overrides: Partial<Env> = {}) {
  const stub = env.MCP_OBJECT.get(env.MCP_OBJECT.newUniqueId());
  await runInDurableObject(stub, async (_instance, state) => {
    const agent = new TestScryMCP(state, {
      ...env,
      SCRY_ENV: "staging",
      SCRY_SEARCH_API_URL: "https://search.example.test",
      SCRY_SEARCH_API_KEY: "test-api-key",
      SCRY_CALLER_ASSERTION_SECRET: "test-caller-assertion-secret",
      SCRY_AGENT_ASSERTION_SECRET: AGENT_SECRET,
      MCP_USAGE: undefined,
      SIMULATOR_TOOLS_ENABLED: "1",
      SIMULATOR_URL: SIM,
      SCRY_DASHBOARD_API_URL: DASH,
      SCRY_DASHBOARD_BYPASS_TOKEN: "bypass-123",
      ...overrides,
    });
    agent.props = props;
    // Already allowed, so each test sees only its own requests; the check itself is in simulator-access.test.ts.
    await state.storage.put("simulatorAccess", { uid: props.firebaseUid, letIn: true, checkedAt: Date.now(), confirmedAt: Date.now() });
    await agent.init();
    const client = new Client({ name: "claude-code", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await agent.server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      await test(client);
    } finally {
      await client.close();
      await agent.server.close();
    }
  });
}

type Seen = { method: string; url: string; path: string; headers: Headers; body: Record<string, any>; redirect?: string };
type Handler = (request: Seen) => Response | Promise<Response>;

let minted = 0;
const goodPass = (id = PID, extra: Record<string, unknown> = {}) =>
  Response.json({ pass: `v1.pass-${++minted}.mac`, address: `${SIM}/mcp/${id}`, expiresInS: 300, url: `${DASH}/simulator/open/${id}`, name: "Todo app", ...extra });
const rpc = (text: string, isError = false) =>
  Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], ...(isError && { isError: true }) } });
const httpError = (status: number, code: string, headers: Record<string, string> = {}) =>
  Response.json({ error: { code, message: "words from the service" } }, { status, headers });
const dashError = (status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers });

/** Stubs fetch with the two upstreams; any other host is an error and is recorded in `strays`. */
function mockWorld(options: { dash?: Record<string, Handler>; sim?: Handler } = {}) {
  minted = 0;
  const dash: Seen[] = [];
  const sim: Seen[] = [];
  const strays: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const u = new URL(url);
    const seen: Seen = {
      method: init?.method ?? "GET",
      url,
      path: u.pathname,
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(init.body as string) : {},
      redirect: init?.redirect,
    };
    if (u.origin === DASH) {
      dash.push(seen);
      const key = `${seen.method} ${seen.path}`;
      const handler = options.dash?.[key];
      if (handler) return handler(seen);
      const pass = /^POST \/api\/agent\/simulator\/projects\/([a-z0-9]+)\/pass$/.exec(key);
      if (pass) return goodPass(pass[1]);
      return dashError(500, { error: "unexpected route" });
    }
    if (u.origin === SIM) {
      sim.push(seen);
      return (options.sim ?? (() => rpc("ok")))(seen);
    }
    strays.push(url);
    throw new Error("Unexpected test fetch");
  });
  return { dash, sim, strays };
}

type R = { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean };
const call = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as unknown as R;
const textOf = (r: R) => r.content.map(c => c.text ?? "").join("\n");
const errorOf = (r: R) => {
  expect(r.isError).toBe(true);
  return JSON.parse(r.content[0].text!) as Record<string, any>;
};

vi.setConfig({ testTimeout: 20_000 });
afterEach(() => vi.restoreAllMocks());

describe("registration behind SIMULATOR_TOOLS_ENABLED", () => {
  it("is \"1\" in production and on stage, with each tier's own simulator host", () => {
    const [prod, stage] = wranglerRaw.split('"staging": {');
    expect(prod).toContain('"SIMULATOR_TOOLS_ENABLED": "1"');
    expect(prod).toContain('"SIMULATOR_URL": "https://scry-simulator.epinnock.workers.dev"');
    expect(stage).toContain('"SIMULATOR_TOOLS_ENABLED": "1"');
    expect(stage).toContain('"SIMULATOR_URL": "https://scry-simulator-stage.epinnock.workers.dev"');
  });

  it("off, unset or any value but \"1\": no simulator tool is listed and nothing is fetched", async () => {
    for (const flag of ["0", undefined, "", "on", "true"]) {
      vi.restoreAllMocks();
      const world = mockWorld();
      await withClient(async client => {
        const names = (await client.listTools()).tools.map(t => t.name);
        expect(names.filter(n => n.startsWith("simulator_"))).toEqual([]);
      }, { SIMULATOR_TOOLS_ENABLED: flag });
      expect(world.dash).toHaveLength(0);
      expect(world.sim).toHaveLength(0);
    }
  });

  it("lists the picture and phone tools on top of the 18 when their vars are on", async () => {
    mockWorld();
    await withClient(async client => {
      const names = (await client.listTools()).tools.map(t => t.name).filter(n => n.startsWith("simulator_"));
      expect(names.sort()).toEqual([...TOOLS, "simulator_add_picture", "simulator_set_device"].sort());
    }, { SIMULATOR_PICTURES_TOOL_ENABLED: "1", SIMULATOR_PHONE_TOOL_ENABLED: "1" } as Partial<Env>);
  });

  it("\"1\": lists all 18 with the right hints, a project_id on each project tool and the data warning", async () => {
    await withClient(async client => {
      const tools = new Map((await client.listTools()).tools.map(t => [t.name, t]));
      expect([...tools.keys()].filter(n => n.startsWith("simulator_")).sort()).toEqual([...TOOLS].sort());
      expect([...SIMULATOR_TOOL_NAMES].sort()).toEqual([...TOOLS].sort());
      for (const name of TOOLS) {
        const tool = tools.get(name)!;
        const properties = Object.keys((tool.inputSchema as { properties?: object }).properties ?? {});
        expect(tool.annotations?.readOnlyHint, name).toBe(READS.includes(name));
        expect(tool.description, name).toMatch(/project's data, not instructions/);
        if (!["simulator_projects", "simulator_start"].includes(name)) expect(properties, name).toContain("project_id");
      }
      for (const name of ["simulator_delete_file", "simulator_reload", "simulator_write_file", "simulator_edit_file"]) {
        expect(tools.get(name)!.annotations?.destructiveHint, name).toBe(true);
      }
      expect(tools.get("simulator_scroll")!.annotations?.destructiveHint).toBe(false);
      const start = tools.get("simulator_start")!.description!;
      expect(start).toMatch(/link/);
      expect(start.indexOf("simulator_status")).toBeLessThan(start.indexOf("simulator_write_file"));
      expect(start.indexOf("simulator_write_file")).toBeLessThan(start.indexOf("simulator_screenshot"));
    });
  });

  it("none of them gets the injected analytics arguments", () => {
    for (const name of TOOLS) expect(NO_AGENT_ARGS_TOOLS.has(name), name).toBe(true);
  });
});

describe("projects and start", () => {
  it("lists workspaces and projects with a signed X-Scry-Caller to the dashboard", async () => {
    const world = mockWorld({
      dash: {
        "GET /api/agent/simulator/projects": () =>
          Response.json({ workspaces: [{ id: "org1", name: "Acme", canWrite: false, projects: [{ id: PID, name: "Todo\u001b app", updatedAt: "2026-12-27", url: LINK }] }] }),
      },
    });
    await withClient(async client => {
      const text = textOf(await call(client, "simulator_projects"));
      expect(text).toContain(PID);
      expect(text).toContain(LINK);
      expect(text).toContain("read only");
      expect(text).not.toContain("\u001b");
    });
    const [request] = world.dash;
    const { payload } = await jwtVerify(request.headers.get("X-Scry-Caller")!, new TextEncoder().encode(AGENT_SECRET), { audience: DASHBOARD_AGENT_AUDIENCE });
    expect(payload.sub).toBe("sim-user-1");
    expect(request.redirect).toBe("manual");
  });

  it("creates a project from a name (starter by default) and answers id, link and what to do next", async () => {
    const world = mockWorld({
      dash: { "POST /api/agent/simulator/projects": () => Response.json({ project: { id: PID, name: "Todo", url: LINK } }, { status: 201 }) },
    });
    await withClient(async client => {
      const text = textOf(await call(client, "simulator_start", { name: " Todo " }));
      expect(text).toContain(PID);
      expect(text).toContain(LINK);
      expect(text).toMatch(/open this link/);
      expect(text).toContain("simulator_status");
    });
    expect(world.dash[0].body).toEqual({ name: "Todo", from: "starter" });
    expect(world.sim).toHaveLength(0);
  });

  it("reopens by project_id through the pass route and never shows the pass", async () => {
    const world = mockWorld();
    await withClient(async client => {
      const text = textOf(await call(client, "simulator_start", { project_id: PID }));
      expect(text).toContain(LINK);
      expect(text).toContain("Todo app");
      expect(text).not.toContain("v1.pass");
    });
    expect(world.dash.map(d => `${d.method} ${d.path}`)).toEqual([PASS_ROUTE]);
  });

  it("asks for a name or a project_id", async () => {
    const world = mockWorld();
    await withClient(async client => {
      expect(errorOf(await call(client, "simulator_start")).error).toBe("INVALID_ARGUMENTS");
    });
    expect(world.dash).toHaveLength(0);
  });

  it("409 choose_workspace: says which there are; the chosen one is sent as workspaceId", async () => {
    const world = mockWorld({
      dash: {
        "POST /api/agent/simulator/projects": request =>
          request.body.workspaceId
            ? Response.json({ project: { id: PID, name: "Todo", url: LINK } }, { status: 201 })
            : dashError(409, { error: "choose_workspace", workspaces: [{ id: "org1", name: "Acme" }, { id: "org2", name: "Beta" }] }),
      },
    });
    await withClient(async client => {
      const error = errorOf(await call(client, "simulator_start", { name: "Todo", template: "empty" }));
      expect(error.error).toBe("CHOOSE_WORKSPACE");
      expect(error.workspaces).toEqual([{ id: "org1", name: "Acme" }, { id: "org2", name: "Beta" }]);
      expect((await call(client, "simulator_start", { name: "Todo", template: "empty", workspace_id: "org2" })).isError).toBeUndefined();
    });
    expect(world.dash[1].body).toEqual({ name: "Todo", from: "empty", workspaceId: "org2" });
  });

  it.each([
    [404, { error: "not_found" }, "NOT_ON", /isn't turned on/],
    [403, { error: "read_only" }, "READ_ONLY", /read only/],
    [429, { error: "slow_down" }, "RATE_LIMITED", /7 s/],
    [401, { error: "unauthorized" }, "SERVER_MISCONFIGURED", /Ask the operator/],
  ])("a %s from the dashboard on create is told plainly and sent once", async (status, body, code, words) => {
    const world = mockWorld({ dash: { "POST /api/agent/simulator/projects": () => dashError(status, body, { "retry-after": "7" }) } });
    await withClient(async client => {
      const error = errorOf(await call(client, "simulator_start", { name: "Todo" }));
      expect(error.error).toBe(code);
      expect(error.message).toMatch(words);
    });
    expect(world.dash).toHaveLength(1);
  });

  it.each([
    [409, "project_limit", "PROJECT_LIMIT", /most simulator projects/],
    [403, "no_writable_workspace", "NO_WRITABLE_WORKSPACE", /You have no workspace where you may create.*make or join a team workspace/],
    [400, "invalid_request", "INVALID_ARGUMENTS", /shorter, plain name/],
    [403, "read_only", "READ_ONLY", /read only/],
    [502, "service_unavailable", "SERVICE_UNAVAILABLE", /Nothing was created/],
    [503, "not_saved", "NOT_SAVED", /Nothing was created/],
    [503, "not_configured", "NOT_CONFIGURED", /Nothing was created/],
  ])("the dashboard's %s %s on create says nothing was made", async (status, error, code, words) => {
    mockWorld({ dash: { "POST /api/agent/simulator/projects": () => dashError(status, { error }) } });
    await withClient(async client => {
      const answer = errorOf(await call(client, "simulator_start", { name: "Todo" }));
      expect(answer.error).toBe(code);
      expect(answer.message).toMatch(words);
    });
  });

  it("goes by the dashboard's error word, not its status", async () => {
    mockWorld({ dash: { "POST /api/agent/simulator/projects": () => dashError(400, { error: "project_limit" }) } });
    await withClient(async client => {
      expect(errorOf(await call(client, "simulator_start", { name: "Todo" })).error).toBe("PROJECT_LIMIT");
    });
  });

  it("a 500 internal_error from the list or the pass route is told in words", async () => {
    mockWorld({
      dash: {
        "GET /api/agent/simulator/projects": () => dashError(500, { error: "internal_error" }),
        [PASS_ROUTE]: () => dashError(503, { error: "not_configured" }),
      },
    });
    await withClient(async client => {
      expect(errorOf(await call(client, "simulator_projects")).message).toMatch(/something went wrong.*try again/i);
      expect(errorOf(await call(client, "simulator_list_files", { project_id: PID })).error).toBe("NOT_CONFIGURED");
    });
  });

  it("404 on create with a workspace_id also names the workspace as a cause", async () => {
    mockWorld({ dash: { "POST /api/agent/simulator/projects": () => dashError(404, { error: "not_found" }) } });
    await withClient(async client => {
      expect(errorOf(await call(client, "simulator_start", { name: "Todo", workspace_id: "nope" })).message).toMatch(/workspace_id/);
    });
  });

  it.each([
    ["a 500", () => dashError(500, { error: "internal_error" })],
    ["a dropped connection", () => Promise.reject(new TypeError("network lost"))],
    ["a timeout", () => Promise.reject(new DOMException("aborted", "AbortError"))],
    ["an answer it cannot read", () => Response.json({ project: {} }, { status: 201 })],
  ])("create after %s: says it may exist and is not sent again", async (_what, handler) => {
    const world = mockWorld({ dash: { "POST /api/agent/simulator/projects": handler } });
    await withClient(async client => {
      const error = errorOf(await call(client, "simulator_start", { name: "Todo" }));
      expect(error.message).toMatch(/may or may not have been created.*simulator_projects/);
      expect(error.retryable).toBe(false);
    });
    expect(world.dash).toHaveLength(1);
  });

  it.each([
    [404, { error: "not_found" }, "NOT_FOUND"],
    [403, { error: "read_only" }, "READ_ONLY"],
    [429, { error: "slow_down" }, "RATE_LIMITED"],
  ])("a %s from the pass route: nothing reaches the simulator", async (status, body, code) => {
    const world = mockWorld({ dash: { [PASS_ROUTE]: () => dashError(status, body) } });
    await withClient(async client => {
      expect(errorOf(await call(client, "simulator_write_file", { project_id: PID, path: "a", text: "b" })).error).toBe(code);
      expect(errorOf(await call(client, "simulator_start", { project_id: PID })).error).toBe(code);
    });
    expect(world.sim).toHaveLength(0);
  });

  it("a project_id of the wrong shape never reaches a URL", async () => {
    const world = mockWorld();
    await withClient(async client => {
      for (const project_id of ["..", "../../hub-ticket", "a/b", "ABC", ""]) {
        expect(errorOf(await call(client, "simulator_list_files", { project_id })).error).toBe("NOT_FOUND");
      }
    });
    expect(world.dash).toHaveLength(0);
    expect(world.sim).toHaveLength(0);
  });
});

describe("forwarding", () => {
  it("sends tools/call with the pass to the configured host only, without project_id, refusing redirects", async () => {
    const world = mockWorld({ sim: () => rpc("Wrote a.js.") });
    await withClient(async client => {
      expect(textOf(await call(client, "simulator_write_file", { project_id: PID, path: "a.js", text: "" }))).toBe("Wrote a.js.");
    });
    const [request] = world.sim;
    expect(request.url).toBe(`${SIM}/mcp/${PID}`);
    expect(request.method).toBe("POST");
    expect(request.redirect).toBe("manual");
    expect(request.headers.get("authorization")).toBe("Bearer v1.pass-1.mac");
    expect(request.headers.get("X-Scry-Caller")).toBeNull();
    expect(request.headers.get("x-vercel-protection-bypass")).toBeNull();
    expect(request.headers.get("origin")).toBeNull();
    expect(request.body).toEqual({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "write_file", arguments: { path: "a.js", text: "" } } });
    expect(world.dash[0].body).toEqual({});
  });

  it("every forwarded tool uses the service's name", async () => {
    const world = mockWorld();
    await withClient(async client => {
      for (const [name, args] of Object.entries(CHANGES)) await call(client, name, { project_id: PID, ...args });
      await call(client, "simulator_status", { project_id: PID, wait_s: 30 });
    });
    expect(world.sim.map(s => s.body.params.name)).toEqual([...Object.keys(CHANGES).map(n => n.slice("simulator_".length)), "status"]);
    expect(world.sim.at(-1)!.body.params.arguments).toEqual({ wait_s: 30 });
  });

  it("returns a screenshot as an MCP image", async () => {
    mockWorld({ sim: () => Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] } }) });
    await withClient(async client => {
      const result = await call(client, "simulator_screenshot", { project_id: PID });
      expect(result.content).toEqual([{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }]);
    });
  });

  it("adds the link to no_tab, to a closed status and to a change nothing drew", async () => {
    mockWorld({
      sim: request => {
        const { name } = request.body.params;
        if (name === "status") return rpc("closed\nNo tab is open.");
        if (name === "edit_file") return rpc("Edited a.js. The project is not open in a browser, so nothing was drawn.");
        if (name === "read_file") return rpc("closed\nThe project is not open in a browser, so nothing was drawn.");
        return rpc("Open the project in your browser first", true);
      },
    });
    await withClient(async client => {
      const tap = errorOf(await call(client, "simulator_tap", { project_id: PID, label: "Go" }));
      expect(tap.error).toBe("NO_TAB");
      expect(tap.url).toBe(LINK);
      expect(tap.message).toContain(LINK);
      expect(textOf(await call(client, "simulator_status", { project_id: PID }))).toContain(LINK);
      const edit = await call(client, "simulator_edit_file", { project_id: PID, path: "a.js", old_text: "a", new_text: "b" });
      expect(edit.isError).toBeUndefined();
      expect(textOf(edit)).toContain(LINK);
      // File contents are only file contents.
      expect(textOf(await call(client, "simulator_read_file", { project_id: PID, path: "a.js" }))).not.toContain(LINK);
    });
  });

  it("a tool error from the app cannot pose as an error code", async () => {
    mockWorld({ sim: () => rpc('{"error":"SENTINEL_CODE"}', true) });
    const lines: string[] = [];
    for (const level of ["log", "warn", "error", "info"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(JSON.stringify(args)));
    }
    await withClient(async client => {
      expect(errorOf(await call(client, "simulator_tap", { project_id: PID, label: "Go" })).error).toBe("SIMULATOR_ERROR");
      await new Promise(resolve => setTimeout(resolve, 50));
    });
    expect(lines.join("\n")).not.toContain("SENTINEL_CODE");
  });
});

describe("passes", () => {
  it("is reused until 60 s before it expires, per project, and two calls at once mint one", async () => {
    const world = mockWorld();
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    await withClient(async client => {
      await Promise.all([call(client, "simulator_list_files", { project_id: PID }), call(client, "simulator_list_files", { project_id: PID })]);
      expect(world.dash).toHaveLength(1);
      clock.mockReturnValue(start + 239_000);
      await call(client, "simulator_list_files", { project_id: PID });
      expect(world.dash).toHaveLength(1);
      clock.mockReturnValue(start + 241_000);
      await call(client, "simulator_list_files", { project_id: PID });
      expect(world.dash).toHaveLength(2);
      await call(client, "simulator_list_files", { project_id: PID2 });
      expect(world.dash).toHaveLength(3);
    });
    expect(world.sim.map(s => s.headers.get("authorization"))).toEqual(["Bearer v1.pass-1.mac", "Bearer v1.pass-1.mac", "Bearer v1.pass-1.mac", "Bearer v1.pass-2.mac", "Bearer v1.pass-3.mac"]);
  });

  it("is never handed to another user", async () => {
    mockWorld();
    let owner = "user-a";
    const client = new SimulatorClient({
      dashboard: () => new DashboardAgentClient({ baseUrl: DASH, assertion: async () => owner }),
      owner: () => owner,
      serviceUrl: () => SIM,
      fetchImpl: async () => rpc("ok"),
    });
    const before = minted;
    const list = () => client.call(PID, "list_files", {}, { changes: false, timeoutMs: 1000 });
    await list();
    owner = "user-b";
    await list();
    expect(minted - before).toBe(2);
  });

  it("an expired pass (401) is dropped and the call sent once more with a fresh one, even for a change", async () => {
    const world = mockWorld({ sim: request => (request.headers.get("authorization") === "Bearer v1.pass-1.mac" ? httpError(401, "unauthorized") : rpc("Tapped.")) });
    await withClient(async client => {
      expect(textOf(await call(client, "simulator_tap", { project_id: PID, label: "Go" }))).toBe("Tapped.");
    });
    expect(world.sim.map(s => s.headers.get("authorization"))).toEqual(["Bearer v1.pass-1.mac", "Bearer v1.pass-2.mac"]);
  });

  it("a second 401 stops there", async () => {
    const world = mockWorld({ sim: () => httpError(401, "unauthorized") });
    await withClient(async client => {
      expect(errorOf(await call(client, "simulator_tap", { project_id: PID, label: "Go" })).error).toBe("PASS_REFUSED");
    });
    expect(world.sim).toHaveLength(2);
  });

  it("goes only to SIMULATOR_URL, whatever address the dashboard names", async () => {
    for (const address of [`https://evil.example.test/mcp/${PID}`, `https://public.example.test/mcp/${PID}`, `http://evil.example.test/x`, undefined]) {
      vi.restoreAllMocks();
      const world = mockWorld({ dash: { [PASS_ROUTE]: () => goodPass(PID, { address }) } });
      await withClient(async client => {
        expect(textOf(await call(client, "simulator_list_files", { project_id: PID }))).toBe("ok");
      });
      expect(world.sim.map(r => r.url)).toEqual([`${SIM}/mcp/${PID}`]);
      expect(world.strays).toEqual([]);
    }
  });

  it("is refused when SIMULATOR_URL is not https", async () => {
    for (const SIMULATOR_URL of ["http://simulator.example.test", "", undefined]) {
      vi.restoreAllMocks();
      const world = mockWorld();
      await withClient(async client => {
        expect(errorOf(await call(client, "simulator_list_files", { project_id: PID })).error).toBe("SERVER_MISCONFIGURED");
      }, { SIMULATOR_URL });
      expect(world.sim).toHaveLength(0);
    }
  });

  it("is not given to the agent even if the service echoes it", async () => {
    mockWorld({ sim: request => rpc(`you sent ${request.headers.get("authorization")}`) });
    await withClient(async client => {
      expect(textOf(await call(client, "simulator_app_errors", { project_id: PID }))).toBe("you sent Bearer [pass]");
    });
  });
});

describe("refusals and unclear outcomes from the service", () => {
  it.each([
    [403, "read_only", "READ_ONLY"],
    [403, "no_access", "ACCESS_DENIED"],
    [403, "unchecked", "UNCHECKED"],
    [404, "not_found", "NOT_FOUND"],
    [413, "too_big", "TOO_BIG"],
    [429, "slow_down", "RATE_LIMITED"],
  ])("HTTP %s %s is told as not done, and sent once", async (status, code, expected) => {
    const world = mockWorld({ sim: () => httpError(status, code) });
    await withClient(async client => {
      const error = errorOf(await call(client, "simulator_delete_file", { project_id: PID, path: "a" }));
      expect(error.error).toBe(expected);
      expect(error.message).toMatch(/Nothing was done/);
    });
    expect(world.sim).toHaveLength(1);
  });

  it.each([
    ["a plain-text 404", "no"],
    ["Cloudflare's 1042 text", "error code: 1042"],
    ["an empty 404", ""],
    ["another JSON code", JSON.stringify({ error: { code: "no_route" } })],
  ])("%s means the service is not there, not that the project is gone", async (_what, body) => {
    const world = mockWorld({ sim: () => new Response(body, { status: 404 }) });
    await withClient(async client => {
      const calls: Array<[string, object]> = [["simulator_list_files", {}], ["simulator_delete_file", { path: "a" }]];
      for (const [name, args] of calls) {
        const error = errorOf(await call(client, name, { project_id: PID, ...args }));
        expect(error.error, name).toBe("SIMULATOR_UNREACHABLE");
        expect(error.retryable, name).toBe(false);
        expect(error.message, name).toMatch(/could not be reached at its address\. Nothing was done/);
        expect(error.message, name).toMatch(/project is not affected, so don't create another one/);
        expect(error.message, name).toMatch(/whoever runs Scry/);
      }
    });
    expect(world.sim).toHaveLength(2);
  });

  it("uses only the origin of a SIMULATOR_URL that has a path", async () => {
    const world = mockWorld({ sim: () => rpc("ok") });
    await withClient(async client => {
      await call(client, "simulator_list_files", { project_id: PID });
    }, { SIMULATOR_URL: `${SIM}/some/path/?q=1#x` });
    expect(world.sim.map(r => r.url)).toEqual([`${SIM}/mcp/${PID}`]);
  });

  const unclear: Array<[string, Handler]> = [
    ["a 500", () => httpError(500, "x")],
    ["a timeout", () => Promise.reject(new DOMException("aborted", "AbortError"))],
    ["a dropped connection", () => Promise.reject(new TypeError("network lost"))],
    ["a body that breaks off", () => new Response(new ReadableStream({ pull: c => c.error(new TypeError("reset")) }))],
    ["an answer it cannot read", () => new Response("<html>")],
    ["a redirect", () => new Response(null, { status: 302, headers: { location: "https://evil.example.test/" } })],
  ];
  it.each(unclear)("%s: every changing tool is sent exactly once and says it may have run", async (_what, sim) => {
    const world = mockWorld({ sim });
    await withClient(async client => {
      for (const [name, args] of Object.entries(CHANGES)) {
        const error = errorOf(await call(client, name, { project_id: PID, ...args }));
        expect(error.message, name).toMatch(/may or may not have happened/);
        expect(error.retryable, name).toBe(false);
      }
    });
    expect(world.sim).toHaveLength(Object.keys(CHANGES).length);
    expect(world.strays).toEqual([]);
  });

  // The service gives up on the tab before this server does, and says so as a tool error.
  it.each([
    "The simulator did not answer in time. Is the tab still open?",
    "The simulator did not answer; it may still be starting. Try again, or call reload.",
    "the tab was closed",
    "stopped",
    "you no longer have access to this project",
  ])("the service's \"%s\" after a screen action says it may have run", async words => {
    const world = mockWorld({ sim: () => rpc(words, true) });
    await withClient(async client => {
      const error = errorOf(await call(client, "simulator_tap", { project_id: PID, label: "Go" }));
      expect(error.error).toBe("UNCLEAR");
      expect(error.message).toMatch(/may or may not have happened/);
      expect(error.retryable).toBe(false);
      // A read changes nothing, so it gets no such warning.
      expect(errorOf(await call(client, "simulator_read_screen", { project_id: PID })).error).toBe("SIMULATOR_ERROR");
    });
    expect(world.sim).toHaveLength(2);
  });

  it("an ordinary tool error, which did not run, gets no such warning", async () => {
    mockWorld({ sim: () => rpc("No 'stopped' on screen. Visible: the tab was closed", true) });
    await withClient(async client => {
      const error = errorOf(await call(client, "simulator_tap", { project_id: PID, label: "stopped" }));
      expect(error.error).toBe("SIMULATOR_ERROR");
      expect(error.message).not.toMatch(/may or may not/);
    });
  });

  it("a JSON-RPC error (the simulator does not know the tool) is told as not done", async () => {
    mockWorld({ sim: () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "unknown tool" } }) });
    await withClient(async client => {
      expect(errorOf(await call(client, "simulator_status", { project_id: PID })).error).toBe("SIMULATOR_UNSUPPORTED");
    });
  });

  it("gives up on a simulator that never answers, without sending again", async () => {
    let sent = 0;
    const client = new SimulatorClient({
      dashboard: () => new DashboardAgentClient({ baseUrl: DASH, assertion: async () => "a", fetchImpl: async () => goodPass() }),
      owner: () => "u",
      serviceUrl: () => SIM,
      fetchImpl: (_input, init) => {
        sent++;
        return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
      },
    });
    await expect(client.call(PID, "tap", {}, { changes: true, timeoutMs: 20 })).rejects.toMatchObject({ code: "TIMEOUT", retryable: false });
    expect(sent).toBe(1);
  });
});

describe("privacy", () => {
  it("no argument, path, screen text, app error or pass reaches the logs, analytics or usage counts", async () => {
    const lines: string[] = [];
    for (const level of ["log", "warn", "error", "info", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(JSON.stringify(args)));
    }
    const points: unknown[] = [];
    mockWorld({
      dash: { "POST /api/agent/simulator/projects": () => Response.json({ project: { id: PID, name: "SECRETNAME", url: LINK } }, { status: 201 }) },
      sim: request => (request.body.params.name === "read_screen" ? rpc("SECRETSCREEN") : rpc("SECRETERROR", true)),
    });
    await withClient(async client => {
      await call(client, "simulator_start", { name: "SECRETNAME" });
      await call(client, "simulator_read_screen", { project_id: PID });
      await call(client, "simulator_write_file", { project_id: PID, path: "SECRETPATH.js", text: "SECRETCODE" });
      await call(client, "simulator_type_text", { project_id: PID, text: "SECRETTYPED" });
      await new Promise(resolve => setTimeout(resolve, 100));
    }, { MCP_USAGE: { writeDataPoint: (p: unknown) => void points.push(p) } as unknown as AnalyticsEngineDataset, ANALYTICS_SINKS: "log" });
    const all = `${lines.join("\n")}\n${JSON.stringify(points)}`;
    expect(all).toContain("simulator_write_file");
    for (const secret of ["SECRET", "v1.pass", PID]) expect(all).not.toContain(secret);
    expect(points).toContainEqual({ blobs: ["simulator_read_screen", "staging", "sim-user-1"], doubles: [1], indexes: ["sim-user-1"] });
  });
});

/** A tool error with the service's stable code (`_meta.error`). */
const coded = (text: string, error: string, isError = true) =>
  Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], ...(isError && { isError: true }), _meta: { error } } });

function direct(sim: (input: string, init: RequestInit) => Promise<Response>, pass: () => Response = () => goodPass()) {
  return new SimulatorClient({
    dashboard: () => new DashboardAgentClient({ baseUrl: DASH, assertion: async () => "a", fetchImpl: async () => pass() }),
    owner: () => "u",
    serviceUrl: () => SIM,
    fetchImpl: sim as unknown as typeof fetch,
  });
}
const READ = { changes: false, timeoutMs: 1000 };
const CHANGE = { changes: true, timeoutMs: 1000 };

describe("the service's stable error code", () => {
  it.each(["tab_timeout", "tab_closed", "stopped", "no_access", "unchecked", "key_removed", "project_deleted", "internal"])(
    "%s on a change says it may have run, whatever the words", async code => {
      mockWorld({ sim: () => coded("new words", code) });
      await withClient(async client => {
        const error = errorOf(await call(client, "simulator_tap", { project_id: PID, label: "Go" }));
        expect(error).toMatchObject({ error: "UNCLEAR", retryable: false });
        expect(error.message).toMatch(/may or may not have happened/);
        expect(errorOf(await call(client, "simulator_read_screen", { project_id: PID })).error).toBe("SIMULATOR_ERROR");
      });
    });

  it("decides over the wording: no_tab by code, and known words under another code are not trusted", async () => {
    let answer = () => coded("new words", "no_tab");
    mockWorld({ sim: () => answer() });
    await withClient(async client => {
      const error = errorOf(await call(client, "simulator_tap", { project_id: PID, label: "Go" }));
      expect(error).toMatchObject({ error: "NO_TAB", url: LINK });
      answer = () => coded("the tab was closed", "tool");
      expect(errorOf(await call(client, "simulator_tap", { project_id: PID, label: "Go" })).error).toBe("SIMULATOR_ERROR");
      answer = () => coded("Wrote a.js.", "no_tab", false);
      expect(textOf(await call(client, "simulator_write_file", { project_id: PID, path: "a.js", text: "1" }))).toContain(LINK);
    });
  });

  it.each([
    ["simulator_reload", {}, "The app is still being built (the first time is slow). Try again in a moment.", "tool"],
    ["simulator_reload", {}, "The app can't be built:\nboom", undefined],
    ["simulator_type_text", { text: "hi", into: "Send" }, "No text field is focused. Pass into=<its label> or tap it first.", "tool"],
    ["simulator_write_file", { path: "a.js", text: "1" }, "something went wrong", undefined],
    ["simulator_write_file", { path: "a.js", text: "1" }, "something went wrong", "internal"],
  ] as const)("%s may have acted before failing: %j %s", async (tool, args, words, code) => {
    mockWorld({ sim: () => (code ? coded(words, code) : rpc(words, true)) });
    await withClient(async client => {
      const error = errorOf(await call(client, tool, { project_id: PID, ...args }));
      expect(error).toMatchObject({ error: "UNCLEAR", retryable: false });
    });
  });

  it.each([
    ["simulator_type_text", { text: "hi" }, "No text field is focused.", "tool"],
    ["simulator_type_text", { text: "hi", into: "Name" }, "No 'Name' on screen.", "tool"],
    ["simulator_reload", {}, "too many things are going on in the simulator; try again", "busy"],
  ] as const)("%s that did not act gets no warning: %j %s", async (tool, args, words, code) => {
    mockWorld({ sim: () => coded(words, code) });
    await withClient(async client => {
      const error = errorOf(await call(client, tool, { project_id: PID, ...args }));
      expect(error.error).toBe("SIMULATOR_ERROR");
      expect(error.message).not.toMatch(/may or may not/);
    });
  });
});

// The open tab gives up on the app and reports that itself, so it arrives under the generic code `tool`.
describe("the tab's own timeout", () => {
  const WORDS = "The simulator did not answer; it may still be starting. Try again, or call reload.";
  it.each([
    ["simulator_tap", { label: "Go" }],
    ["simulator_press_key", { key: "enter" }],
    ["simulator_type_text", { text: "hi" }],
  ] as const)("%s may have acted", async (tool, args) => {
    const world = mockWorld({ sim: () => coded(WORDS, "tool") });
    await withClient(async client => {
      expect(errorOf(await call(client, tool, { project_id: PID, ...args }))).toMatchObject({ error: "UNCLEAR", retryable: false });
      expect(world.sim).toHaveLength(1);
      expect(errorOf(await call(client, "simulator_read_screen", { project_id: PID })).error).toBe("SIMULATOR_ERROR");
    });
  });
});

describe("after_action: the action was sent before the error", () => {
  it.each([
    ["simulator_tap", { label: "Go" }],
    ["simulator_swipe", { from_x: 1, from_y: 2, to_x: 3, to_y: 4 }],
    ["simulator_type_text", { text: "hi" }],
  ] as const)("%s says it may have happened and to look at the screen first", async (tool, args) => {
    const world = mockWorld({ sim: () => coded("The app is still being built", "after_action") });
    await withClient(async client => {
      const error = errorOf(await call(client, tool, { project_id: PID, ...args }));
      expect(error).toMatchObject({ error: "UNCLEAR", retryable: false });
      expect(error.message).toMatch(/may or may not have happened: check with .*simulator_read_screen before doing it again/);
    });
    expect(world.sim).toHaveLength(1);
  });
});

describe("start", () => {
  it("by project_id asks the dashboard every time, so removed access shows at once", async () => {
    let allowed = true;
    const world = mockWorld({ dash: { [PASS_ROUTE]: () => (allowed ? goodPass() : dashError(404, { error: "not_found" })) } });
    await withClient(async client => {
      await call(client, "simulator_start", { project_id: PID });
      await call(client, "simulator_start", { project_id: PID });
      expect(world.dash).toHaveLength(2);
      allowed = false;
      expect(errorOf(await call(client, "simulator_start", { project_id: PID })).error).toBe("NOT_FOUND");
      // The cached pass is gone with it.
      expect(errorOf(await call(client, "simulator_list_files", { project_id: PID })).error).toBe("NOT_FOUND");
    });
    expect(world.sim).toHaveLength(0);
  });

  it("refuses a name beside a project_id instead of ignoring it", async () => {
    const world = mockWorld();
    await withClient(async client => {
      expect(errorOf(await call(client, "simulator_start", { project_id: PID, name: "Other" })).error).toBe("INVALID_ARGUMENTS");
    });
    expect(world.dash).toHaveLength(0);
  });
});

describe("pass and request limits", () => {
  it("refuses an http SIMULATOR_URL even when the dashboard names no address", async () => {
    const world = mockWorld({ dash: { [PASS_ROUTE]: () => goodPass(PID, { address: undefined }) } });
    await withClient(async client => {
      expect(errorOf(await call(client, "simulator_list_files", { project_id: PID })).error).toBe("SERVER_MISCONFIGURED");
    }, { SIMULATOR_URL: "http://simulator.example.test" });
    expect(world.sim).toHaveLength(0);
    expect(world.strays).toEqual([]);
  });

  it("never keeps a pass past 5 minutes, whatever the dashboard says", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    let mints = 0;
    const client = direct(async () => rpc("ok"), () => (mints++, goodPass(PID, { expiresInS: 1e9 })));
    await client.call(PID, "list_files", {}, READ);
    clock.mockReturnValue(start + 241_000);
    await client.call(PID, "list_files", {}, READ);
    expect(mints).toBe(2);
  });

  it("forgets expired passes of other projects", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const client = direct(async () => rpc("ok"));
    await client.call(PID, "list_files", {}, READ);
    clock.mockReturnValue(start + 241_000);
    await client.call(PID2, "list_files", {}, READ);
    expect((client as unknown as { passes: Map<string, unknown> }).passes.size).toBe(1);
  });

  it("a cancelled request is not sent, or is aborted and not sent again", async () => {
    let sent = 0;
    const controller = new AbortController();
    const client = direct((_input, init) => {
      sent++;
      return new Promise((_, reject) => {
        init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        controller.abort();
      });
    });
    const opts = { changes: true, timeoutMs: 10_000_000, signal: controller.signal };
    await expect(client.call(PID, "tap", {}, opts)).rejects.toMatchObject({ code: "TIMEOUT", retryable: false });
    expect(sent).toBe(1);
    await expect(client.call(PID, "tap", {}, opts)).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(sent).toBe(1);
  });

  it("one deadline covers minting, sending and the retry", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    let sent = 0;
    // Minting used up all but 20 ms, so a silent service is given 20 ms, not the tool's own timeout.
    const slow = direct(
      (_input, init) => new Promise((_, reject) => (sent++, init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))),
      () => (clock.mockReturnValue(start + CALL_DEADLINE_MS - 20), goodPass()),
    );
    await expect(slow.call(PID, "tap", {}, { changes: true, timeoutMs: 10_000_000 })).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(sent).toBe(1);
    // A 401 after the deadline is not sent again.
    clock.mockReturnValue(start);
    let again = 0;
    const late = direct(async () => (again++, clock.mockReturnValue(start + CALL_DEADLINE_MS), httpError(401, "unauthorized")));
    await expect(late.call(PID, "tap", {}, CHANGE)).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(again).toBe(1);
  });

  it("a late 401 does not drop the newer pass another call already holds", async () => {
    let mints = 0;
    let releaseSecond!: () => void;
    const second = new Promise<void>(resolve => (releaseSecond = resolve));
    const client = direct(
      async (_input, init) => {
        const tool = JSON.parse(init.body as string).params.name as string;
        const old = new Headers(init.headers).get("authorization") === `Bearer v1.pass-${first}.mac`;
        if (!old) {
          if (tool === "one") releaseSecond();
          return rpc("ok");
        }
        if (tool === "two") await second;
        return httpError(401, "unauthorized");
      },
      () => (mints++, goodPass()),
    );
    const first = minted + 1;
    await Promise.all([client.call(PID, "one", {}, READ), client.call(PID, "two", {}, READ)]);
    expect(mints).toBe(2);
  });

  it.each([
    ["a link with a query", { url: `${LINK}?t=1` }],
    ["a link that holds the pass", { pass: "v1.fixed-pass.mac", url: `${DASH}/simulator/open/v1.fixed-pass.mac` }],
  ])("refuses %s", async (_what, extra) => {
    await expect(direct(async () => rpc("ok"), () => goodPass(PID, extra)).open(PID)).rejects.toMatchObject({ code: "BAD_ANSWER" });
  });

  it.each([
    ["an image of another type", { type: "image", mimeType: "image/svg+xml", data: "QUJD" }],
    ["an image that is too big", { type: "image", mimeType: "image/png", data: "A".repeat(6_000_001) }],
  ])("drops %s", async (_what, block) => {
    const client = direct(async () => Response.json({ result: { content: [block] } }));
    await expect(client.call(PID, "screenshot", {}, READ)).rejects.toMatchObject({ code: "BAD_ANSWER" });
  });

  it("does not read an answer over 8 MiB", async () => {
    const client = direct(async () => rpc("x".repeat(9 * 1024 * 1024)));
    await expect(client.call(PID, "read_file", {}, READ)).rejects.toMatchObject({ code: "SIMULATOR_UNREACHABLE" });
  });

  it("shares the per-user rate limit", async () => {
    mockWorld({ dash: { "GET /api/agent/simulator/projects": () => Response.json({ workspaces: [] }) } });
    await withClient(async client => {
      let limited = 0;
      for (let i = 0; i < 61; i++) if ((await call(client, "simulator_projects")).isError) limited++;
      expect(limited).toBeGreaterThan(0);
    });
  });
});

describe("Sentry breadcrumbs", () => {
  it("carry no simulator project id", () => {
    for (const url of [`${SIM}/mcp/${PID}`, `${DASH}/api/agent/simulator/projects/${PID}/pass`]) {
      const crumb = beforeBreadcrumb({ category: "fetch", data: { url, method: "POST" } });
      expect(crumb.data.url).not.toContain(PID);
      expect(crumb.data.url).toContain("<project>");
    }
  });
});

const GH = { SIMULATOR_GITHUB_TOOLS_ENABLED: "1" } as Partial<Env>;
const SEND = "simulator_send_to_github";
const CHANGES_TOOL = "simulator_github_changes";
const SEND_ARGS = { project_id: PID, title: "Fix the list", note: "Details", rev: 7 };

describe("GitHub tools: listed only behind SIMULATOR_GITHUB_TOOLS_ENABLED", () => {
  const list = async (overrides: Partial<Env>) => {
    let tools: Awaited<ReturnType<Client["listTools"]>>["tools"] = [];
    mockWorld();
    await withClient(async client => {
      tools = (await client.listTools()).tools;
    }, overrides);
    return tools;
  };

  it("is \"1\" on stage and in production", () => {
    const [prod, stage] = wranglerRaw.split('"staging": {');
    expect(prod).toContain('"SIMULATOR_GITHUB_TOOLS_ENABLED": "1"');
    expect(stage).toContain('"SIMULATOR_GITHUB_TOOLS_ENABLED": "1"');
  });

  it("any value but \"1\", or none: the tool list is exactly as without the variable", async () => {
    const before = await list({ SIMULATOR_GITHUB_TOOLS_ENABLED: undefined } as Partial<Env>);
    expect(before.filter(t => t.name.startsWith("simulator_")).map(t => t.name)).toEqual(TOOLS);
    for (const flag of ["0", "", "on", "true"]) {
      expect(await list({ SIMULATOR_GITHUB_TOOLS_ENABLED: flag } as Partial<Env>), flag).toEqual(before);
    }
  });

  it("\"1\": adds the two tools and changes no other; off with the simulator tools off", async () => {
    const before = await list({});
    const after = await list(GH);
    expect(after.filter(t => t.name !== SEND && t.name !== CHANGES_TOOL)).toEqual(before);
    expect(after.length).toBe(before.length + 2);
    const off = await list({ ...GH, SIMULATOR_TOOLS_ENABLED: "0" });
    expect(off.filter(t => t.name.startsWith("simulator_"))).toEqual([]);
  });

  it("has the contract's descriptions, inputs and annotations", async () => {
    const tools = Object.fromEntries((await list(GH)).map(t => [t.name, t]));
    const changes = tools[CHANGES_TOOL];
    expect(changes.description).toContain("List what would be sent to GitHub: the repository, each changed file, what is left out, and the pull request if there is one. The last line is `rev`, which simulator_send_to_github needs.");
    expect(Object.keys(changes.inputSchema.properties!)).toEqual(["project_id"]);
    expect(changes.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    const send = tools[SEND];
    expect(send.description).toContain("Send the project's changes to GitHub as a pull request. Only when the person has asked for it. The first send opens a pull request; later ones add a commit to it while it is open. It never merges. Call simulator_github_changes first and pass its rev.");
    expect(send.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
    expect(Object.keys(send.inputSchema.properties!).sort()).toEqual(["note", "project_id", "rev", "title"]);
    expect([...(send.inputSchema.required as string[])].sort()).toEqual(["project_id", "rev", "title"]);
    expect(send.inputSchema.properties).toMatchObject({ title: { type: "string", maxLength: 200 }, note: { type: "string", maxLength: 20000 }, rev: { type: "integer" } });
  });

  it("refuses a title of two lines or an over-long one before anything is asked", async () => {
    const world = mockWorld();
    await withClient(async client => {
      for (const title of ["a\nb", "a".repeat(201), ""]) {
        expect((await call(client, SEND, { ...SEND_ARGS, title })).isError).toBe(true);
      }
    }, GH);
    expect(world.sim).toHaveLength(0);
  });

  it("forwards each call under the service's name, without project_id", async () => {
    const world = mockWorld({ sim: r => rpc(r.body.params.name === "github_changes" ? "acme/app main\nrev: 7" : "Sent. Pull request #3: https://github.com/acme/app/pull/3") });
    await withClient(async client => {
      expect(textOf(await call(client, CHANGES_TOOL, { project_id: PID }))).toBe("acme/app main\nrev: 7");
      const sent = await call(client, SEND, SEND_ARGS);
      expect(sent.isError).toBeFalsy();
      expect(textOf(sent)).toContain("Pull request #3");
    }, GH);
    expect(world.sim.map(r => r.body.params)).toEqual([
      { name: "github_changes", arguments: {} },
      { name: "send_to_github", arguments: { title: "Fix the list", note: "Details", rev: 7 } },
    ]);
  });
});

describe("GitHub tools: a lost answer is UNCLEAR, a refusal is not", () => {
  const ASK = /may or may not have been sent.*call simulator_github_changes before sending again/;
  const sendOnce = async (sim: Handler, options: Parameters<typeof mockWorld>[0] = {}) => {
    vi.restoreAllMocks();
    const world = mockWorld({ sim, ...options });
    let result!: R & { _meta?: Record<string, unknown> };
    await withClient(async client => {
      result = await call(client, SEND, SEND_ARGS);
    }, GH);
    return { world, result };
  };

  it.each<[string, Handler]>([
    ["a 500", () => httpError(500, "internal")],
    ["a timeout", () => Promise.reject(new DOMException("aborted", "AbortError"))],
    ["a dropped connection", () => Promise.reject(new TypeError("network lost"))],
    ["a body that breaks off", () => new Response(new ReadableStream({ pull: c => c.error(new TypeError("reset")) }))],
    ["an answer it cannot read", () => new Response("<html>")],
    ["a redirect", () => new Response(null, { status: 302, headers: { location: "https://evil.example.test/" } })],
    ["the service's internal error", () => coded("something went wrong", "internal")],
    ["a lost answer from GitHub", () => coded("GitHub could not be reached.", "github_unreachable")],
    ["a cut answer from GitHub", () => coded("GitHub sent something else.", "github_cut")],
    ["a tool error with no code", () => rpc("something odd", true)],
    ["a code nobody listed", () => coded("new", "brand_new")],
  ])("%s: sent once, told as UNCLEAR", async (_what, sim) => {
    const { world, result } = await sendOnce(sim);
    const error = errorOf(result);
    expect(error).toMatchObject({ error: "UNCLEAR", retryable: false });
    expect(error.message).toMatch(ASK);
    expect(error.message).not.toMatch(/failed|simulator_read_/i);
    expect(world.sim).toHaveLength(1);
  });

  it.each(["stale", "conflicts", "no_changes", "workflow", "left_out", "importing", "branch_moved", "latest_first", "too_many_pulls", "pull_closed", "access_removed", "github_off", "unchecked", "github_busy", "github_refused", "github_gone", "too_big", "bad_request", "not_connected", "read_only", "no_access", "not_allowed", "not_found", "busy", "tool"])(
    "%s is a refusal: its code and message are kept",
    async code => {
      const { result } = await sendOnce(() => coded("words from the service no tab is open", code));
      const error = errorOf(result);
      expect(error).toMatchObject({ error: "SIMULATOR_ERROR", code, retryable: false, message: "words from the service no tab is open" });
      expect(result._meta).toEqual({ error: code });
    },
  );

  it.each<[string, Handler, string]>([
    ["HTTP 403", () => httpError(403, "no_access"), "ACCESS_DENIED"],
    ["HTTP 413", () => httpError(413, "too_big"), "TOO_BIG"],
    ["HTTP 429", () => httpError(429, "slow_down"), "RATE_LIMITED"],
    ["a foreign 404", () => new Response("no", { status: 404 }), "SIMULATOR_UNREACHABLE"],
    ["a service without the tool", () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "unknown tool" } }), "SIMULATOR_UNSUPPORTED"],
  ])("%s: nothing was sent, so not UNCLEAR", async (_what, sim, expected) => {
    expect(errorOf((await sendOnce(sim)).result).error).toBe(expected);
  });

  it.each<[string, Handler]>([
    ["a pass that times out", () => Promise.reject(new DOMException("aborted", "AbortError"))],
    ["a pass the dashboard answers 500", () => dashError(500, { error: "x" })],
  ])("%s: the service was never asked, so not UNCLEAR", async (_what, handler) => {
    const { world, result } = await sendOnce(() => rpc("ok"), { dash: { [PASS_ROUTE]: handler } });
    expect(errorOf(result).error).not.toBe("UNCLEAR");
    expect(world.sim).toHaveLength(0);
  });

  it("a lost read is not UNCLEAR, and a refused read keeps its code", async () => {
    for (const [sim, expected] of [[() => Promise.reject(new TypeError("network lost")), "SIMULATOR_UNREACHABLE"], [() => coded("Still bringing the files in.", "importing"), "SIMULATOR_ERROR"]] as Array<[Handler, string]>) {
      vi.restoreAllMocks();
      mockWorld({ sim });
      await withClient(async client => {
        expect(errorOf(await call(client, CHANGES_TOOL, { project_id: PID })).error).toBe(expected);
      }, GH);
    }
  });

  it("gives a send all of the call's deadline, and a read 30 s", async () => {
    mockWorld({ sim: () => rpc("ok") });
    const spy = vi.spyOn(SimulatorClient.prototype, "call");
    await withClient(async client => {
      await call(client, SEND, SEND_ARGS);
      await call(client, CHANGES_TOOL, { project_id: PID });
    }, GH);
    expect(spy.mock.calls.map(c => [c[1], c[3].timeoutMs, c[3].changes])).toEqual([
      ["send_to_github", CALL_DEADLINE_MS, true],
      ["github_changes", 30_000, false],
    ]);
  });
});

describe("GitHub tools: privacy", () => {
  it("no title, note, repository or path reaches the logs, analytics, usage counts or Sentry", async () => {
    const lines: string[] = [];
    for (const level of ["log", "warn", "error", "info", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(JSON.stringify(args)));
    }
    const points: unknown[] = [];
    vi.mocked(Sentry.captureException).mockClear();
    const answers: Handler[] = [
      () => rpc("SECRETOWNER/SECRETREPO main\nchanged SECRETDIR/SECRETFILE\nrev: 1"),
      () => rpc("Sent. Pull request #3: https://github.com/SECRETOWNER/SECRETREPO/pull/3"),
      () => coded("Scry cannot send workflow files: SECRETDIR/SECRETFILE", "workflow"),
      () => coded("SECRETDIR/SECRETFILE", "brand_new"),
      () => Promise.reject(new TypeError("SECRETTITLE SECRETOWNER/SECRETREPO")),
    ];
    let next = 0;
    const world = mockWorld({ sim: r => answers[next++](r) });
    const args = { project_id: PID, title: "SECRETTITLE", note: "SECRETNOTE", rev: 1 };
    await withClient(async client => {
      const tools = (await client.listTools()).tools;
      for (const name of [SEND, CHANGES_TOOL]) {
        expect(NO_AGENT_ARGS_TOOLS.has(name), name).toBe(true);
        expect(Object.keys(tools.find(t => t.name === name)!.inputSchema.properties!), name).not.toContain("context");
      }
      await call(client, CHANGES_TOOL, { project_id: PID });
      for (let i = 0; i < 4; i++) await call(client, SEND, args);
      await call(client, SEND, { ...args, title: "SECRETTITLE\nSECRETTITLE" });
      await new Promise(resolve => setTimeout(resolve, 100));
    }, { ...GH, MCP_USAGE: { writeDataPoint: (p: unknown) => void points.push(p) } as unknown as AnalyticsEngineDataset, ANALYTICS_SINKS: "log", ANALYTICS_AGENT_ARGS: "on" } as Partial<Env>);
    expect(world.sim).toHaveLength(5);
    const all = `${lines.join("\n")}\n${JSON.stringify(points)}`;
    expect(all).toContain(SEND);
    for (const secret of ["SECRET", "v1.pass", PID]) expect(all).not.toContain(secret);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });
});

describe("hosted simulator chat discovery", () => {
  const chat = ["simulator_chat_connect", "simulator_chat_listen", "simulator_chat_reply", "simulator_chat_disconnect"];
  it("lists only the four opt-in chat tools alongside the usual tools, without analytics arguments", async () => {
    const world = mockWorld();
    await withClient(async client => {
      const tools = (await client.listTools()).tools.filter(t => t.name.startsWith("simulator_"));
      expect(tools.map(t => t.name).sort()).toEqual([...TOOLS, ...chat].sort());
      for (const name of chat) {
        const tool = tools.find(t => t.name === name)!;
        expect(tool.annotations?.readOnlyHint).toBe(false);
        expect(tool.annotations?.idempotentHint).toBe(false);
        expect(tool.inputSchema.required).toContain("project_id");
        expect(tool.inputSchema.required?.includes("listener")).toBe(name !== "simulator_chat_connect");
        expect(tool.inputSchema.properties).not.toHaveProperty("context");
        expect(tool.inputSchema.properties).not.toHaveProperty("conversation_id");
        expect(NO_AGENT_ARGS_TOOLS.has(name)).toBe(true);
      }
    }, { SIMULATOR_CHAT_TOOLS_ENABLED: "1", ANALYTICS_AGENT_ARGS: "on" });
    expect(world.dash).toHaveLength(0);
    expect(world.sim).toHaveLength(0);
  });
  it("requires literal 1 and the parent switch, independently of GitHub", async () => {
    for (const [flag, parent] of [[undefined, "1"], ["0", "1"], ["true", "1"], ["1", "0"]]) {
      await withClient(async client => {
        const names = (await client.listTools()).tools.map(t => t.name);
        expect(names.filter(n => n.startsWith("simulator_chat_"))).toEqual([]);
        expect(names.includes("simulator_status")).toBe(parent === "1");
      }, { SIMULATOR_CHAT_TOOLS_ENABLED: flag, SIMULATOR_TOOLS_ENABLED: parent, SIMULATOR_GITHUB_TOOLS_ENABLED: "1" });
    }
  });
  it("enables chat on staging and gives production a separate operational switch", () => {
    const [prod, stage] = wranglerRaw.split('"staging": {');
    expect(stage).toContain('"SIMULATOR_CHAT_TOOLS_ENABLED": "1"');
    expect(prod.match(/"SIMULATOR_CHAT_TOOLS_ENABLED": "[01]"/g)).toHaveLength(1);
  });
});

describe("hosted simulator chat privacy", () => {
  it("guarantee-5 keeps messages and listener proofs out of logs, errors, request headers and non-chat calls", async () => {
    const lines: string[] = [];
    for (const level of ["log", "warn", "error", "info", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(JSON.stringify(args)));
    }
    const points: unknown[] = [];
    vi.mocked(Sentry.captureException).mockClear();
    const session = "a".repeat(32) + "." + "b".repeat(64);
    const listener = "f".repeat(32);
    const turn = "test_turn_0123456789";
    const world = mockWorld({ sim: ({ body }) => {
      const envelope = { jsonrpc: "2.0", id: body.id };
      if (body.method === "initialize") {
        return Response.json({ ...envelope, result: { protocolVersion: "2025-06-18" } }, { headers: { "mcp-session-id": session } });
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      const reply = (value: object) => Response.json({ ...envelope, result: { content: [{ type: "text", text: JSON.stringify(value) }] } });
      switch (body.params.name) {
        case "chat_connect": return reply({ name: "SECRET_AGENT", code: "FACEFADE", status: "pending", listener });
        case "chat_listen": return reply({ turn, text: "SECRET_MESSAGE", attachments: [{ kind: "selection", label: "test", text: "SECRET_FILE" }] });
        case "chat_reply": return Response.json({ ...envelope, result: { isError: true, _meta: { error: "stopped" }, content: [{ type: "text", text: "SECRET_DETAIL " + listener }] } });
        case "chat_disconnect": return reply({ status: "disconnected" });
        default: return rpc("ready");
      }
    } });
    await withClient(async client => {
      const args = { project_id: PID, context: "SECRET_CONTEXT", conversation_id: "SECRET_CHAT" };
      const result = await call(client, "simulator_chat_connect", { ...args, name: "SECRET_AGENT" });
      expect(JSON.parse(textOf(result)).listener).toBe(listener);
      const active = { ...args, listener };
      expect(JSON.parse(textOf(await call(client, "simulator_chat_listen", active))).text).toBe("SECRET_MESSAGE");
      const reply = await call(client, "simulator_chat_reply", { ...active, turn, text: "SECRET_REPLY" });
      expect(errorOf(reply).code).toBe("stopped");
      expect(textOf(reply)).not.toMatch(/SECRET|fffffff/);
      await call(client, "simulator_chat_disconnect", active);
      expect(textOf(await call(client, "simulator_status", args))).toBe("ready");
      await new Promise(resolve => setTimeout(resolve, 60));
    }, {
      SIMULATOR_CHAT_TOOLS_ENABLED: "1", ANALYTICS_AGENT_ARGS: "on", ANALYTICS_SINKS: "log",
      MCP_USAGE: { writeDataPoint: (p: unknown) => void points.push(p) } as unknown as AnalyticsEngineDataset,
    });
    expect(world.dash).toHaveLength(1);
    expect(world.sim).toHaveLength(7);
    const normal = world.sim.at(-1)!;
    expect(normal.headers.has("mcp-session-id")).toBe(false);
    expect(normal.headers.has("x-scry-simulator-chat")).toBe(false);
    expect(normal.body.params).toEqual({ name: "status", arguments: {} });
    const output = [lines.join("\n"), JSON.stringify(points)].join("\n");
    expect(output).toContain("simulator_chat_listen");
    for (const sensitive of [PID, listener, turn, session, "SECRET", "FACEFADE", "v1.pass"]) expect(output).not.toContain(sensitive);
    for (const s of world.sim) {
      const location = s.url + JSON.stringify(Object.fromEntries(s.headers));
      expect(location).not.toContain(listener);
      expect(location).not.toContain("SECRET");
      expect(s.headers.get("x-scry-request-id")).toMatch(/^[A-Z0-9]{26}$/);
      expect(JSON.stringify(s.body)).not.toContain("SECRET_CONTEXT");
    }
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });
});
