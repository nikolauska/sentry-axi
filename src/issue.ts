import type { InputRecord } from "./types.ts";

const labels = new Map([
  ["title", "title"],
  ["status", "status"],
  ["culprit", "culprit"],
  ["first seen", "firstSeen"],
  ["last seen", "lastSeen"],
  ["occurrences", "occurrences"],
  ["users impacted", "usersImpacted"],
  ["event id", "eventId"],
  ["trace id", "traceId"],
  ["release", "release"],
  ["environment", "environment"],
]);

function record(value: unknown): InputRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as InputRecord) : {};
}

export function issueFields(data: unknown): InputRecord {
  if (typeof data === "string") return markdownFields(data);
  const fields = { ...record(data) };
  const issue = record(fields.issue);
  for (const name of labels.values()) {
    if (issue[name] !== undefined) fields[name] ??= issue[name];
  }
  const event = record(fields.event);
  const trace = record(record(event.contexts).trace);
  if (event.id) fields.eventId ??= event.id;
  if (trace.trace_id) fields.traceId ??= trace.trace_id;
  if (Array.isArray(event.tags)) {
    for (const tag of event.tags) {
      const { key, value } = record(tag);
      if (key === "release" || key === "environment") fields[key] ??= value;
    }
  }
  return fields;
}

function markdownFields(text: string): InputRecord {
  const fields: InputRecord = {};
  const seen = new Set<string>();
  let fence = "";
  for (const line of text.split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    const match = line.trimEnd().match(/^(?:[-*] )?(?:\*\*)?([a-z ]+?)(?:\*\*:|:\*\*|:)\s+(.+)$/i);
    if (!match) continue;
    const key = labels.get(match[1].toLowerCase());
    const value = match[2].replace(/^`([^`]+)`$/, "$1");
    if (!key || (key.endsWith("Id") && !/^[a-f0-9]{32}$/i.test(value))) continue;
    // Multiple occurrences can describe different events. Never silently pick one.
    if (seen.has(key) && fields[key] !== value) delete fields[key];
    else fields[key] = value;
    seen.add(key);
  }
  return fields;
}
