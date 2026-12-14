# How sentry-axi works

sentry-axi is an [Agent eXperience Interface (AXI)](https://github.com/kunchenguid/axi) for Sentry. It gives AI agents a command-line interface for investigating and managing Sentry data through a configured MCP endpoint.

AXI tools are designed for AI agents rather than human-first terminal use. sentry-axi turns Sentry operations into compact, resource-based commands with structured output, predictable errors, and contextual next steps.

## Install sentry-axi

sentry-axi requires Node.js 24 or newer. Install the command globally with npm:

```sh
npm install -g @nikolauska/sentry-axi
```

Confirm that the command is available:

```sh
sentry-axi --help
```

The CLI connects to Sentry's hosted MCP endpoint by default. When the endpoint requires authorization, sign in with:

```sh
sentry-axi auth login
```

Login waits up to five minutes for the browser to return to a local callback. When the shell cannot wait, `sentry-axi auth login --manual` prints the URL and `sentry-axi auth finish --code <code>` completes the sign-in.

`sentry-axi --help` is the usage guide for agents and people alike; the [sentry-axi skill](../../skills/sentry-axi/SKILL.md) only tells agents to read it. Optional session hooks can provide repository context automatically at the start of a supported agent session:

```sh
sentry-axi setup hooks
sentry-axi setup hooks status
sentry-axi setup hooks remove
```

The hook setup is explicit and safe to rerun. It installs or repairs user-level session hooks for Claude Code, Codex, and OpenCode, and reports success only after confirming the hooks are on disk. Codex also needs `[features] hooks = true` in `~/.codex/config.toml`; setup turns it on, and removal leaves it in place because other tools may rely on it.

## Connect to Sentry

The default endpoint is Sentry's hosted MCP service and uses OAuth. A custom endpoint may use either an MCP access token or a Sentry API token, but the two token types cannot be configured together.

After authentication, commands run against the organizations and projects available to those credentials. An MCP endpoint can further constrain the organization or project, and sentry-axi rejects conflicting command flags or repository defaults.

## Choose the working scope

An AI agent can bind a Git repository to a default Sentry organization and project. sentry-axi checks that both slugs exist exactly as written before saving them in `.sentry-project`; a near match is reported as not found together with the similar slugs Sentry returned.

Commands use the repository defaults when organization or project flags are omitted. Commands that support broader searches require the agent to select `--all-projects` explicitly.

This keeps routine investigations focused on the service associated with the current repository without preventing deliberate searches across projects.

## Investigate and manage Sentry data

Commands are grouped by the Sentry resource they affect. AI agents can:

- investigate issues, events, stack traces, traces, replays, profiles, and conversations;
- inspect releases, dashboards, monitors, alerts, snapshots, attachments, and project DSNs;
- list and manage organizations, projects, and teams;
- search Sentry documentation and inspect server resources;
- discover and run MCP tools that the server exposes before sentry-axi adds a direct command.

Binary attachments and snapshot images are written only to an explicit output path. They are never emitted as terminal output.

## Read results and recover safely

sentry-axi returns compact output designed to reduce the tokens an AI agent needs to understand and act on Sentry data. Structured results are printed as TOON. Many Sentry answers, such as issue details and searches, are markdown; those are printed as markdown, with mentions of Sentry MCP tools rewritten to the matching `sentry-axi` command. List commands show each row's simple fields and name the nested fields they hide. When Sentry reports more rows or a next-page cursor, or a page fills the limit, the output says how to get the rest. Long text is previewed up to 6000 characters, selected fields can be requested with `--select`, and complete content can be requested with `--full`. A `--select` that would match nothing fails with the available fields instead of printing an empty result.

Every action documents its flags with `sentry-axi <group> <action> --help`.

Errors include practical recovery suggestions, such as authenticating, selecting a valid repository scope, correcting a command, or inspecting a resource. Connection and server failures are summarized rather than echoing the raw response.

Creating and updating Sentry data requires explicit user intent. If a mutation fails after it may have reached Sentry, the agent inspects the target before retrying rather than assuming the first attempt was rolled back.

## Investigate an error

Start with `sentry-axi search "login failure" --sort user --period 24h`. This is shorthand for `sentry-axi issues search` and uses the same repository defaults and flags.

Run `sentry-axi investigate APP-123` with an issue ID to read the issue details and the distribution of releases across the issue. The command makes at most three Sentry tool calls. It requests a separate stack trace only when you pass `--event-id` or the details include an unambiguous event ID. This keeps the stack tied to one occurrence. To choose another occurrence, run `sentry-axi issues events APP-123` and then `sentry-axi investigate APP-123 --event-id <event-id>`.

If the issue lookup fails, the command stops. If an optional lookup fails, its section reports that it was unavailable and the other evidence stays visible.

Issue searches suggest up to three `investigate` commands when the returned rows or markdown headings identify issues. An empty result can suggest a longer period or an explicit `--all-projects` search. The CLI never runs these suggestions automatically and omits the cross-project suggestion when the endpoint restricts access to one project.

Use `sentry-axi issues view APP-123 --select title,eventId,traceId,release` to read specific fields. The CLI recognizes nested issue and event data and explicitly labeled markdown lines. It ignores fenced code and conflicting markdown values. Missing selections report the available fields when recognized. Omit `--select` to read the original response. When an investigation identifies a trace, it suggests a scoped `traces view` command.

Use `sentry-axi issues stacktrace APP-123 --app-only --frames 5 --select filename,function,lineNo` to inspect up to five application frames in server order. If Sentry reports no threads and no event stack, the CLI looks for exception frames on that exact event. It labels these with `stackSource: event.exceptions`. This costs one additional issue lookup for `issues stacktrace`. The `investigate` command reuses its issue details. An explicit `--thread` disables the fallback.

Run `--app-only` in the matching repository. Sentry’s explicit `inApp` markers take priority. For unmarked frames, the CLI checks for an exact match between the repository-relative filename and a Git-tracked path. Matches carry `inAppSource: git`. No source contents are read or sent. The output counts matching frames before the limit and reports how many frames remain unclassified. Omit both filters to read an unstructured stack.

## Narrow issue searches

Run `sentry-axi search --new --most-users` to find unresolved issues first seen in the last 24 hours ranked by affected users. Change the window with `--period 7d`. Without an explicit sort, `--new` sorts by first seen. Use `--unhandled` for unhandled errors and `--release app@1.2.3` for a specific version.

Use `sentry-axi search --file src/auth/session.ts --function refreshSession` to match a stack filename and function. These are literal Sentry filters. They depend on the names recorded by the SDK and can miss renamed or bundled code. No source file is read. An explicit query such as `is:resolved` replaces the default `is:unresolved` when combined with filters.

Run `sentry-axi search --changed --preview` to see the query for tracked changes since HEAD without contacting Sentry. This includes staged and unstaged changes and skips untracked files and submodules. Use `--commit HEAD` instead of `--changed` to inspect paths changed by the latest commit relative to its first parent.

Remove `--preview` to search Sentry once for any of the listed stack filenames. Only repository-relative paths from Git go into the query. Source contents and commit messages stay local. The command stops if the list is empty, contains unsupported characters, or exceeds 20 files. Use `--file` for one path in a larger change. A filename match alone does not establish that the change caused the issue.

Use `sentry-axi search --regressions --release app@2` to find issues currently marked as regressed that also occurred in `app@2`. This does not establish which release caused the regression. Use `sentry-axi search --first-release app@2` for unresolved issues first seen in that version.

## Compare two releases

Run `sentry-axi releases compare app@1 app@2 --period 7d --limit 20` to compare two samples of unresolved issues ranked by affected users. The first version is the baseline. Both searches use the same project and activity window. The defaults are 30 days and 10 issues per version. Add `--preview` to inspect both requests locally.

The comparison groups issue IDs by which samples returned them and lists issues currently marked as regressed in the second sample. `possiblyTruncated` flags versions whose results may have more rows. An issue missing from a sample may have fallen below the limit, had no activity in the window, or changed status. Use the suggested searches to check first-release matches and current regressions. The comparison needs structured issue results.

For one project, `sentry-axi releases compare --latest` uses the two most recent `dateReleased` timestamps in the release page returned by Sentry. If fewer than two versions have release dates, it ranks the page by `firstEvent`, then by `dateCreated` if needed. The output names the timestamp used. First events can lag deployment and creation dates can include drafts. Missing or tied dates at the selection boundary require explicit versions. `releaseListTruncated` indicates that Sentry reported more releases. Choosing versions requires one additional lookup, so `--preview` only works with explicit versions.
