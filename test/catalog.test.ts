import { execFileSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CATALOG, MAPPED_TOOL_NAMES } from "../src/catalog.ts";
import { main, run } from "../src/cli.ts";
import { catalogCommand } from "../src/commands/catalog.ts";
import type { InputRecord, McpResult, Runtime } from "../src/types.ts";

type Call = [string, InputRecord];

const EXPECTED = [
  "add_issue_note",
  "add_team_to_project",
  "analyze_issue_with_seer",
  "create_dsn",
  "create_project",
  "create_team",
  "execute_sentry_tool",
  "find_alert_rules",
  "find_dashboards",
  "find_dsns",
  "find_monitors",
  "find_organizations",
  "find_projects",
  "find_releases",
  "find_teams",
  "get_ai_conversation_details",
  "get_alert_rule",
  "get_dashboard_details",
  "get_doc",
  "get_event_attachment",
  "get_event_stacktrace",
  "get_issue_activity",
  "get_issue_details",
  "get_issue_tag_values",
  "get_issue_user_reports",
  "get_latest_base_snapshot",
  "get_monitor_details",
  "get_profile",
  "get_profile_details",
  "get_release_details",
  "get_replay_details",
  "get_sentry_resource",
  "get_snapshot",
  "get_snapshot_image",
  "get_trace_details",
  "remove_team_from_project",
  "search_ai_conversations",
  "search_docs",
  "search_events",
  "search_issue_events",
  "search_issues",
  "search_sentry_tools",
  "update_dsn",
  "update_issue",
  "update_project",
  "whoami",
].sort();

test("maps every Sentry tool in the v1 baseline exactly once", () => {
  assert.deepEqual([...MAPPED_TOOL_NAMES].sort(), EXPECTED);
  assert.equal(new Set(MAPPED_TOOL_NAMES).size, EXPECTED.length);
});

test("routes catalog-only tools through execute_sentry_tool", async () => {
  const cwd = await repository();
  const calls: Call[] = [];
  const runtime = fakeRuntime(cwd, calls, ["execute_sentry_tool"]);
  const output = await catalogCommand("releases")(
    ["view", "1.2.3", "--include-commits=false", "--limit", "5"],
    runtime,
  );
  assert.equal(output, "ok");
  assert.deepEqual(calls[0], [
    "execute_sentry_tool",
    {
      name: "get_release_details",
      arguments: {
        organizationSlug: "acme",
        regionUrl: "https://us.sentry.io",
        releaseVersion: "1.2.3",
        projectSlugOrId: "web",
        includeCommits: false,
        limit: 5,
      },
    },
  ]);
});

test("calls direct tools directly and parses repeated fields", async () => {
  const cwd = await repository();
  const calls: Call[] = [];
  const runtime = fakeRuntime(cwd, calls, ["search_events"]);
  await catalogCommand("events")(
    [
      "search",
      "errors today",
      "--dataset",
      "errors",
      "--fields",
      "count()",
      "--fields",
      "title",
      "--limit",
      "10",
    ],
    runtime,
  );
  assert.deepEqual(calls[0][1], {
    organizationSlug: "acme",
    regionUrl: "https://us.sentry.io",
    projectSlug: "web",
    query: "errors today",
    dataset: "errors",
    fields: ["count()", "title"],
    limit: 10,
  });
});

test("rejects invalid enums and missing required arguments before MCP calls", async () => {
  const cwd = await repository();
  const runtime = fakeRuntime(cwd, [], ["search_events"]);
  await assert.rejects(
    () => catalogCommand("events")(["search", "--dataset", "wrong"], runtime),
    /must be one of/,
  );
  await assert.rejects(() => catalogCommand("docs")(["view"], runtime), /--path is required/);
});

test("action help lists the action's flags through the CLI entry point", async () => {
  const cwd = await repository();
  let stdout = "";
  try {
    await main(["issues", "search", "--help"], {
      cwd,
      env: {},
      stdout: { write: (chunk: string) => (stdout += chunk) },
      client: fakeRuntime(cwd, [], []).client,
    });
  } finally {
    await rm(cwd, { recursive: true });
  }
  assert.match(stdout, /sentry-axi issues search \[<query>\] \[flags\]/);
  assert.match(stdout, /--organization <value> +required; defaults to \.sentry-project/);
  assert.match(stdout, /--sort <date\|freq\|new\|user>/);
  assert.match(stdout, /--all-projects/);
});

test("missing scope points at repository binding instead of generic help", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "sentry-axi-catalog-"));
  try {
    await assert.rejects(
      () => catalogCommand("issues")(["search"], fakeRuntime(cwd, [], ["search_issues"])),
      (error: Error & { suggestions: string[] }) => {
        assert.match(error.message, /--organization is required/);
        assert.deepEqual(error.suggestions, [
          "Run `sentry-axi init --organization <slug> --project <slug>` to save defaults",
          "Run `sentry-axi organizations list`",
        ]);
        return true;
      },
    );
  } finally {
    await rm(cwd, { recursive: true });
  }
});

test("suggests a copy-pasteable command for the next page", async () => {
  const cwd = await repository();
  const runtime = fakeRuntime(cwd, [], ["find_dashboards"], {
    structuredContent: { dashboards: [{ id: "1", title: "Ops" }], nextCursor: "0:25:0" },
  });
  try {
    const output = (await catalogCommand("dashboards")(
      ["list", "--title-query", "on call", "--cursor", "old"],
      runtime,
    )) as Record<string, unknown>;
    assert.deepEqual(output.help, [
      "Run `sentry-axi dashboards list --title-query 'on call' --cursor 0:25:0` for the next page",
    ]);
  } finally {
    await rm(cwd, { recursive: true });
  }
});

test("resolves binary output paths against the runtime directory", async () => {
  const cwd = await repository();
  const runtime = fakeRuntime(cwd, [], ["get_event_attachment"], {
    content: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
  });
  try {
    const output = await catalogCommand("attachments")(
      ["download", "event-1", "--attachment-id", "attachment-1", "--output", "artifact.bin"],
      runtime,
    );
    const path = join(cwd, "artifact.bin");
    assert.equal(await readFile(path, "utf8"), "hi");
    assert.equal((output as Record<string, unknown>).output, path);
  } finally {
    await rm(cwd, { recursive: true });
  }
});

test("the registry exposes every planned command group", () => {
  assert.deepEqual(Object.keys(CATALOG), [
    "organizations",
    "projects",
    "teams",
    "dsns",
    "issues",
    "events",
    "attachments",
    "traces",
    "replays",
    "releases",
    "dashboards",
    "monitors",
    "alerts",
    "docs",
    "profiles",
    "resources",
    "snapshots",
    "conversations",
    "tools",
  ]);
});

async function repository(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "sentry-axi-catalog-"));
  await mkdir(join(cwd, ".git"));
  await writeFile(
    join(cwd, ".sentry-project"),
    JSON.stringify({ organization: "acme", project: "web", regionUrl: "https://us.sentry.io" }),
  );
  return cwd;
}

function fakeRuntime(
  cwd: string,
  calls: Call[],
  tools: string[],
  result: McpResult = { content: [{ type: "text", text: "ok" }] },
): Runtime {
  return {
    cwd,
    env: process.env,
    stdout: { write: () => true },
    mcpUrl: "https://mcp.sentry.dev/mcp",
    client: {
      listTools: async () => tools.map((name) => ({ name })),
      callTool: async (name: string, args: InputRecord) => {
        calls.push([name, args]);
        return result;
      },
    },
  };
}

test("search uses issue defaults and links to occurrence and log searches", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const calls: Call[] = [];
  const runtime = fakeRuntime(cwd, calls, ["search_issues"]);
  for (const command of [["search"], ["issues", "search"]]) {
    const help = String(await run([...command, "--help"], runtime));
    assert.match(help, /--sort user --period 24h/);
    assert.match(help, /issues events/);
    assert.match(help, /events search .*--dataset logs/);
    await run([...command, "login failure", "--sort", "user", "--period", "24h"], runtime);
  }
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[0][1].projectSlugOrId, "web");
});

test("investigate pins the stack to the detail event and keeps release counts issue-wide", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const calls: Call[] = [];
  const runtime = fakeRuntime(cwd, calls, [
    "get_issue_details",
    "get_event_stacktrace",
    "get_issue_tag_values",
  ]);
  runtime.client.callTool = async (name, args) => {
    calls.push([name, args]);
    if (name === "get_issue_details")
      return { structuredContent: { eventId: "abc123", title: "Login" } };
    if (name === "get_event_stacktrace")
      return { content: [{ type: "text", text: "session.ts:42" }] };
    return { isError: true, content: [{ type: "text", text: "unavailable" }] };
  };
  const output = (await run(
    ["investigate", "APP-123", "--organization", "other"],
    runtime,
  )) as InputRecord;
  const scope = {
    organizationSlug: "other",
    regionUrl: "https://us.sentry.io",
    issueId: "APP-123",
  };
  assert.deepEqual(calls, [
    ["get_issue_details", scope],
    ["get_event_stacktrace", { ...scope, eventId: "abc123" }],
    ["get_issue_tag_values", { ...scope, tagKey: "release" }],
  ]);
  assert.deepEqual(output.details, { eventId: "abc123", title: "Login" });
  assert.equal(output.stacktrace, "session.ts:42");
  assert.match(JSON.stringify(output.issueReleases), /unavailable/);
});

test("investigate respects explicit event IDs, fails fast and never guesses a markdown event", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const calls: Call[] = [];
  const runtime = fakeRuntime(cwd, calls, []);
  await assert.rejects(run(["investigate"], runtime), /issue-id/);
  await assert.rejects(run(["investigate", "APP-123", "--output", "file"], runtime), /--output/);
  assert.equal(calls.length, 0);
  const output = (await run(["investigate", "APP-123"], runtime)) as InputRecord;
  assert.equal(output.details, "ok");
  assert.match(JSON.stringify(output.stacktrace), /--event-id/);
  assert.equal(calls.length, 2);
  await run(["investigate", "APP-123", "--event-id", "abc"], runtime);
  assert.deepEqual(
    calls.slice(2).map(([, input]) => input.eventId),
    ["abc", "abc", undefined],
  );
  const failure = fakeRuntime(cwd, calls, [], {
    isError: true,
    content: [{ type: "text", text: "missing issue" }],
  });
  await assert.rejects(run(["investigate", "APP-123"], failure), /missing issue/);
  assert.equal(calls.length, 6);
});

test("search suggests up to three distinct safe investigation targets in the selected organization", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const issues = ["APP-1", "APP-1", "APP-2;exit", "APP-3", "APP-4", "APP-5"].map((shortId) => ({
    shortId,
  }));
  const runtime = fakeRuntime(cwd, [], [], { structuredContent: { issues, help: ["server"] } });
  const output = (await run(["search", "--organization", "other"], runtime)) as InputRecord;
  assert.deepEqual(output.help, [
    "server",
    ...["APP-1", "APP-3", "APP-4"].map(
      (id) => `sentry-axi investigate ${id} --organization other --region-url https://us.sentry.io`,
    ),
  ]);
});

test("markdown issue headings get commands without treating arbitrary prose as an issue", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const body = "## [WEB-1](https://acme.sentry.io/issues/123/)\nSee also AAA-3\n## WEB-2: Login";
  const runtime = fakeRuntime(cwd, [], [], { content: [{ type: "text", text: body }] });
  const result = String(await run(["search"], runtime));
  assert.ok(result.startsWith(body));
  assert.match(result, /investigate WEB-1 /);
  assert.match(result, /investigate WEB-2 /);
  assert.doesNotMatch(result, /investigate AAA-3/);
});

test("empty searches offer a wider period without changing projects or repeating the request", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  for (const result of [
    { structuredContent: { issues: [] } },
    { content: [{ type: "text", text: "No issues found." }] },
  ]) {
    const calls: Call[] = [];
    const runtime = fakeRuntime(cwd, calls, [], result);
    runtime.mcpUrl += "/acme/mobile";
    const output = JSON.stringify(await run(["search", "login failed", "--period=24h"], runtime));
    assert.match(output, /acme\/mobile/);
    assert.match(output, /issues search 'login failed' --period 7d/);
    assert.doesNotMatch(output, /--all-projects/);
    assert.equal(calls.length, 1);
  }
});

test("broadening scope is explicit and removes a conflicting project flag", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const runtime = fakeRuntime(cwd, [], [], { structuredContent: [] });
  const result = (await run(
    ["search", "login", "--project", "mobile", "--period", "90d"],
    runtime,
  )) as InputRecord;
  assert.deepEqual(result.help, [
    "No issues found in acme/mobile (90d). Try fewer search terms.",
    "sentry-axi issues search login --period 90d --all-projects",
  ]);
});

test("issue selection and investigation read nested event evidence even with unrelated lists", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const calls: Call[] = [];
  const traceId = "a".repeat(32);
  const runtime = fakeRuntime(cwd, calls, [], {
    structuredContent: {
      issue: { title: "Crash", status: "unresolved" },
      externalIssues: [],
      event: {
        id: "event-1",
        contexts: { trace: { trace_id: traceId } },
        tags: [{ key: "release", value: "1.0" }],
      },
    },
  });
  assert.deepEqual(
    await run(["issues", "view", "APP-1", "--select", "title,eventId,traceId,release"], runtime),
    { title: "Crash", eventId: "event-1", traceId, release: "1.0" },
  );
  const result = (await run(["investigate", "APP-1"], runtime)) as InputRecord;
  assert.equal(calls[2][1].eventId, "event-1");
  assert.deepEqual(result.help, [
    `sentry-axi traces view ${traceId} --organization acme --region-url https://us.sentry.io`,
  ]);
});

test("labeled markdown fields are selectable before truncation and fenced examples are ignored", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const calls: Call[] = [];
  const eventId = "b".repeat(32);
  const body = [
    "# Issue APP-1",
    "**Title**: Payment error",
    "**Status:** unresolved",
    "~~~",
    "**Event ID**: " + "a".repeat(32),
    "~~~",
    "x".repeat(6100),
    "- **Event ID**: `" + eventId + "`",
  ].join("\n");
  const runtime = fakeRuntime(cwd, calls, [], { content: [{ type: "text", text: body }] });
  assert.deepEqual(
    await run(["issues", "view", "APP-1", "--select", "title,status,eventId"], runtime),
    { title: "Payment error", status: "unresolved", eventId },
  );
  assert.equal(await run(["issues", "view", "APP-1", "--full"], runtime), body);
  await run(["investigate", "APP-1"], runtime);
  assert.equal(calls[3][1].eventId, eventId);
  await assert.rejects(
    run(["issues", "view", "APP-1", "--select", "release"], runtime),
    /field not found/,
  );
});

test("stack filters select marked application frames before limiting and stay local", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const frames = [
    { filename: "system", inApp: false },
    { filename: "unknown" },
    { filename: "main", inApp: true, lineNo: 42, vars: { private: "hidden" } },
    { filename: "other", inApp: true },
  ];
  for (const payload of [
    { thread: { id: 5, stacktrace: { frames } } },
    { stacktrace: { frames } },
    { frames },
  ]) {
    const calls: Call[] = [];
    const runtime = fakeRuntime(cwd, calls, [], {
      structuredContent: { eventId: "abc", ...payload },
    });
    const output = (await run(
      ["issues", "stacktrace", "APP-1", "--app-only", "--frames", "1"],
      runtime,
    )) as InputRecord;
    assert.deepEqual(output.frames, [{ filename: "main", inApp: true, lineNo: 42 }]);
    assert.equal(output.eventId, "abc");
    assert.equal(output.matchingFrames, 2);
    assert.equal(output.unclassifiedFrames, 1);
    assert.deepEqual(calls, [
      [
        "get_event_stacktrace",
        { issueId: "APP-1", organizationSlug: "acme", regionUrl: "https://us.sentry.io" },
      ],
    ]);
    const selected = (await run(
      ["issues", "stacktrace", "APP-1", "--app-only", "--select", "filename"],
      runtime,
    )) as InputRecord;
    assert.deepEqual(selected.frames, [{ filename: "main" }, { filename: "other" }]);
  }
});

test("stack filters fail clearly on unsupported data and reject invalid limits before lookup", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const calls: Call[] = [];
  const runtime = fakeRuntime(cwd, calls, []);
  for (const limit of ["0", "-1", "1.2", "NaN"])
    await assert.rejects(
      run(["issues", "stacktrace", "APP-1", "--frames", limit], runtime),
      /positive integer/,
    );
  assert.equal(calls.length, 0);
  await assert.rejects(
    run(["issues", "stacktrace", "APP-1", "--app-only"], runtime),
    /structured frames/,
  );
  const unknown = fakeRuntime(cwd, [], [], {
    structuredContent: { frames: [{ filename: "app.ts" }] },
  });
  await assert.rejects(
    run(["issues", "stacktrace", "APP-1", "--app-only"], unknown),
    /application markers/,
  );
});

test("issue presets compile into scoped Sentry queries without changing raw searches", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const calls: Call[] = [];
  const runtime = fakeRuntime(cwd, calls, ["search_issues"]);
  const cases: [string[], InputRecord][] = [
    [["--new"], { query: "is:unresolved age:-24h", period: "24h", sort: "new" }],
    [
      ["--new", "--period", "7d", "--most-users"],
      { query: "is:unresolved age:-7d", period: "7d", sort: "user" },
    ],
    [
      ["--unhandled", "--release", "app@1.2+3"],
      { query: 'is:unresolved error.unhandled:true release:"app@1.2+3"' },
    ],
    [
      ["--query", "is:resolved", "--function", "refreshSession"],
      { query: 'stack.function:"refreshSession" is:resolved' },
    ],
    [
      ["login", "--file", "./src/login page.ts"],
      { query: 'stack.filename:"src/login page.ts" login' },
    ],
    [["--most-users"], { sort: "user" }],
    [["login"], { query: "login" }],
  ];
  for (const [args, expected] of cases) {
    await run(["search", ...args], runtime);
    assert.deepEqual(calls.pop(), [
      "search_issues",
      {
        organizationSlug: "acme",
        projectSlugOrId: "web",
        regionUrl: "https://us.sentry.io",
        ...expected,
      },
    ]);
  }
});

test("rejects conflicting presets and unsafe filter values before querying", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const calls: Call[] = [];
  const runtime = fakeRuntime(cwd, calls, []);
  for (const args of [
    ["--most-users", "--sort", "freq"],
    ["--release", 'x" OR is:resolved'],
    ["--function", ""],
    ["--file", "../outside"],
    ["--file", "/tmp/local"],
    ["--file", "*.ts"],
    ["--file", "C:\\private\\file.ts"],
  ]) {
    await assert.rejects(run(["issues", "search", ...args], runtime), /conflicts|invalid/);
  }
  assert.equal(calls.length, 0);
});

test("changed searches use tracked paths from the Git root and preview without contacting Sentry", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "sentry-axi-git-"));
  t.after(() => rm(cwd, { recursive: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q");
  await mkdir(join(cwd, "src"));
  await writeFile(
    join(cwd, ".sentry-project"),
    JSON.stringify({ organization: "acme", project: "web" }),
  );
  await writeFile(join(cwd, "src", "index.ts"), "original");
  git("add", "src");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  );
  const calls: Call[] = [];
  const runtime = fakeRuntime(join(cwd, "src"), calls, ["search_issues"]);
  runtime.client.listTools = async () => {
    throw new Error("unexpected network call");
  };
  await assert.rejects(run(["search", "--changed"], runtime), /No tracked changes/);
  await writeFile(join(cwd, "src", "index.ts"), "private source");
  await writeFile(join(cwd, "login page.ts"), "private source");
  git("add", "login page.ts");
  await writeFile(join(cwd, "secret.env"), "private");
  const expected = {
    organizationSlug: "acme",
    projectSlugOrId: "web",
    query: 'is:unresolved stack.filename:["login page.ts","src/index.ts"]',
  };
  const preview = await run(["search", "--changed", "--preview"], runtime);
  assert.deepEqual(preview, { ...expected, regionUrl: undefined });
  await assert.rejects(run(["search", "--changed", "--file", "index.ts"], runtime), /conflicts/);
  assert.equal(calls.length, 0);
  runtime.client.listTools = async () => [{ name: "search_issues" }];
  await run(["search", "--changed"], runtime);
  assert.deepEqual(calls, [["search_issues", { ...expected, regionUrl: undefined }]]);
  const commit = (await run(["search", "--commit", "HEAD", "--preview"], runtime)) as InputRecord;
  assert.equal(commit.query, 'is:unresolved stack.filename:"src/index.ts"');
  await assert.rejects(
    run(["search", "--commit", "--help-invalid"], runtime),
    /Could not read Git paths/,
  );
  for (let i = 0; i < 19; i++) await writeFile(join(cwd, "src", i + ".ts"), "");
  git("add", "src");
  await assert.rejects(run(["search", "--changed"], runtime), /More than 20 files/);
  assert.equal(calls.length, 1);
});

test("distinguishes current regression status from first release and release activity", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const runtime = fakeRuntime(cwd, [], []);
  const cases: [string[], string][] = [
    [["--regressions"], "is:regressed"],
    [["--regressions", "--release", "app@2"], 'is:regressed release:"app@2"'],
    [["--regressions", "checkout"], "is:regressed checkout"],
    [["--first-release", "app@2"], 'is:unresolved firstRelease:"app@2"'],
  ];
  for (const [args, query] of cases) {
    const result = (await run(["search", "--preview", ...args], runtime)) as InputRecord;
    assert.equal(result.query, query);
  }
  await assert.rejects(
    run(["search", "--first-release", 'bad"quote'], runtime),
    /invalid --first-release/,
  );
});

test("release comparison separates capped samples by issue ID and reports current regression status", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const calls: Call[] = [];
  const runtime = fakeRuntime(cwd, calls, ["search_issues"]);
  runtime.client.callTool = async (name, args) => {
    calls.push([name, args]);
    const issues =
      calls.length === 1
        ? [
            { shortId: "WEB-1", title: "old" },
            { shortId: "WEB-2", title: "same" },
          ]
        : [
            { shortId: "WEB-3", title: "same" },
            { shortId: "WEB-2", title: "renamed", substatus: "regressed" },
          ];
    return { structuredContent: { issues } };
  };
  const output = (await run(
    ["releases", "compare", "1.0", "2.0", "--period", "7d", "--limit", "2"],
    runtime,
  )) as InputRecord;
  assert.deepEqual(
    calls,
    ["1.0", "2.0"].map((version) => [
      "search_issues",
      {
        organizationSlug: "acme",
        projectSlugOrId: "web",
        regionUrl: "https://us.sentry.io",
        sort: "user",
        query: `is:unresolved release:"${version}"`,
        period: "7d",
        limit: 2,
      },
    ]),
  );
  assert.deepEqual(output.currentOnly, [{ id: "WEB-3", title: "same" }]);
  assert.deepEqual(output.both, [{ id: "WEB-2", title: "renamed", substatus: "regressed" }]);
  assert.deepEqual(output.baselineOnly, [{ id: "WEB-1", title: "old" }]);
  assert.deepEqual(output.regressedInCurrentSample, ["WEB-2"]);
  assert.deepEqual(output.possiblyTruncated, ["1.0", "2.0"]);
  assert.match(JSON.stringify(output.help), /search --first-release 2.0/);
});

test("release comparison validates both targets before lookup and never treats malformed data as empty", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const calls: Call[] = [];
  const runtime = fakeRuntime(cwd, calls, ["search_issues"]);
  for (const args of [
    ["1"],
    ["1", "1"],
    ["1", 'bad"'],
    ["1", "2", "--limit", "101"],
    ["1", "2", "--file", "foo"],
  ])
    await assert.rejects(
      run(["releases", "compare", ...args], runtime),
      /version|invalid|limit|flag/,
    );
  assert.equal(calls.length, 0);
  await assert.rejects(run(["releases", "compare", "1", "2"], runtime), /structured issue/);
  assert.equal(calls.length, 1);
  assert.match(String(await run(["releases", "--help"], runtime)), /compare/);
});

test("release previews require deliberate project scope and do not call Sentry", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "sentry-compare-"));
  t.after(() => rm(cwd, { recursive: true }));
  const runtime = fakeRuntime(cwd, [], []);
  runtime.client.listTools = async () => {
    throw new Error("unexpected lookup");
  };
  const args = ["releases", "compare", "1", "2", "--organization", "acme", "--preview"];
  await assert.rejects(run(args, runtime), /--project/);
  const output = (await run([...args, "--all-projects"], runtime)) as InputRecord;
  assert.equal((output.current as InputRecord).period, "30d");
  runtime.mcpUrl += "/acme/mobile";
  await assert.rejects(run([...args, "--project", "web"], runtime), /constraint/);
  const scoped = (await run(args, runtime)) as InputRecord;
  assert.equal((scoped.baseline as InputRecord).projectSlugOrId, "mobile");
});

test("latest compares dated project releases in time order and discloses a partial list", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const calls: Call[] = [];
  const runtime = fakeRuntime(cwd, calls, ["find_releases", "search_issues"]);
  runtime.client.callTool = async (name, args) => {
    calls.push([name, args]);
    if (name === "find_releases")
      return {
        structuredContent: {
          hasMore: true,
          releases: [
            { version: "b", dateReleased: "2026-02-01T00:00:00Z" },
            { version: "draft", dateReleased: null, dateCreated: "2026-04-01T00:00:00Z" },
            { version: "a", dateReleased: "2026-01-01T00:00:00Z" },
            { version: "c", dateReleased: "2026-03-01T00:00:00Z" },
          ],
        },
      };
    return { structuredContent: { issues: [] } };
  };
  const args = ["releases", "compare", "--latest"];
  await assert.rejects(run([...args, "--all-projects"], runtime), /project/);
  await assert.rejects(run([...args, "a", "b"], runtime), /version/);
  await assert.rejects(run([...args, "--preview"], runtime), /explicit/);
  assert.equal(calls.length, 0);
  const output = (await run(args, runtime)) as InputRecord;
  assert.deepEqual(calls[0], [
    "find_releases",
    { organizationSlug: "acme", projectSlug: "web", regionUrl: "https://us.sentry.io" },
  ]);
  assert.deepEqual(
    calls.slice(1).map(([, input]) => input.query),
    ['is:unresolved release:"b"', 'is:unresolved release:"c"'],
  );
  assert.equal(output.releaseListTruncated, true);
  assert.equal(output.baseline, "b");
  assert.equal(output.current, "c");
  assert.deepEqual(output.both, []);
});

test("latest stops before issue searches when release dates are missing or tied", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  for (const dateReleased of [null, "2026-01-01T00:00:00Z"]) {
    const calls: Call[] = [];
    const runtime = fakeRuntime(cwd, calls, [], {
      structuredContent: {
        releases: [
          { version: "a", dateReleased },
          { version: "b", dateReleased },
        ],
      },
    });
    await assert.rejects(run(["releases", "compare", "--latest"], runtime), /release dates/);
    assert.equal(calls.length, 1);
  }
});

test("latest uses one labeled timestamp source when release dates are missing", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  for (const field of ["firstEvent", "dateCreated"]) {
    const runtime = fakeRuntime(cwd, [], []);
    runtime.client.callTool = async (name) => ({
      structuredContent:
        name === "find_releases"
          ? {
              hasMore: true,
              releases: [
                { version: "draft", dateCreated: "2026-04-01", dateReleased: null },
                {
                  version: "old",
                  dateReleased: "2026-05-01",
                  dateCreated: "2026-01-01",
                  [field]: "2026-01-01",
                },
                {
                  version: "active",
                  dateReleased: null,
                  dateCreated: "2026-02-01",
                  [field]: "2026-02-01",
                },
              ],
            }
          : { issues: [] },
    });
    const result = (await run(["releases", "compare", "--latest"], runtime)) as InputRecord;
    assert.equal(result.selectedBy, field + " on the returned project page");
    assert.equal(result.releaseListTruncated, true);
    assert.deepEqual(
      [result.baseline, result.current],
      field === "firstEvent" ? ["old", "active"] : ["active", "draft"],
    );
    assert.match(String(result.note), /fallback/i);
  }
});

test("threadless stacks use the same event's exception frames and exact tracked paths", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  await mkdir(join(cwd, "lib"));
  await writeFile(join(cwd, "lib", "app.ex"), "");
  await writeFile(join(cwd, "lib", "local.ex"), "");
  execFileSync("git", ["add", "lib/app.ex"], { cwd });
  const calls: Call[] = [];
  const runtime = fakeRuntime(join(cwd, "lib"), calls, []);
  const frames = [
    { filename: "lib/app.ex", lineNo: 1 },
    { filename: "lib/app.ex", lineNo: 2, inApp: false },
    { filename: "lib/local.ex" },
    { filename: "other/app.ex" },
    { filename: "../lib/app.ex" },
    { filename: "generated.ex", inApp: true },
  ];
  runtime.client.callTool = async (name, args) => {
    calls.push([name, args]);
    if (name === "get_event_stacktrace")
      return {
        structuredContent: {
          eventId: "abc",
          thread: null,
          stacktrace: null,
          selection: { status: "no_threads" },
        },
      };
    if (name === "get_issue_details")
      return {
        structuredContent: { event: { id: "abc", exceptions: [{ stacktrace: { frames } }] } },
      };
    return { structuredContent: { values: [] } };
  };
  const output = (await run(
    ["issues", "stacktrace", "APP-1", "--app-only", "--frames", "1"],
    runtime,
  )) as InputRecord;
  assert.equal(output.stackSource, "event.exceptions");
  assert.equal(output.matchingFrames, 2);
  assert.equal(output.unclassifiedFrames, 3);
  assert.deepEqual(output.frames, [{ ...frames[0], inApp: true, inAppSource: "git" }]);
  assert.deepEqual(calls[1], [
    "get_issue_details",
    {
      organizationSlug: "acme",
      issueId: "APP-1",
      regionUrl: "https://us.sentry.io",
      eventId: "abc",
    },
  ]);
  calls.length = 0;
  const investigation = (await run(["investigate", "APP-1"], runtime)) as InputRecord;
  assert.equal((investigation.stacktrace as InputRecord).stackSource, "event.exceptions");
  assert.equal(calls.length, 3);
});

test("stack fallback never switches events or substitutes a requested thread", async (t) => {
  const cwd = await repository();
  t.after(() => rm(cwd, { recursive: true }));
  const calls: Call[] = [];
  const runtime = fakeRuntime(cwd, calls, []);
  const stack = { eventId: "one", selection: { status: "no_threads" }, stacktrace: null };
  runtime.client.callTool = async (name, args) => {
    calls.push([name, args]);
    return {
      structuredContent:
        name === "get_event_stacktrace"
          ? stack
          : {
              event: {
                id: "two",
                exceptions: [{ stacktrace: { frames: [{ filename: "wrong" }] } }],
              },
            },
    };
  };
  const args = ["issues", "stacktrace", "APP-1"];
  assert.deepEqual(await run([...args, "--thread", "main"], runtime), stack);
  assert.equal(calls.length, 1);
  assert.deepEqual(await run(args, runtime), stack);
  assert.equal(calls.length, 3);
});
