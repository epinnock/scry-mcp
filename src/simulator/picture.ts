/**
 * `simulator_add_picture` (feature simulator-pictures-phone, contract sections 2 and 4): the dashboard copies a
 * picture Scry already has into a project. Nothing but names goes through here; the picture never does.
 * The sentences are the design's (simulator-agent-gaps/deck/pictures.html).
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ApiResult } from "../issues/client";
import { SimulatorError, type SimulatorClient } from "./client";
import { cleanName, DATA_NOTE } from "./format";
import type { ToolResult } from "./tools";

export const ADD_PICTURE_TOOL = "simulator_add_picture";

/** The dashboard reads, rewrites and hands the picture on before it answers. */
const PICTURE_TIMEOUT_MS = 55_000;
const UNSURE_SAVE = " It may or may not have been saved: check with simulator_list_files before doing it again.";

interface Args {
  path: string;
  picture?: string;
  capture_id?: string;
  link?: string;
  replace?: boolean;
  max_side?: number;
}

/** The dashboard's codes: the sentence for the agent, and whether the same call may be tried again. */
const REFUSALS: Record<string, [string | ((path: string, existing: string) => string), boolean?]> = {
  bad_request: ["The request was not accepted. Give path and exactly one of picture, capture_id or link. Nothing was saved."],
  bad_path: ["The path must end in .png, .jpg or .webp and stay inside the project."],
  not_scry_link: ["That is not a link to a picture Scry made. This tool does not fetch from other addresses."],
  not_found: ["That project does not exist or you cannot see it."],
  no_picture: ["No picture with that name among the ones you made."],
  no_capture: ["No snip with that id that you can see."],
  read_only: ["You can read this project but not change it."],
  pictures_off: ["Adding pictures is not available for your account yet."],
  name_taken: [path => `${path} is already there. Choose another name, or pass replace: true.`],
  name_case: [(_, existing) => `${existing || "A file"} is already there, and the name differs only in capital letters. Use that exact name with replace: true, or choose another name.`],
  not_a_picture: ["That file is not a PNG, JPEG or WebP picture."],
  source_too_large: ["That picture is too large (the most is 20 MB)."],
  png_too_large: ["As PNG this is over 1.5 MB. Use a .jpg or .webp path, or a smaller max_side."],
  project_full: ["this project is too big"],
  rate_limited: ["Too many pictures at once. Wait a minute.", true],
  updating: ["The simulator was just updated and this project is still on the old version. Try again in a few minutes.", true],
  not_configured: ["The browser simulator is not set up on this Scry server. Nothing was saved; ask the operator."],
};

/** The answer is never quoted: only its code picks a fixed sentence. */
function refusal(answer: Extract<ApiResult, { ok: false }>, path: string): SimulatorError {
  const { status, body } = answer;
  const error = typeof body.error === "string" ? body.error : "";
  const make = (code: string, message: string, retryable = false) => new SimulatorError(code, message, retryable, {}, status);
  if (Object.hasOwn(REFUSALS, error)) {
    const [words, retryable] = REFUSALS[error];
    const existing = typeof body.existing === "string" ? cleanName(body.existing) : "";
    return make(error.toUpperCase(), typeof words === "string" ? words : words(cleanName(path), existing), retryable);
  }
  if (status === 401) return make("SERVER_MISCONFIGURED", "The Scry dashboard did not accept this server's sign-in check. Ask the operator.");
  if (status === 429) return make("RATE_LIMITED", REFUSALS.rate_limited[0] as string, true);
  if (status === 404) return make("NOT_AVAILABLE", "Adding pictures is not available on this Scry server yet. Nothing was saved.");
  if (status >= 500) return make(`DASHBOARD_${status}`, `Something went wrong while adding the picture.${UNSURE_SAVE}`);
  return make("REFUSED", `The Scry dashboard refused this (${status}). Nothing was saved.`);
}

/** The parts of a path inside the project, or null when it leaves the project or names nothing. */
function parts(path: string): string[] | null {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") {
      if (!out.pop()) return null;
    } else if (part && part !== ".") out.push(part);
  }
  return out.length ? out : null;
}

/** What the code file `from` writes to load `path`: relative, always starting "./" or "../". */
export function requireLine(path: string, from: string): string | null {
  const target = parts(path);
  const source = from.endsWith("/") ? null : parts(from);
  if (!target || !source) return null;
  const folder = source.slice(0, -1);
  let same = 0;
  while (same < folder.length && same < target.length - 1 && folder[same] === target[same]) same++;
  const up = folder.length - same;
  const relative = `${up ? "../".repeat(up) : "./"}${target.slice(same).join("/")}`;
  return `require('${relative.replace(/[\\']/g, "\\$&")}')`;
}

function useLine(path: string, from: string | undefined): string {
  const line = from === undefined ? null : requireLine(path, from);
  if (line) return `From ${cleanName(from)} use: ${line}`;
  const top = requireLine(path, "index.js");
  return `In a code file use require() with the path relative to that file's folder. From a file in the project's top folder: ${top}. Pass from to get the exact line.`;
}

function saved(data: Record<string, unknown>, from: string | undefined): string {
  const { path, width, height, bytes, replaced, open } = data;
  if (typeof path !== "string" || !parts(path) || ![width, height, bytes].every(n => Number.isInteger(n) && (n as number) > 0)) {
    throw new SimulatorError("BAD_ANSWER", `Scry sent an answer this connector doesn't understand.${UNSURE_SAVE}`);
  }
  const shown = cleanName(path);
  return [
    `Saved ${shown} (${width} x ${height}, ${Math.max(1, Math.round((bytes as number) / 1024))} KB).`,
    useLine(cleanName(path, 500), from),
    open === true ? "The open app has it." : "No Studio tab is open, so nothing shows yet.",
    replaced === true
      ? "Replaced the old file. Code that already uses this name now shows the new picture."
      : "The tool does not change your code. Add that line yourself.",
  ].join("\n");
}

export function registerPictureTool(
  server: McpServer,
  client: SimulatorClient,
  run: (tool: string, work: () => Promise<ToolResult>) => Promise<ToolResult>,
): void {
  server.registerTool(
    ADD_PICTURE_TOOL,
    {
      description: [
        "Copy a picture Scry already has into a browser simulator project as a file the app can require(): one you made with generate_image, a Scry snip, or an old Scry picture link (also one that has stopped).",
        "Give exactly one of picture, capture_id or link. It does not fetch other web addresses.",
        "A copied private snip can then be seen by everyone who can open the project, and by anyone given its phone code, download or pull request.",
        "It does not change your code. " + DATA_NOTE,
      ].join(" "),
      inputSchema: {
        project_id: z.string().describe("The simulator project, from simulator_start or simulator_projects."),
        path: z.string().min(1).max(500).describe("Where to save, inside the project, ending .png, .jpg or .webp. The ending decides the format."),
        picture: z.string().min(1).max(200).optional().describe("Name of a picture you generated (from generate_image)."),
        capture_id: z.string().min(1).max(200).optional().describe("A Scry snip you can see."),
        link: z.string().min(1).max(4000).optional().describe("An old Scry picture link."),
        from: z.string().max(500).optional().describe("The code file that will use it, so the answer can give the exact require() line."),
        replace: z.boolean().optional().describe("Needed to overwrite a file."),
        max_side: z.number().int().min(64).max(2048).optional().describe("Longest side in pixels. Default 1200."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ project_id, from, ...args }) =>
      run(ADD_PICTURE_TOOL, async () => {
        const body: Args = args;
        if ([body.picture, body.capture_id, body.link].filter(v => v !== undefined).length !== 1) {
          throw new SimulatorError("INVALID_ARGUMENTS", "Give exactly one of picture, capture_id or link. Nothing was saved.");
        }
        const answer = await client.picture(project_id, { ...body }, PICTURE_TIMEOUT_MS, UNSURE_SAVE);
        if (!answer.ok) throw refusal(answer, body.path);
        return { content: [{ type: "text", text: saved(answer.data, from) }] };
      }),
  );
}
