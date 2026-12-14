import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { CATALOG } from "./catalog.ts";
import { callSentryTool, extractData } from "./lib/mcp-tools.ts";
import type { InputRecord, McpResult, Runtime } from "./types.ts";

interface Stack {
  frames?: InputRecord[];
}

export async function eventStack(
  runtime: Runtime,
  input: InputRecord,
  details?: McpResult,
): Promise<McpResult> {
  const result = await callSentryTool(runtime, CATALOG.issues.stacktrace.tool, input);
  if (result.isError || input.thread !== undefined) return result;
  const stack = extractData(result) as {
    selection?: { status?: string };
    eventId?: string;
    stacktrace?: Stack;
    thread?: unknown;
    frames?: unknown[];
  } | null;
  if (
    stack?.selection?.status !== "no_threads" ||
    stack.thread ||
    stack.stacktrace?.frames?.length ||
    stack.frames?.length
  )
    return result;
  // Never look up "latest" again: another occurrence could have arrived since the stack request.
  const eventId = stack.eventId;
  if (
    typeof eventId !== "string" ||
    !eventId ||
    eventId === "latest" ||
    (input.eventId !== undefined && input.eventId !== eventId)
  )
    return result;
  const source =
    details ?? (await callSentryTool(runtime, CATALOG.issues.view.tool, { ...input, eventId }));
  if (source.isError) return source;
  const event = (
    extractData(source) as { event?: { id?: string; exceptions?: { stacktrace?: Stack }[] } } | null
  )?.event;
  if (event?.id !== eventId || !Array.isArray(event.exceptions)) return result;
  const exceptions = event.exceptions;
  const frames = exceptions.flatMap((exception, index) => {
    const rows = exception?.stacktrace?.frames;
    if (!Array.isArray(rows)) return [];
    return exceptions.length === 1
      ? rows
      : rows.map((frame) => ({ ...frame, exceptionIndex: index }));
  });
  if (!frames.length) return result;
  return {
    ...result,
    structuredContent: { ...stack, stackSource: "event.exceptions", stacktrace: { frames } },
  };
}

const git = promisify(execFile);

export async function markRepositoryFrames(frames: InputRecord[], cwd: string) {
  if (
    !frames.some((frame) => typeof frame.inApp !== "boolean" && typeof frame.filename === "string")
  )
    return frames;
  // Compare locally against the index. Never pass Sentry-supplied paths to Git or open source files.
  let paths: Set<string>;
  try {
    const { stdout } = await git("git", ["ls-files", "--cached", "--full-name", "-z", "--", ":/"], {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
    });
    paths = new Set(stdout.split("\0").filter(Boolean));
  } catch {
    return frames;
  }
  return frames.map((frame) => {
    if (typeof frame.inApp === "boolean" || typeof frame.filename !== "string") return frame;
    const filename = frame.filename.replaceAll("\\", "/").replace(/^\.\//, "");
    return paths.has(filename) ? { ...frame, inApp: true, inAppSource: "git" } : frame;
  });
}
