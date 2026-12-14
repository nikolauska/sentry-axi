import { parseFlags, usage } from "../args.ts";
import { CATALOG } from "../catalog.ts";
import { callSentryTool } from "../lib/mcp-tools.ts";
import { formatToolResult } from "../output.ts";
import type { InputRecord, Runtime } from "../types.ts";
import { buildInput, shellCommand } from "./catalog.ts";
import { applyIssueSearch } from "./search.ts";

const hint = ["Run `sentry-axi releases compare --help`"];
const allowed = new Set([
  "positionals",
  "organization",
  "project",
  "region-url",
  "all-projects",
  "limit",
  "period",
  "preview",
]);

export async function compareReleases(args: string[], runtime: Runtime) {
  if (args.includes("--help") || args.includes("-h"))
    return [
      "Usage: sentry-axi releases compare <baseline-version> <current-version> [flags]",
      "Compare unresolved issues ranked by affected users in the same activity window.",
      "  --period <24h|7d|14d|30d|90d>  default 30d",
      "  --limit <1-100>                 default 10 per release",
      "  --organization <slug>  --region-url <url>  --project <slug> or --all-projects",
      "  --preview                       show both searches locally",
      "An issue missing from a sample may still exist in that release.",
    ].join("\n");
  const flags = parseFlags(args, { boolean: ["all-projects", "preview"], suggestions: hint });
  for (const key of Object.keys(flags))
    if (!allowed.has(key)) throw usage(`unsupported flag: --${key}`, hint);
  const [baseline, current] = flags.positionals;
  if (
    flags.positionals.length !== 2 ||
    baseline === current ||
    flags.positionals.includes("latest")
  )
    throw usage("Provide two distinct explicit release versions", hint);
  const limit = Number(flags.limit ?? 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw usage("--limit must be an integer from 1 to 100", hint);
  const spec = CATALOG.issues.search;
  const common = await buildInput(
    spec,
    {
      ...flags,
      positionals: [],
      sort: "user",
      limit: String(limit),
      period: flags.period ?? "30d",
    },
    runtime,
    hint,
  );
  if (!common.projectSlugOrId && !flags["all-projects"])
    throw usage("Choose --project or explicitly use --all-projects", hint);
  async function search(release: string) {
    const input = { ...common };
    await applyIssueSearch(input, { positionals: [], release }, hint, runtime.cwd);
    return input;
  }
  const before = await search(baseline);
  const after = await search(current);
  if (flags.preview) return { baseline: before, current: after };
  const scope = [
    "--organization",
    String(before.organizationSlug),
    ...(before.regionUrl ? ["--region-url", String(before.regionUrl)] : []),
    ...(before.projectSlugOrId
      ? ["--project", String(before.projectSlugOrId)]
      : ["--all-projects"]),
    "--period",
    String(before.period),
  ];
  const possiblyTruncated: string[] = [];
  async function sample(version: string, input: InputRecord) {
    const result = await callSentryTool(runtime, spec.tool, input);
    const command = shellCommand([
      "search",
      "--release",
      version,
      ...scope,
      "--most-users",
      "--limit",
      String(limit),
    ]);
    const data = await formatToolResult(result, { command, list: true });
    const rows = typeof data === "object" ? (data.issues ?? data.items) : undefined;
    const invalid = () =>
      usage(`Expected structured issue rows with unique IDs for ${version}`, [
        `Inspect the result with ${command}`,
      ]);
    if (!Array.isArray(rows)) throw invalid();
    if (rows.length >= limit || (typeof data === "object" && (data.hasMore || data.nextCursor)))
      possiblyTruncated.push(version);
    const issues = new Map<string, InputRecord>();
    for (const row of rows) {
      const id = row?.shortId ?? row?.issueId ?? row?.id;
      if (typeof id !== "string" || !id.trim() || issues.has(id)) throw invalid();
      issues.set(id, {
        id,
        title: row.title,
        ...(row.substatus ? { substatus: row.substatus } : {}),
      });
    }
    return issues;
  }
  const previous = await sample(baseline, before);
  const recent = await sample(current, after);
  // A capped issue search cannot establish that an absent issue was fixed or introduced.
  const currentOnly: InputRecord[] = [];
  const both: InputRecord[] = [];
  const baselineOnly: InputRecord[] = [];
  const regressedInCurrentSample: string[] = [];
  for (const [id, row] of recent) {
    (previous.has(id) ? both : currentOnly).push(row);
    if (row.substatus === "regressed") regressedInCurrentSample.push(id);
  }
  for (const [id, row] of previous) if (!recent.has(id)) baselineOnly.push(row);
  return {
    baseline,
    current,
    period: before.period,
    limit,
    possiblyTruncated,
    note: "Only unresolved issues in the returned samples are compared. Regression status is current and does not identify the release that caused it.",
    currentOnly,
    both,
    baselineOnly,
    regressedInCurrentSample,
    help: [
      shellCommand(["search", "--first-release", current, ...scope]),
      shellCommand(["search", "--regressions", "--release", current, ...scope]),
    ],
  };
}
