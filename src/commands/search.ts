import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { usage } from "../args.ts";
import type { InputRecord, ParsedFlags } from "../types.ts";

export const issueSwitches = [
  "new",
  "regressions",
  "most-users",
  "unhandled",
  "changed",
  "preview",
];
export const issueFilters = {
  release: "release",
  "first-release": "firstRelease",
  file: "stack.filename",
  function: "stack.function",
};

function fileFilter(path: string, hint: string[]): string {
  const relative = path.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (/^(?:\/|[a-z]:)/i.test(relative) || relative.split("/").includes(".."))
    throw usage("invalid --file, use a repository-relative path", hint);
  return relative;
}

export async function applyIssueSearch(
  input: InputRecord,
  flags: ParsedFlags,
  hint: string[],
  cwd: string,
) {
  const filters: string[] = [];
  if (flags.regressions) filters.push("is:regressed");
  if (flags.new) {
    input.period ??= "24h";
    filters.push(`age:-${input.period}`);
    input.sort ??= "new";
  }
  if (flags["most-users"]) {
    if (flags.sort && flags.sort !== "user")
      throw usage("--most-users conflicts with --sort", hint);
    input.sort = "user";
  }
  if (flags.unhandled) filters.push("error.unhandled:true");
  for (const [name, field] of Object.entries(issueFilters)) {
    const raw = flags[name];
    if (typeof raw !== "string") continue;
    const value = name === "file" ? fileFilter(raw, hint) : raw;
    // Search values must stay literal even when supplied by a repository filename.
    if (!value.trim() || /["\\*\p{Cc}]/u.test(value))
      throw usage(
        `invalid --${name}, use a literal value without quotes, wildcards or control characters`,
        hint,
      );
    filters.push(`${field}:"${value}"`);
  }
  if (flags.changed || flags.commit !== undefined) {
    if (flags.file !== undefined || (flags.changed && flags.commit !== undefined))
      throw usage("--changed, --commit or --file conflicts with another file filter", hint);
    const files = await gitPaths(
      cwd,
      typeof flags.commit === "string" ? flags.commit : undefined,
      hint,
    );
    const paths = files.map((file) => `"${file}"`);
    filters.push(`stack.filename:${paths.length === 1 ? paths[0] : "[" + paths.join(",") + "]"}`);
  }
  // Supplying a query replaces Sentry's unresolved default.
  if (filters.length)
    input.query = input.query
      ? [...filters, input.query].join(" ")
      : flags.regressions
        ? filters.join(" ")
        : ["is:unresolved", ...filters].join(" ");
}

const git = promisify(execFile);

async function gitPaths(cwd: string, commit: string | undefined, hint: string[]) {
  const options = { cwd, encoding: "utf8" as const };
  const names = ["--name-only", "-z", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"];
  let stdout: string;
  try {
    if (commit !== undefined) {
      // Resolve revisions separately so Git never treats a revision as a diff option or path.
      const revision = await git(
        "git",
        ["rev-parse", "--verify", "--end-of-options", commit + "^{commit}"],
        options,
      );
      stdout = (
        await git(
          "git",
          [
            "diff-tree",
            "--root",
            "--diff-merges=first-parent",
            "--no-commit-id",
            "-r",
            ...names,
            revision.stdout.trim(),
            "--",
          ],
          options,
        )
      ).stdout;
    } else {
      stdout = (await git("git", ["diff", ...names, "HEAD", "--"], options)).stdout;
    }
  } catch {
    throw usage("Could not read Git paths. Check the repository and commit reference.", hint);
  }
  const paths = stdout.split("\0").filter(Boolean);
  if (!paths.length) throw usage("No tracked changes to search", hint);
  if (paths.length > 20)
    throw usage("More than 20 files changed. Narrow the search with --file instead.", hint);
  if (paths.some((path) => /["\\*\p{Cc}\uFFFD]/u.test(path)))
    throw usage(
      "Changed paths include unsupported characters. Search a single --file instead.",
      hint,
    );
  return paths;
}
