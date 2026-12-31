/**
 * The browser simulator from the Scry MCP (feature simulator-mcp, contract section 4): list or start a project,
 * then work on it with the same file and screen tools the simulator service offers its `sk-sim-` keys, each with a
 * `project_id` added and a `simulator_` prefix.
 *
 * Registered only when the wrangler var SIMULATOR_TOOLS_ENABLED is "1" (see src/mcp.ts). The two GitHub tools need
 * SIMULATOR_GITHUB_TOOLS_ENABLED "1" as well, `simulator_add_picture` SIMULATOR_PICTURES_TOOL_ENABLED "1" and
 * `simulator_set_device` SIMULATOR_PHONE_TOOL_ENABLED "1". The dashboard still
 * decides per account (switches `browser-simulator` and `simulator-mcp`, 404 until the person is let in).
 *
 * Privacy: one MCP_USAGE point per call (tool name, env, uid); on failure a diagnostic line with a fixed code, the
 * status and the latency. Never an argument (project_id included), a file path, screen text or a pass. The tools are in
 * NO_AGENT_ARGS_TOOLS (src/lib/tool-request.ts), so the analytics wrapper never asks the agent to restate them.
 * Failures the service reports are wrapped with a fixed code, so app text is never read as an error code.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CALL_DEADLINE_MS, SimulatorClient, SimulatorError, UNSURE, type SimulatorAnswer, type SimulatorClientOptions, type SimulatorContent } from "./client";
import { registerChatTools, type HostedChat } from "./chat";
import { ADD_PICTURE_TOOL, registerPictureTool } from "./picture";
import { DATA_NOTE, formatProjects, formatStarted, isClosedStatus, isNoTabError, isUnclearError, openLinkHint, wasNotDrawn } from "./format";

export interface SimulatorToolContext extends SimulatorClientOptions {
  /** The existing 60 requests per minute per user limiter; true when the call may proceed. */
  checkRateLimit: () => boolean;
  /** `tool` alone records usage; `tool:error` writes a diagnostic line (fixed words, status, latency only). */
  log: (tool: string, data: Record<string, unknown>) => void;
  /** Also register the GitHub tools (SIMULATOR_GITHUB_TOOLS_ENABLED). */
  github?: boolean;
  /** Also register simulator_add_picture (SIMULATOR_PICTURES_TOOL_ENABLED). */
  pictures?: boolean;
  /** Also register simulator_set_device (SIMULATOR_PHONE_TOOL_ENABLED). */
  phone?: boolean;
  /** Session-local storage, only when both simulator switches are enabled. */
  chat?: HostedChat;
}

export type ToolResult = { content: SimulatorContent[]; isError?: boolean; _meta?: { error: string } };

const textResult = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const errorResult = (code: string, message: string, retryable: boolean, detail: Record<string, unknown> = {}): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ error: code, message, retryable, ...detail }) }],
  isError: true,
});

const PROJECT_ID = z.string().describe("The simulator project, from simulator_start or simulator_projects.");
const path = () => z.string().describe("Path relative to the project");
const num = (d: string) => z.number().optional().describe(d);
const str = (d: string) => z.string().optional().describe(d);
const bool = (d: string) => z.boolean().optional().describe(d);

/** Screen tools wait for the person's tab (the service allows it 45 s). */
const SCREEN_TIMEOUT_MS = 55_000;
const READ_TIMEOUT_MS = 30_000;
/** A change, then up to 9 s for the tab to say what it did. */
const WRITE_TIMEOUT_MS = 45_000;
const STATUS_MARGIN_MS = 20_000;

type Kind = "read" | "change" | "destroy";
interface Forwarded {
  name: string;
  description: string;
  input: z.ZodRawShape;
  kind: Kind;
  timeoutMs: number;
}
const t = (name: string, description: string, input: z.ZodRawShape, kind: Kind, timeoutMs = SCREEN_TIMEOUT_MS): Forwarded => ({ name, description, input, kind, timeoutMs });

/** The service's own tools (same arguments and descriptions; tool names in them carry the prefix). */
const FORWARDED: Forwarded[] = [
  t("list_files", "List the project's source files.", {}, "read", READ_TIMEOUT_MS),
  t("read_file", "Read a text file.", { path: path() }, "read", READ_TIMEOUT_MS),
  t("write_file", "Create or replace a file. The open app updates live; the answer says what changed on the screen, or which error the change causes.", { path: path(), text: z.string().describe("Whole new content") }, "destroy", WRITE_TIMEOUT_MS),
  t("edit_file", "Replace one exact piece of text in a file. old_text must occur exactly once. The open app updates live.", { path: path(), old_text: z.string().describe("Exact text now in the file"), new_text: z.string().describe("Replacement") }, "destroy", WRITE_TIMEOUT_MS),
  t("delete_file", "Delete a file.", { path: path() }, "destroy", WRITE_TIMEOUT_MS),
  t("read_screen", "List what is on the phone's screen: role, label, value and centre point of each item. Use this before tapping.", {}, "read"),
  t("tap", "Tap an item by label, or a point x,y. If a label matches several items you get their points back.", { label: str("Text or accessibility label as simulator_read_screen shows it"), x: num("Point x (screen points)"), y: num("Point y") }, "destroy"),
  t("type_text", "Type into the focused text field. Give `into` (its label) to tap it first; clear=true erases its text first.", { text: z.string().describe("Text to type"), into: str("Label of the text field to focus"), clear: bool("Erase existing text first"), submit: bool("Press Enter afterwards") }, "destroy"),
  t("press_key", "Press enter or backspace, or hide the keyboard.", { key: z.enum(["enter", "backspace", "hide_keyboard"]).describe("Key"), times: z.number().int().optional().describe("Repeat, at most 200") }, "destroy"),
  t("scroll", "Scroll content. direction=down shows content further down.", { direction: z.enum(["down", "up", "left", "right"]).describe("Direction"), amount: num("Points, default 400"), x: num("Scroll at this point (default: middle)"), y: num("Point y") }, "change"),
  t("swipe", "Drag a finger from one point to another (swipes, sliders, swipe-to-delete).", { from_x: z.number().describe("Start x"), from_y: z.number().describe("Start y"), to_x: z.number().describe("End x"), to_y: z.number().describe("End y"), duration_ms: z.number().int().optional().describe("Default 250") }, "destroy"),
  t("wait_for", "Wait until some text is on the screen (or gone).", { text: z.string().describe("Text to look for, case ignored"), gone: bool("Wait until it disappears"), timeout_s: num("Default 10, at most 30") }, "read"),
  t("screenshot", "PNG picture of the phone's screen.", { scale: num("Pixels per point, 0.5-3, default 1") }, "read"),
  t("app_errors", "Build errors and recent app logs.", {}, "read"),
  t("reload", "Start the app again from scratch (its state is lost). Edits already show live without this.", {}, "destroy"),
];

/** The service's `set_device`. The service holds the phones, matches names and words every refusal. */
const SET_DEVICE = t(
  "set_device",
  "Change the phone model of the simulator the person is looking at, or switch light/dark. 34 iPhones, including iPhone Duo (a wide 951x669 screen), iPhone Air, iPhone 18 Pro and Pro Max, iPhone SE. Changing the model restarts the app (its state is lost). simulator_status says which phone is showing and lists them all.",
  { device: z.string().max(40).optional().describe("A phone id or name, such as iphone-duo"), appearance: z.enum(["light", "dark"]).optional().describe("light or dark, without restarting the app") },
  "destroy",
);
export const SIMULATOR_PHONE_TOOL_NAME = `simulator_${SET_DEVICE.name}`;

/** write_file and edit_file refuse a picture name with these words; only here is there a tool to point at. */
const PICTURE_GUARD_WORDS = /^write_file saves text only\b/;

export const SIMULATOR_TOOL_NAMES: readonly string[] = [
  "simulator_projects",
  "simulator_start",
  "simulator_status",
  ...FORWARDED.map(f => `simulator_${f.name}`),
];

const annotations = (kind: Kind) => ({
  readOnlyHint: kind === "read",
  destructiveHint: kind === "destroy",
  idempotentHint: kind === "read",
  openWorldHint: false,
});

/** The service's answer as this server's: the link added where a tab is missing, failures under a fixed code. */
function forwardedResult(tool: string, args: Record<string, unknown>, answer: SimulatorAnswer, changes: boolean): ToolResult {
  const text = answer.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
  if (answer.isError) {
    if (changes && isUnclearError(tool, args, answer.code, text)) return errorResult("UNCLEAR", `${text}${UNSURE}`, false);
    return isNoTabError(answer.code, text)
      ? errorResult("NO_TAB", `${text}. ${openLinkHint(answer.url)}`, true, { url: answer.url })
      : errorResult("SIMULATOR_ERROR", text, false);
  }
  const closed = (tool === "status" && isClosedStatus(text)) || (["write_file", "edit_file", "delete_file"].includes(tool) && wasNotDrawn(answer.code, text));
  return closed ? { content: [...answer.content, { type: "text", text: openLinkHint(answer.url) }] } : { content: answer.content };
}

export const SIMULATOR_GITHUB_TOOL_NAMES = ["simulator_github_changes", "simulator_send_to_github"];

const SEND_UNSURE =
  "It may or may not have been sent, and the send may still be running: call simulator_github_changes before sending again.";

/**
 * A GitHub tool's answer. Unlike `forwardedResult`, a refusal keeps the service's code, and the words are never
 * matched: they can hold file paths.
 */
function githubResult(tool: string, args: Record<string, unknown>, answer: SimulatorAnswer): ToolResult {
  if (!answer.isError) return { content: answer.content };
  const text = answer.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
  if (tool === "send_to_github" && isUnclearError(tool, args, answer.code, text)) {
    return errorResult("UNCLEAR", `${text} ${SEND_UNSURE}`, false);
  }
  const code = /^[a-z_]{1,40}$/.test(answer.code ?? "") ? answer.code : undefined;
  return { ...errorResult("SIMULATOR_ERROR", text, false, { code }), ...(code && { _meta: { error: code } }) };
}

/** `simulator_github_changes` and `simulator_send_to_github`. A send's lost answer is UNCLEAR, with its own advice. */
function registerGithubTools(
  server: McpServer,
  client: SimulatorClient,
  run: (tool: string, work: () => Promise<ToolResult>) => Promise<ToolResult>,
): void {
  const [changesName, sendName] = SIMULATOR_GITHUB_TOOL_NAMES;

  server.registerTool(
    changesName,
    {
      description: `List what would be sent to GitHub: the repository, each changed file, what is left out, and the pull request if there is one. The last line is \`rev\`, which ${sendName} needs. ${DATA_NOTE}`,
      inputSchema: { project_id: PROJECT_ID },
      annotations: annotations("read"),
    },
    async ({ project_id }, extra) =>
      run(changesName, async () => {
        const answer = await client.call(project_id, "github_changes", {}, { changes: false, timeoutMs: READ_TIMEOUT_MS, signal: extra.signal });
        return githubResult("github_changes", {}, answer);
      }),
  );

  server.registerTool(
    sendName,
    {
      description: `Send the project's changes to GitHub as a pull request. Only when the person has asked for it. The first send opens a pull request; later ones add a commit to it while it is open. It never merges. Call ${changesName} first and pass its rev. ${DATA_NOTE}`,
      inputSchema: {
        project_id: PROJECT_ID,
        title: z.string().min(1).max(200).regex(/^[^\r\n]*$/, "one line").describe("Title of the pull request, in one line"),
        note: z.string().max(20_000).optional().describe("Text of the pull request"),
        rev: z.number().int().describe(`The rev from ${changesName}`),
      },
      annotations: { ...annotations("change"), openWorldHint: true },
    },
    async ({ project_id, ...args }, extra) =>
      run(sendName, async () => {
        try {
          // All of the call's deadline: a send makes many GitHub requests of up to 30 s each, and clients give up at 60 s.
          const answer = await client.call(project_id, "send_to_github", args, { changes: true, timeoutMs: CALL_DEADLINE_MS, signal: extra.signal });
          return githubResult("send_to_github", args, answer);
        } catch (error) {
          // The client ends a message with UNSURE exactly when the service may have been reached.
          if (error instanceof SimulatorError && error.message.endsWith(UNSURE)) {
            throw new SimulatorError("UNCLEAR", SEND_UNSURE, false, {}, error.status);
          }
          throw error;
        }
      }),
  );
}

export function registerSimulatorTools(server: McpServer, context: SimulatorToolContext): void {
  // One pass cache per MCP session (this Durable Object), shared by all the tools.
  const client = new SimulatorClient(context);

  /** Count, limit, work; every failure becomes a readable result (nothing is thrown to the wrapper or Sentry). */
  async function run(tool: string, work: () => Promise<ToolResult>): Promise<ToolResult> {
    context.log(tool, {});
    if (!context.checkRateLimit()) return errorResult("RATE_LIMITED", "Too many requests. Please wait a moment and try again.", true);
    const startedAt = Date.now();
    try {
      return await work();
    } catch (error) {
      const known = error instanceof SimulatorError;
      context.log(`${tool}:error`, { error: known ? error.code : "unexpected", status: known ? error.status : undefined, latencyMs: Date.now() - startedAt });
      return known
        ? errorResult(error.code, error.message, error.retryable, error.detail)
        : errorResult("INTERNAL_ERROR", "The browser simulator tool failed unexpectedly. Check what happened before trying again.", false);
    }
  }

  async function forward(tool: string, projectId: string, args: Record<string, unknown>, changes: boolean, timeoutMs: number, signal?: AbortSignal): Promise<ToolResult> {
    let answer = await client.call(projectId, tool, args, { changes, timeoutMs, signal });
    const [first] = answer.content;
    if (context.pictures && answer.isError && (tool === "write_file" || tool === "edit_file") && first?.type === "text" && PICTURE_GUARD_WORDS.test(first.text)) {
      answer = { ...answer, content: [{ type: "text", text: `${first.text.trimEnd()} Use ${ADD_PICTURE_TOOL}.` }] };
    }
    return forwardedResult(tool, args, answer, changes);
  }

  server.registerTool(
    "simulator_projects",
    {
      title: "List browser simulator projects",
      description: `List your workspaces and their browser simulator projects (Expo / React Native apps running in an iOS-style simulator in the person's browser), with each project_id and link. ${DATA_NOTE}`,
      inputSchema: {},
      annotations: annotations("read"),
    },
    async () => run("simulator_projects", async () => textResult(formatProjects(await client.projects()))),
  );

  server.registerTool(
    "simulator_start",
    {
      title: "Start a browser simulator",
      description: [
        "Start here when asked to run a simulator or to build a mobile app in it.",
        "Give name to create a new project (template starter, or empty), or project_id to reopen one (see simulator_projects).",
        "You get a link: give it to the person and ask them to open it and keep the tab open, because the app builds and runs in that tab.",
        "Then: simulator_status (wait_s 30), edit with simulator_write_file / simulator_edit_file, simulator_status again, then look with simulator_screenshot or simulator_read_screen.",
        "Files are written one by one; this server cannot read a folder on the person's computer.",
        DATA_NOTE,
      ].join(" "),
      inputSchema: {
        project_id: z.string().optional().describe("Reopen this project. Leave out to create a new one."),
        name: z.string().max(200).optional().describe("Name of a new project."),
        template: z.enum(["starter", "empty"]).optional().describe("What a new project starts with (default starter)."),
        workspace_id: z.string().max(128).optional().describe("Workspace for a new project; only needed when you have several."),
      },
      annotations: annotations("change"),
    },
    async ({ project_id, name, template, workspace_id }) =>
      run("simulator_start", async () => {
        if (!project_id && !name?.trim()) {
          return errorResult("INVALID_ARGUMENTS", "Give a name for a new project, or a project_id to reopen one (simulator_projects lists them).", false);
        }
        if (project_id && name !== undefined) {
          return errorResult("INVALID_ARGUMENTS", "Give either project_id (reopen) or name (create a new project), not both.", false);
        }
        const project = project_id
          ? await client.open(project_id)
          : await client.create({ name: name!.trim(), from: template ?? "starter", ...(workspace_id && { workspaceId: workspace_id }) });
        return textResult(formatStarted(project));
      }),
  );

  server.registerTool(
    "simulator_status",
    {
      title: "Browser simulator status",
      description: [
        "Is the app built and running? The first line of the answer is closed (the person has no tab open: give them the link), building, ready or failed, then details such as the build error.",
        "With wait_s it waits until ready or failed. Call it after opening a project and after edits, before looking at the screen.",
        DATA_NOTE,
      ].join(" "),
      inputSchema: {
        project_id: PROJECT_ID,
        wait_s: z.number().min(0).max(30).optional().describe("Seconds to wait for ready or failed (0 to 30)."),
      },
      annotations: annotations("read"),
    },
    async ({ project_id, wait_s }, extra) =>
      run("simulator_status", () =>
        forward("status", project_id, wait_s === undefined ? {} : { wait_s }, false, (wait_s ?? 0) * 1000 + STATUS_MARGIN_MS, extra.signal),
      ),
  );

  for (const f of context.phone ? [...FORWARDED, SET_DEVICE] : FORWARDED) {
    const name = `simulator_${f.name}`;
    server.registerTool(
      name,
      {
        description: `${f.description} ${DATA_NOTE}`,
        inputSchema: { project_id: PROJECT_ID, ...f.input },
        annotations: annotations(f.kind),
      },
      async (input: Record<string, unknown>, extra: { signal?: AbortSignal }) => {
        const { project_id, ...args } = input;
        // set_device with neither input only reads.
        const changes = f.kind !== "read" && (f !== SET_DEVICE || Object.values(args).some(v => v !== undefined));
        return run(name, () => forward(f.name, String(project_id), args, changes, f.timeoutMs, extra.signal));
      },
    );
  }

  if (context.github) registerGithubTools(server, client, run);
  if (context.pictures) registerPictureTool(server, client, run);
  if (context.chat) registerChatTools(server, client, context, context.chat, run);
}
