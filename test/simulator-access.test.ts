/**
 * A dashboard denial hides simulator tools. With no clear answer, the last decision or the initial list stands.
 * The first tools/list through the real Worker is covered in session-owner.test.ts.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScryMCP } from "../src/mcp";

const DASH = "https://dashboard.example.test";
const ROUTE = `${DASH}/api/agent/simulator/projects`;
const MIN = 60_000;

class TestScryMCP extends ScryMCP {
  constructor(state: DurableObjectState, bindings: Env) {
    super(state, bindings);
  }
}

const yes = () => Response.json({ workspaces: [] });
const no = () => Response.json({ error: "not_found" }, { status: 404 });

function dashboard(answer: () => Response | Promise<Response>) {
  const asked: string[] = [];
  const state = { answer };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return state.answer();
  });
  return { asked, state };
}

const realNow = Date.now.bind(Date);
/** `minutes` after now, for what is remembered to grow old. */
let start = 0;
function at(minutes: number) {
  vi.spyOn(Date, "now").mockReturnValue(start + minutes * MIN);
}

type Session = (uid?: string) => Promise<string[]>;

/** One MCP session; every call is a new server instance on the same storage, as after hibernation. */
async function session(test: (list: Session) => Promise<void>, overrides: Partial<Env> = {}) {
  start = realNow();
  const stub = env.MCP_OBJECT.get(env.MCP_OBJECT.newUniqueId());
  await runInDurableObject(stub, async (_instance, state) => {
    await test(async (uid = "u1") => {
      const agent = new TestScryMCP(state, {
        ...env,
        SCRY_ENV: "staging",
        SCRY_CALLER_ASSERTION_SECRET: "test-caller-assertion-secret",
        SCRY_AGENT_ASSERTION_SECRET: "sim-agent-assertion-secret",
        SCRY_DASHBOARD_API_URL: DASH,
        MCP_USAGE: undefined,
        SIMULATOR_TOOLS_ENABLED: "1",
        SIMULATOR_URL: "https://simulator.example.test",
        ...overrides,
      });
      agent.props = { firebaseUid: uid, email: "u1@example.test", displayName: "U", emailVerified: true };
      await agent.init();
      const client = new Client({ name: "t", version: "1" });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await agent.server.connect(serverSide);
      await client.connect(clientSide);
      const { tools } = await client.listTools();
      await client.close();
      const names = tools.map(t => t.name);
      expect(names).toContain("whoami");
      return names.filter(n => n.startsWith("simulator_"));
    });
  });
}

const count = async (list: Session) => (await list()).length;

vi.setConfig({ testTimeout: 30_000 });
afterEach(() => vi.restoreAllMocks());

describe("who the simulator tools are listed for", () => {
  it("an allowed account gets all 18, asked once", async () => {
    const world = dashboard(yes);
    await session(async list => expect(await count(list)).toBe(18));
    expect(world.asked).toEqual([ROUTE]);
  });

  it("with the picture and phone vars on: 20 for an allowed account, none for a refused one", async () => {
    const on = { SIMULATOR_PICTURES_TOOL_ENABLED: "1", SIMULATOR_PHONE_TOOL_ENABLED: "1" } as Partial<Env>;
    dashboard(yes);
    await session(async list => expect(await count(list)).toBe(20), on);
    dashboard(no);
    await session(async list => expect(await count(list)).toBe(0), on);
  });

  it("the dashboard's own 404: none listed, the other tools are", async () => {
    dashboard(no);
    await session(async list => expect(await count(list)).toBe(0));
  });

  // Listing grants nothing, and many clients list once: a slow first answer must not cost someone the tools.
  it.each<[string, () => Response | Promise<Response>]>([
    ["401", () => Response.json({ error: "invalid_caller_assertion" }, { status: 401 })],
    ["a web page 404", () => new Response("<html>not here</html>", { status: 404 })],
    ["403", () => new Response("blocked", { status: 403 })],
    ["429", () => Response.json({ error: "rate_limited" }, { status: 429 })],
    ["500", () => Response.json({ error: "internal_error" }, { status: 500 })],
    ["a 200 web page", () => new Response("<html>sign in</html>")],
    ["a dropped connection", () => Promise.reject(new TypeError("network lost"))],
    ["no answer", () => new Promise<Response>(() => {})],
    ["a body that never ends", () => new Response(new ReadableStream({}))],
  ])("%s is no answer: all 18 listed, and it gives up in time", async (_what, answer) => {
    dashboard(answer);
    const started = performance.now();
    await session(async list => expect(await count(list)).toBe(18));
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it.each(["0", "", undefined])("var %j: nothing is asked", async value => {
    const world = dashboard(yes);
    await session(async list => expect(await count(list)).toBe(0), { SIMULATOR_TOOLS_ENABLED: value });
    expect(world.asked).toEqual([]);
  });

  it("without the dashboard secret: none listed, nothing asked", async () => {
    const world = dashboard(yes);
    await session(async list => expect(await count(list)).toBe(0), { SCRY_AGENT_ASSERTION_SECRET: undefined });
    expect(world.asked).toEqual([]);
  });
});

describe("connecting while the check is still waiting", () => {
  it("never shows a list without the other tools", async () => {
    let answer!: (r: Response) => void;
    const world = dashboard(() => new Promise<Response>(resolve => { answer = resolve; }));
    const stub = env.MCP_OBJECT.get(env.MCP_OBJECT.newUniqueId());
    await runInDurableObject(stub, async (_instance, state) => {
      const agent = new TestScryMCP(state, {
        ...env,
        SCRY_AGENT_ASSERTION_SECRET: "sim-agent-assertion-secret",
        SCRY_DASHBOARD_API_URL: DASH,
        MCP_USAGE: undefined,
        SIMULATOR_TOOLS_ENABLED: "1",
      });
      agent.props = { firebaseUid: "u1", email: "u1@example.test", displayName: "U", emailVerified: true };
      const started = agent.init();
      await vi.waitFor(() => expect(world.asked).toHaveLength(1));
      const client = new Client({ name: "t", version: "1" });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await agent.server.connect(serverSide);
      await client.connect(clientSide);
      const names = async () => (await client.listTools()).tools.map(t => t.name);
      const early = await names();
      answer(yes());
      await started;
      const late = await names();
      await client.close();
      expect(early).toContain("whoami");
      expect(late.filter(n => !n.startsWith("simulator_"))).toEqual(early);
      expect(late.length - early.length).toBe(18);
    });
  });
});

describe("what is remembered between wake-ups", () => {
  it.each<[string, () => Response, number]>([["yes", yes, 18], ["no", no, 0]])(
    "a %s is not asked again for 10 minutes", async (_what, answer, tools) => {
      const world = dashboard(answer);
      await session(async list => {
        await list();
        at(9);
        expect(await count(list)).toBe(tools);
        expect(world.asked).toHaveLength(1);
        at(11);
        await list();
        expect(world.asked).toHaveLength(2);
      });
    });

  it("one user's yes is not used for another, who gets a no", async () => {
    const world = dashboard(yes);
    await session(async list => {
      await list();
      world.state.answer = no;
      expect(await list("u2")).toEqual([]);
      expect(world.asked).toHaveLength(2);
    });
  });

  it("one user's no is not used for another, whose check fails", async () => {
    const world = dashboard(no);
    await session(async list => {
      await list();
      world.state.answer = () => new Response("down", { status: 503 });
      expect(await list("u2")).toHaveLength(18);
    });
  });

  it("a yes outlasts failed checks", async () => {
    const world = dashboard(yes);
    await session(async list => {
      await list();
      world.state.answer = () => new Response("down", { status: 503 });
      at(11);
      expect(await count(list)).toBe(18);
      at(300);
      expect(await count(list)).toBe(18);
    });
  });

  it.each<[string, () => Response]>([
    ["a 401", () => Response.json({ error: "invalid_caller_assertion" }, { status: 401 })],
    ["a 403", () => new Response("blocked", { status: 403 })],
    ["a web page 404", () => new Response("<html>not here</html>", { status: 404 })],
  ])("%s is a failed check, not a no: the yes is kept", async (_what, answer) => {
    const world = dashboard(yes);
    await session(async list => {
      await list();
      world.state.answer = answer;
      at(11);
      expect(await count(list)).toBe(18);
    });
  });

  it("a later no drops the yes at once, and failures after it do not bring it back", async () => {
    const world = dashboard(yes);
    await session(async list => {
      await list();
      world.state.answer = no;
      at(11);
      expect(await count(list)).toBe(0);
      world.state.answer = () => new Response("down", { status: 503 });
      at(22);
      expect(await count(list)).toBe(0);
      at(24);
      expect(await count(list)).toBe(0);
    });
  });

  it("after a failure it asks again in a minute, not on every wake", async () => {
    const world = dashboard(() => new Response("down", { status: 503 }));
    await session(async list => {
      await list();
      await list();
      expect(world.asked).toHaveLength(1);
      world.state.answer = no;
      at(1.1);
      expect(await count(list)).toBe(0);
    });
  });
});
