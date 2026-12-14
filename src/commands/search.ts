import { usage } from "../args.ts";
import type { InputRecord, ParsedFlags } from "../types.ts";

export const issueSwitches = ["new", "most-users", "unhandled"];
export const issueFilters = {
  release: "release",
  file: "stack.filename",
  function: "stack.function",
};

function fileFilter(path: string, hint: string[]): string {
  const relative = path.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (/^(?:\/|[a-z]:)/i.test(relative) || relative.split("/").includes(".."))
    throw usage("invalid --file, use a repository-relative path", hint);
  return relative;
}

export function applyIssueSearch(input: InputRecord, flags: ParsedFlags, hint: string[]) {
  const filters: string[] = [];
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
  // Supplying a query replaces Sentry's unresolved default.
  if (filters.length) input.query = [input.query || "is:unresolved", ...filters].join(" ");
}
