import { parseFlags, usage } from "../args.ts";
import { CATALOG } from "../catalog.ts";
import { callSentryTool } from "../lib/mcp-tools.ts";
import { formatToolResult } from "../output.ts";
import type { InputRecord, Runtime } from "../types.ts";
import { buildInput, shellCommand } from "./catalog.ts";

export async function investigateCommand(args: string[], runtime: Runtime) {
  if (args.includes("--help") || args.includes("-h"))
    return [
      "Usage: sentry-axi investigate <issue-id> [--event-id <id>] [--organization <slug>] [--region-url <url>] [--full]",
      "Read issue details and issue-wide release counts. Fetch a separate stack only for an identified event.",
      "Use sentry-axi issues events <issue-id> to choose an occurrence.",
      "Organization and region default to the repository scope. --full removes preview limits.",
    ].join("\n");
  const suggestions = ["Run `sentry-axi investigate --help`"];
  const flags = parseFlags(args, { boolean: ["full"], suggestions });
  for (const key of ["output", "select", "issue-url"]) {
    if (flags[key] !== undefined) throw usage(`unsupported flag: --${key}`, suggestions);
  }
  const input = await buildInput(
    { ...CATALOG.issues.view, required: ["issueId", "organizationSlug"] },
    flags,
    runtime,
    suggestions,
  );
  const { eventId, ...issue } = input;
  const command = shellCommand(["investigate", ...args]);
  async function read(action: string, params: InputRecord) {
    const result = await callSentryTool(runtime, CATALOG.issues[action].tool, params);
    return formatToolResult(result, { command, full: Boolean(flags.full) });
  }
  async function optional(action: string, params: InputRecord) {
    try {
      return await read(action, params);
    } catch {
      runtime.signal?.throwIfAborted();
      // Keep the successful evidence without exposing raw transport errors.
      return {
        unavailable: true,
        help: `Run sentry-axi issues ${action} --help to inspect separately`,
      };
    }
  }
  const details = await read("view", input);
  // A second unpinned request could return a newer occurrence with a different stack.
  const selected = eventId ?? (typeof details === "object" ? details.eventId : undefined);
  const stacktrace =
    typeof selected === "string" && selected
      ? await optional("stacktrace", { ...issue, eventId: selected })
      : {
          unavailable: true,
          help: "Choose an occurrence with issues events and rerun with --event-id",
        };
  const issueReleases = await optional("tags", { ...issue, tagKey: "release" });
  return { details, stacktrace, issueReleases };
}
