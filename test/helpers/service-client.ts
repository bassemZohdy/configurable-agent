/**
 * Shared pieces of the process-level suites: a YAML config builder for a service that talks to a
 * fake OpenAI endpoint, an HTTP client for the public API, polling, the fake MCP server entry and
 * log-line parsing. Process control stays in {@link ./service-process.ts}.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServiceProcess } from "./service-process.js";

/** Fake MCP server script, started by the service as a stdio tool server. */
export const FAKE_MCP = fileURLToPath(new URL("./fake-mcp-server.mjs", import.meta.url));

/** Default timeout for polling helpers, in milliseconds. */
export const POLL_TIMEOUT_MS = 30_000;

/**
 * Builds a configuration file whose LLM is the given fake endpoint.
 *
 * @param llmBaseUrl base URL of the fake OpenAI server, including `/v1`
 * @param sections extra top-level YAML lines, such as `skills:` blocks
 * @returns the YAML body
 */
export function configYaml(llmBaseUrl: string, ...sections: string[]): string {
  return [
    "schemaVersion: 1",
    "llm:",
    "  mode: api",
    "  primary:",
    `    baseUrl: ${llmBaseUrl}`,
    "    model: fake-chat",
    ...sections,
    "",
  ].join("\n");
}

/**
 * YAML lines that register the fake MCP server, whose tools are `fake_echo`, `fake_slow`,
 * `fake_record` and `fake_fail`. The record file comes from the `RECORD_FILE` environment variable.
 *
 * @returns the YAML section
 */
export function fakeMcpYaml(): string {
  return [
    "tools:",
    "  mcp:",
    "    - id: fake",
    `      command: ${JSON.stringify(process.execPath)}`,
    `      args: [${JSON.stringify(FAKE_MCP)}]`,
    "      env:",
    "        RECORD_FILE:",
    "          env: RECORD_FILE",
  ].join("\n");
}

/**
 * Writes a configuration file into a directory, replacing the previous one. Used to change a
 * running service's configuration.
 *
 * @param dir directory of the service (the one {@link ServiceProcess.dir} names)
 * @param yaml the new body
 * @returns the path written
 */
export function rewriteConfig(dir: string, yaml: string): string {
  const path = join(dir, "agent.yaml");
  writeFileSync(path, yaml);
  return path;
}

/**
 * Sends one authorised JSON request to the service.
 *
 * @param svc the running service
 * @param method HTTP method
 * @param path path such as `/v1/runs`
 * @param body optional JSON body
 * @returns the response, with the body still unread
 */
export function apiCall(
  svc: ServiceProcess,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return fetch(`${svc.url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${svc.token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** Run view as the API returns it (snake_case). */
export interface RunJson {
  id: string;
  status: string;
  output?: string;
  error?: string;
  question?: string;
  waiting_reason?: string;
}

/**
 * Reads one run from the API.
 *
 * @param svc the running service
 * @param runId run identifier
 * @returns the run view
 */
export async function getRun(svc: ServiceProcess, runId: string): Promise<RunJson> {
  const res = await apiCall(svc, "GET", `/v1/runs/${runId}`);
  return (await res.json()) as RunJson;
}

/**
 * Sends one chat completion with a single user message.
 *
 * @param svc the running service
 * @param text the user message
 * @returns the response, with the body still unread
 */
export function chat(svc: ServiceProcess, text: string): Promise<Response> {
  return apiCall(svc, "POST", "/v1/chat/completions", {
    model: "agent",
    messages: [{ role: "user", content: text }],
  });
}

/**
 * Polls a condition until it holds.
 *
 * @param check predicate evaluated on each poll; it may throw, which counts as not yet
 * @param what description used in the timeout message
 * @param timeoutMs deadline
 */
export async function eventually(
  check: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = POLL_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (await check()) return;
    } catch {
      // not yet
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Counts the requests of a fake server whose path ends with a suffix.
 *
 * @param requests recorded requests
 * @param suffix path suffix, for example `/chat/completions`
 * @returns the count
 */
export function countRequests(requests: ReadonlyArray<{ path: string }>, suffix: string): number {
  return requests.filter((r) => r.path.endsWith(suffix)).length;
}

/**
 * Parses the service's JSON log lines and returns the ones with the given message.
 *
 * @param logs captured stdout and stderr lines
 * @param msg message to match
 * @returns the parsed objects, in order
 */
export function logEntries(logs: string[], msg: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of logs) {
    if (!line.startsWith("{")) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (entry.msg === msg) out.push(entry);
    } catch {
      // not a JSON log line
    }
  }
  return out;
}
