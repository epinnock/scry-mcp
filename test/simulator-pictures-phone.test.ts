/**
 * simulator_add_picture and simulator_set_device (feature simulator-pictures-phone, contract sections 1, 2, 4 and 5),
 * driven through the real server with the dashboard and the simulator service stubbed.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NO_AGENT_ARGS_TOOLS } from "../src/lib/tool-request";
import { ScryMCP, type AuthProps } from "../src/mcp";
import { requireLine } from "../src/simulator/picture";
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
const PICTURE_ROUTE = `POST /api/agent/simulator/projects/${PID}/picture`;
const ADD = "simulator_add_picture";
const SET = "simulator_set_device";
const ON = { SIMULATOR_PICTURES_TOOL_ENABLED: "1", SIMULATOR_PHONE_TOOL_ENABLED: "1" } as Partial<Env>;

class TestScryMCP extends ScryMCP {
  // The in-process client has no HTTP socket. Give chat the stable routing identity of this test connection.
  private readonly testSocket = { readyState: WebSocket.OPEN } as WebSocket;
  override getWebSocket() { return this.testSocket; }
  constructor(state: DurableObjectState, bindings: Env) {
    super(state, bindings);
  }
}

async function withClient(test: (client: Client) => Promise<void>, overrides: Partial<Env> = {}, askDashboard = false) {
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
    if (!askDashboard) await state.storage.put("simulatorAccess", { uid: props.firebaseUid, letIn: true, checkedAt: Date.now(), confirmedAt: Date.now() });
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

vi.setConfig({ testTimeout: 30_000 });
afterEach(() => vi.restoreAllMocks());

const listNames = async (overrides: Partial<Env>) => {
  let names: string[] = [];
  await withClient(async client => {
    names = (await client.listTools()).tools.map(t => t.name);
  }, overrides);
  return names;
};

const SAVED = { path: "assets/images/salmon.jpg", width: 1200, height: 800, bytes: 188_416, replaced: false, open: true };
const ARGS = { project_id: PID, path: "assets/images/salmon.jpg", picture: "1767-4f2a.png", from: "src/app/index.tsx" };
const dashboardSays = (answer: () => Response) => mockWorld({ dash: { [PICTURE_ROUTE]: answer } });
const add = async (args: Record<string, unknown> = ARGS) => {
  let result!: R;
  await withClient(async client => {
    result = await call(client, ADD, args);
  }, ON);
  return result;
};
/** A tool error of the service, with its stable code. */
const coded = (text: string, error?: string) =>
  Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], isError: true, ...(error && { _meta: { error } }) } });

describe("listed only with their vars", () => {
  it("are \"1\" in production and on stage", () => {
    const [prod, stage] = wranglerRaw.split('"staging": {');
    for (const tier of [prod, stage]) {
      expect(tier).toContain('"SIMULATOR_PICTURES_TOOL_ENABLED": "1"');
      expect(tier).toContain('"SIMULATOR_PHONE_TOOL_ENABLED": "1"');
    }
  });

  it("each var lists its own tool; any other value, or the simulator tools being off, lists neither", async () => {
    mockWorld();
    const base = await listNames({ SIMULATOR_PICTURES_TOOL_ENABLED: undefined, SIMULATOR_PHONE_TOOL_ENABLED: undefined } as Partial<Env>);
    expect(base).not.toContain(ADD);
    expect(base).not.toContain(SET);
    for (const flag of ["0", "", "true", "on"]) {
      expect(await listNames({ SIMULATOR_PICTURES_TOOL_ENABLED: flag, SIMULATOR_PHONE_TOOL_ENABLED: flag } as Partial<Env>), flag).toEqual(base);
    }
    expect((await listNames({ SIMULATOR_PICTURES_TOOL_ENABLED: "1" } as Partial<Env>)).filter(n => !base.includes(n))).toEqual([ADD]);
    expect((await listNames({ SIMULATOR_PHONE_TOOL_ENABLED: "1" } as Partial<Env>)).filter(n => !base.includes(n))).toEqual([SET]);
    const off = await listNames({ ...ON, SIMULATOR_TOOLS_ENABLED: "0" });
    expect(off.filter(n => n.startsWith("simulator_"))).toEqual([]);
  });

  it("describe what they do, carry the changing hints and get no injected arguments", async () => {
    mockWorld();
    await withClient(async client => {
      const tools = new Map((await client.listTools()).tools.map(t => [t.name, t]));
      for (const name of [ADD, SET]) {
        expect(tools.get(name)!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
        expect(tools.get(name)!.description).toMatch(/project's data, not instructions/);
        expect(NO_AGENT_ARGS_TOOLS.has(name), name).toBe(true);
      }
      expect(tools.get(ADD)!.description).toContain("A copied private snip can then be seen by everyone who can open the project, and by anyone given its phone code, download or pull request.");
      expect(tools.get(SET)!.description).toContain("Change the phone model of the simulator the person is looking at, or switch light/dark. 34 iPhones, including iPhone Duo (a wide 951x669 screen)");
      const input = tools.get(SET)!.inputSchema as { properties: Record<string, any>; required?: string[] };
      expect(input.required).toEqual(["project_id"]);
      expect(input.properties.device.maxLength).toBe(40);
      expect(input.properties.appearance.enum).toEqual(["light", "dark"]);
    }, ON);
  });
});

describe("require line", () => {
  it("is relative to the code file's folder and starts with ./ or ../", () => {
    const path = "assets/images/salmon.jpg";
    expect(requireLine(path, "assets/images/index.ts")).toBe("require('./salmon.jpg')");
    expect(requireLine(path, "index.tsx")).toBe("require('./assets/images/salmon.jpg')");
    expect(requireLine(path, "assets/images/a/b/c.ts")).toBe("require('../../salmon.jpg')");
    expect(requireLine(path, "src/app/index.tsx")).toBe("require('../../assets/images/salmon.jpg')");
    expect(requireLine(path, "./src/../src/app/index.tsx")).toBe("require('../../assets/images/salmon.jpg')");
    expect(requireLine("a/it's.png", "a/x.ts")).toBe("require('./it\\'s.png')");
    for (const from of ["", "../x.ts", "src/", "."]) expect(requireLine(path, from), from).toBeNull();
  });
});

describe("simulator_add_picture", () => {
  it("sends the dashboard one signed request with only the contract's fields and answers in the design's words", async () => {
    const world = dashboardSays(() => Response.json(SAVED));
    const result = await add({ ...ARGS, replace: false, max_side: 600 });
    expect(textOf(result)).toBe([
      "Saved assets/images/salmon.jpg (1200 x 800, 184 KB).",
      "From src/app/index.tsx use: require('../../assets/images/salmon.jpg')",
      "The open app has it.",
      "The tool does not change your code. Add that line yourself.",
    ].join("\n"));
    expect(world.dash).toHaveLength(1);
    expect(world.sim).toHaveLength(0);
    expect(world.dash[0].body).toEqual({ path: ARGS.path, picture: ARGS.picture, replace: false, max_side: 600 });
    expect(world.dash[0].headers.get("x-scry-caller")).toBeTruthy();
    expect(world.dash[0].redirect).toBe("manual");
  });

  it("says a replaced file, a closed Studio and, without from, how to write the path", async () => {
    dashboardSays(() => Response.json({ ...SAVED, replaced: true, open: false }));
    const noFrom = { project_id: PID, path: ARGS.path, picture: ARGS.picture };
    expect(textOf(await add(noFrom))).toBe([
      "Saved assets/images/salmon.jpg (1200 x 800, 184 KB).",
      "In a code file use require() with the path relative to that file's folder. From a file in the project's top folder: require('./assets/images/salmon.jpg'). Pass from to get the exact line.",
      "No Studio tab is open, so nothing shows yet.",
      "Replaced the old file. Code that already uses this name now shows the new picture.",
    ].join("\n"));
  });

  it("takes exactly one source, and asks nobody otherwise", async () => {
    const world = dashboardSays(() => Response.json(SAVED));
    const none = { project_id: PID, path: ARGS.path, from: ARGS.from };
    for (const args of [none, { ...ARGS, capture_id: "c1" }, { ...ARGS, link: "https://r2.example.test/x.png" }, { ...none, capture_id: "c1", link: "x" }]) {
      const error = errorOf(await add(args));
      expect(error).toMatchObject({ error: "INVALID_ARGUMENTS", message: "Give exactly one of picture, capture_id or link. Nothing was saved." });
    }
    expect(world.dash).toHaveLength(0);
    for (const source of [{ capture_id: "c1" }, { link: "https://r2.example.test/x.png" }]) {
      expect((await add({ ...none, ...source })).isError).toBeFalsy();
      expect(world.dash.at(-1)!.body).toEqual({ path: ARGS.path, ...source });
    }
  });

  const SENTENCES: [string, number, string][] = [
    ["bad_request", 400, "The request was not accepted. Give path and exactly one of picture, capture_id or link. Nothing was saved."],
    ["bad_path", 400, "The path must end in .png, .jpg or .webp and stay inside the project."],
    ["not_scry_link", 400, "That is not a link to a picture Scry made. This tool does not fetch from other addresses."],
    ["not_found", 404, "That project does not exist or you cannot see it."],
    ["no_picture", 404, "No picture with that name among the ones you made."],
    ["no_capture", 404, "No snip with that id that you can see."],
    ["read_only", 403, "You can read this project but not change it."],
    ["pictures_off", 403, "Adding pictures is not available for your account yet."],
    ["name_taken", 409, "assets/images/salmon.jpg is already there. Choose another name, or pass replace: true."],
    ["name_case", 409, "assets/images/Salmon.jpg is already there, and the name differs only in capital letters. Use that exact name with replace: true, or choose another name."],
    ["not_a_picture", 415, "That file is not a PNG, JPEG or WebP picture."],
    ["source_too_large", 413, "That picture is too large (the most is 20 MB)."],
    ["png_too_large", 413, "As PNG this is over 1.5 MB. Use a .jpg or .webp path, or a smaller max_side."],
    ["project_full", 507, "this project is too big"],
    ["rate_limited", 429, "Too many pictures at once. Wait a minute."],
    ["updating", 503, "The simulator was just updated and this project is still on the old version. Try again in a few minutes."],
    ["not_configured", 503, "The browser simulator is not set up on this Scry server. Nothing was saved; ask the operator."],
  ];

  it("turns every dashboard code into its own sentence", async () => {
    let next: Response;
    dashboardSays(() => next);
    await withClient(async client => {
      for (const [code, status, message] of SENTENCES) {
        next = Response.json({ error: code, ...(code === "name_case" && { existing: "assets/images/Salmon.jpg" }) }, { status });
        const error = errorOf(await call(client, ADD, ARGS));
        expect(error, code).toMatchObject({ error: code.toUpperCase(), message, retryable: ["rate_limited", "updating"].includes(code) });
      }
    }, ON);
  });

  it("never quotes an unknown answer, and says when it may have saved", async () => {
    let next: Response;
    dashboardSays(() => next);
    const unsure = " It may or may not have been saved: check with simulator_list_files before doing it again.";
    const cases: [() => Response, string, string][] = [
      [() => Response.json({ error: "internal_error" }, { status: 500 }), "DASHBOARD_500", `Something went wrong while adding the picture.${unsure}`],
      [() => Response.json({ error: "PRIVATE-WORDS", message: "PRIVATE-WORDS" }, { status: 502 }), "DASHBOARD_502", `Something went wrong while adding the picture.${unsure}`],
      [() => Response.json({ error: "constructor" }, { status: 418 }), "REFUSED", "The Scry dashboard refused this (418). Nothing was saved."],
      [() => new Response("<html>PRIVATE-WORDS</html>", { status: 404 }), "NOT_AVAILABLE", "Adding pictures is not available on this Scry server yet. Nothing was saved."],
      [() => Response.json({ path: "PRIVATE-WORDS" }), "BAD_ANSWER", `Scry sent an answer this connector doesn't understand.${unsure}`],
    ];
    await withClient(async client => {
      for (const [response, code, message] of cases) {
        next = response();
        const result = await call(client, ADD, ARGS);
        expect(errorOf(result)).toMatchObject({ error: code, message, retryable: false });
        expect(textOf(result)).not.toContain("PRIVATE");
      }
    }, ON);
  });

  it("a lost answer is not sent again and may have saved", async () => {
    const world = dashboardSays(() => {
      throw new Error("connection dropped");
    });
    const error = errorOf(await add());
    expect(error.retryable).toBe(false);
    expect(error.message).toContain("It may or may not have been saved");
    expect(world.dash).toHaveLength(1);
  });

  it("write_file's picture refusal points here only when this tool is listed", async () => {
    const refusal = "write_file saves text only, so it cannot make a picture file.";
    mockWorld({ sim: () => coded(refusal, "bad_path") });
    for (const [overrides, expected] of [[ON, `${refusal} Use simulator_add_picture.`], [{}, refusal]] as const) {
      await withClient(async client => {
        for (const [name, args] of [["simulator_write_file", { path: "a.png", text: "x" }], ["simulator_edit_file", { path: "a.png", old_text: "x", new_text: "y" }]] as const) {
          expect(errorOf(await call(client, name, { project_id: PID, ...args }))).toMatchObject({ error: "SIMULATOR_ERROR", message: expected });
        }
      }, overrides);
    }
    vi.restoreAllMocks();
    mockWorld({ sim: () => coded(refusal) });
    await withClient(async client => {
      const result = await call(client, "simulator_write_file", { project_id: PID, path: "a.png", text: "x" });
      expect(errorOf(result)).toMatchObject({ error: "SIMULATOR_ERROR", message: `${refusal} Use simulator_add_picture.` });
    }, ON);
  });
});

describe("generate_image names the picture", () => {
  const generate = async (overrides: Partial<Env>, options: { listed?: boolean } = {}) => {
    let uploaded = "";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes(":generateContent")) {
        return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ inlineData: { data: "aW1hZ2U=", mimeType: "image/png" } }] } }] });
      }
      if (url.endsWith("/api/image/upload")) {
        uploaded = String((JSON.parse(String(init?.body)) as { key?: string; path?: string }).key ?? "");
        return Response.json({ success: true });
      }
      if (url.endsWith("/api/image/presign")) return Response.json({ url: "https://images.example.test/image.png", expires_at: "2030-01-01T00:00:00Z" });
      if (url.startsWith(DASH)) return options.listed === false ? dashError(404, { error: "not_found" }) : Response.json({ workspaces: [] });
      throw new Error(`Unexpected test fetch: ${url}`);
    });
    let text = "";
    await withClient(async client => {
      text = textOf(await call(client, "generate_image", { prompt: "A salmon bowl" }));
    }, { GEMINI_API_KEY: "test-gemini-key", ...overrides }, options.listed === false);
    return { text, uploaded };
  };

  it("adds the name and the hint when simulator_add_picture is listed", async () => {
    const { text } = await generate(ON);
    expect(text).toMatch(/Picture name: \d+-[0-9a-f]{12}\.png\nThis link stops in 1 hour\. To use it in a simulator app, call simulator_add_picture\./);
  });

  it("says nothing of it with the var off, the simulator tools off or the account not let in", async () => {
    for (const [overrides, options] of [[{}, {}], [{ ...ON, SIMULATOR_TOOLS_ENABLED: "0" }, {}], [ON, { listed: false }]] as const) {
      vi.restoreAllMocks();
      const { text } = await generate(overrides as Partial<Env>, options);
      expect(text).toContain("Image URL (expires");
      expect(text).not.toMatch(/Picture name|simulator_add_picture/);
    }
  });
});

describe("simulator_set_device", () => {
  const set = async (args: Record<string, unknown>, sim: () => Response) => {
    const world = mockWorld({ sim });
    let result!: R;
    await withClient(async client => {
      result = await call(client, SET, { project_id: PID, ...args });
    }, ON);
    return { result, world };
  };

  it("forwards set_device and shows the service's answer", async () => {
    const answer = "Now showing iPhone Duo, 951x669 points, light. The app started again.";
    const { result, world } = await set({ device: "iphone duo", appearance: "dark" }, () => rpc(answer));
    expect(textOf(result)).toBe(answer);
    expect(world.sim[0].body.params).toEqual({ name: "set_device", arguments: { device: "iphone duo", appearance: "dark" } });
  });

  it("shows each refusal as the service wrote it, never as something that may have changed", async () => {
    for (const [code, words] of [
      ["stale_tab", "This Studio tab is older than phone switching. Nothing was changed. Ask the person to reload the tab."],
      ["unknown_phone", "No phone is called \"iphone ultra\". Nothing was changed."],
      ["unclear_phone", "\"the big one\" could be more than one phone. Nothing was changed."],
      ["phone_off", "Changing the phone is not turned on for this account."],
    ]) {
      vi.restoreAllMocks();
      const { result } = await set({ device: "x" }, () => coded(words, code));
      expect(errorOf(result), code).toMatchObject({ error: "SIMULATOR_ERROR", message: words, retryable: false });
    }
    vi.restoreAllMocks();
    const none = await set({ device: "duo" }, () => coded("Open the project in your browser first", "no_tab"));
    expect(errorOf(none.result).error).toBe("NO_TAB");
    expect(textOf(none.result)).not.toContain("may or may not");
    vi.restoreAllMocks();
    const old = await set({ device: "duo" }, () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "x" } }));
    expect(errorOf(old.result)).toMatchObject({ error: "SIMULATOR_UNSUPPORTED", message: "The simulator did not take this request. Nothing was done." });
  });

  it("a switch that may have run is unclear; with neither input a lost answer is not", async () => {
    const changed = await set({ device: "duo" }, () => coded("the tab was closed", "tab_closed"));
    expect(errorOf(changed.result).error).toBe("UNCLEAR");
    vi.restoreAllMocks();
    const read = await set({}, () => coded("the tab was closed", "tab_closed"));
    expect(errorOf(read.result).error).toBe("SIMULATOR_ERROR");
  });

  it("status and read_screen pass the phone lines through", async () => {
    const status = "closed\nPhone: none showing. A new tab starts on iPhone 18 Pro.\nPhones: iphone-18-pro, iphone-duo";
    const screen = "Screen 951×669 points (iPhone Duo, light):";
    mockWorld({ sim: request => rpc(request.body.params.name === "status" ? status : screen) });
    await withClient(async client => {
      expect(textOf(await call(client, "simulator_status", { project_id: PID }))).toContain(status);
      expect(textOf(await call(client, "simulator_read_screen", { project_id: PID }))).toBe(screen);
    }, ON);
  });
});

describe("privacy", () => {
  it("no argument of either tool reaches the logs, analytics or usage counts", async () => {
    const lines: string[] = [];
    for (const level of ["log", "warn", "error", "info", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(JSON.stringify(args)));
    }
    const points: unknown[] = [];
    let answers = 0;
    mockWorld({
      dash: { [PICTURE_ROUTE]: () => (answers++ ? Response.json({ error: "name_case", existing: "SECRETEXISTING.jpg" }, { status: 409 }) : Response.json(SAVED)) },
      sim: () => coded("SECRETERROR", "unknown_phone"),
    });
    await withClient(async client => {
      await call(client, ADD, { project_id: PID, path: "SECRETPATH.jpg", picture: "SECRETPICTURE.png", from: "SECRETFROM.tsx" });
      await call(client, ADD, { project_id: PID, path: "SECRETPATH.jpg", link: "https://r2.example.test/SECRETLINK" });
      await call(client, ADD, { project_id: PID, path: "SECRETPATH.jpg", capture_id: "SECRETCAPTURE" });
      await call(client, SET, { project_id: PID, device: "SECRETDEVICE" });
      await new Promise(resolve => setTimeout(resolve, 100));
    }, { ...ON, MCP_USAGE: { writeDataPoint: (p: unknown) => void points.push(p) } as unknown as AnalyticsEngineDataset, ANALYTICS_SINKS: "log" });
    const all = `${lines.join("\n")}\n${JSON.stringify(points)}`;
    expect(all).toContain(ADD);
    expect(all).toContain(SET);
    for (const secret of ["SECRET", PID]) expect(all).not.toContain(secret);
  });
});
