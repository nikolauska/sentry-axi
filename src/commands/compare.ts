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
  "latest",
]);

export async function compareReleases(args: string[], runtime: Runtime) {
  if (args.includes("--help") || args.includes("-h"))
    return [
      "Usage: sentry-axi releases compare <baseline-version> <current-version> [flags]",
      "       sentry-axi releases compare --latest [flags]",
      "  --latest                        rank one project page by dateReleased, then firstEvent or dateCreated if needed",
      "Compare unresolved issues ranked by affected users in the same activity window.",
      "  --period <24h|7d|14d|30d|90d>  default 30d",
      "  --limit <1-100>                 default 10 per release",
      "  --organization <slug>  --region-url <url>  --project <slug> or --all-projects",
      "  --preview                       show both searches locally with explicit versions",
      "An issue missing from a sample may still exist in that release.",
    ].join("\n");
  const flags = parseFlags(args, {
    boolean: ["all-projects", "preview", "latest"],
    suggestions: hint,
  });
  for (const key of Object.keys(flags))
    if (!allowed.has(key)) throw usage(`unsupported flag: --${key}`, hint);
  const { latest, ...options } = flags;
  if (latest && (flags.preview || flags.positionals.length))
    throw usage(
      "--latest cannot take explicit versions or preview locally. Use two explicit versions with --preview.",
      hint,
    );
  if (latest && flags["all-projects"]) throw usage("--latest requires one project", hint);
  const limit = Number(flags.limit ?? 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw usage("--limit must be an integer from 1 to 100", hint);
  const spec = CATALOG.issues.search;
  const common = await buildInput(
    spec,
    {
      ...options,
      positionals: [],
      sort: "user",
      limit: String(limit),
      period: flags.period ?? "30d",
    },
    runtime,
    hint,
  );
  if (!common.projectSlugOrId && !flags["all-projects"])
    throw usage(
      latest
        ? "--latest requires one --project"
        : "Choose --project or explicitly use --all-projects",
      hint,
    );
  const selection = latest ? await latestReleases(common, runtime) : undefined;
  const versions = selection?.versions ?? flags.positionals;
  const [baseline, current] = versions;
  if (versions.length !== 2 || baseline === current || versions.includes("latest"))
    throw usage("Provide two distinct explicit release versions", hint);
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
    ...(selection
      ? {
          releaseListTruncated: selection.truncated,
          selectedBy: `${selection.field} on the returned project page`,
        }
      : {}),
    organization: common.organizationSlug,
    project: common.projectSlugOrId ?? "all projects",
    period: before.period,
    limit,
    possiblyTruncated,
    note:
      "Only unresolved issues in the returned samples are compared. Regression status is current and does not identify the release that caused it." +
      (selection && selection.field !== "dateReleased"
        ? ` Fallback order uses ${selection.field}, which does not establish deployment time.`
        : ""),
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

async function latestReleases(scope: InputRecord, runtime: Runtime) {
  const result = await callSentryTool(runtime, CATALOG.releases.list.tool, {
    organizationSlug: scope.organizationSlug,
    regionUrl: scope.regionUrl,
    projectSlug: scope.projectSlugOrId,
  });
  const data = await formatToolResult(result, { command: "sentry-axi releases list", full: true });
  if (typeof data === "string" || !Array.isArray(data.releases))
    throw usage(
      "--latest needs a structured release list. Provide explicit versions instead.",
      hint,
    );
  // Rank the whole page on one clock. Mixing first events and release dates can reverse a pair.
  for (const field of ["dateReleased", "firstEvent", "dateCreated"]) {
    const dated = data.releases
      .flatMap((row) => {
        if (typeof row?.version !== "string" || typeof row[field] !== "string") return [];
        const time = Date.parse(row[field]);
        return Number.isFinite(time) ? [{ version: row.version as string, time }] : [];
      })
      .sort((a, b) => b.time - a.time);
    if (dated.length < 2) continue;
    if (dated[0].time === dated[1].time || dated[1].time === dated[2]?.time) break;
    return {
      field,
      versions: [dated[1].version, dated[0].version],
      truncated: Boolean(data.hasMore || data.nextCursor),
    };
  }
  throw usage(
    "Cannot choose two unambiguous release dates. Provide explicit versions instead.",
    hint,
  );
}
