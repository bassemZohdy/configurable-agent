import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import type { z } from "zod";
import { type Config, ConfigError, ConfigSchema, isPlainObject, leafValues } from "./schema.js";
import {
  type Env,
  messageOf,
  nonEmptyValue,
  type ReadFile,
  resolveFileSecrets,
  secretFromEnv,
} from "./secrets.js";

/** Where a configured value came from. Lowest to highest precedence: default, file, env, flag. */
export type ConfigSource = "default" | "file" | "env" | "flag";

/** Inputs to {@link loadConfig}. Nothing is read from the process implicitly. */
export interface LoadOptions {
  /** Command-line arguments without the node and script entries. */
  argv: readonly string[];
  /** Environment variables, for example `process.env`. */
  env: Env;
  /** Reads a config file or secret file. Defaults to `node:fs`. */
  readFile?: ReadFile;
}

/** Result of a successful load. */
export interface LoadedConfig {
  /** The validated configuration, with secrets resolved to their values. */
  config: Config;
  /** For every leaf setting, the layer that set it. Values are not included. */
  sources: Record<string, ConfigSource>;
}

/** Provenance of one leaf setting. */
interface Origin {
  readonly kind: ConfigSource;
  readonly note: string;
}

/** Values from one layer, with the origin of each leaf path they set. */
interface Layer {
  values: Record<string, unknown>;
  origins: Map<string, Origin>;
}

/** Binding from one environment variable to one config path. */
interface EnvBinding {
  readonly name: string;
  readonly path: string;
  readonly kind: "text" | "int" | "bool" | "list" | "secret";
}

/** Environment variables and the config paths they set. */
const ENV_BINDINGS: readonly EnvBinding[] = [
  { name: "PORT", path: "server.port", kind: "int" },
  { name: "AUTH_TOKEN", path: "auth.token", kind: "secret" },
  { name: "AUTH_DISABLED", path: "auth.disabled", kind: "bool" },
  { name: "LLM_MODE", path: "llm.mode", kind: "text" },
  { name: "LLM_API_BASE_URL", path: "llm.primary.baseUrl", kind: "text" },
  { name: "LLM_API_KEY", path: "llm.primary.apiKey", kind: "secret" },
  { name: "LLM_MODEL", path: "llm.primary.model", kind: "text" },
  { name: "LLM_SECONDARY_BASE_URL", path: "llm.secondary.baseUrl", kind: "text" },
  { name: "LLM_SECONDARY_API_KEY", path: "llm.secondary.apiKey", kind: "secret" },
  { name: "LLM_SECONDARY_MODEL", path: "llm.secondary.model", kind: "text" },
  { name: "SLM_MODEL_PATH", path: "llm.slm.modelPath", kind: "text" },
  { name: "EMBEDDINGS_API_BASE_URL", path: "embeddings.api.baseUrl", kind: "text" },
  { name: "EMBEDDINGS_API_KEY", path: "embeddings.api.apiKey", kind: "secret" },
  { name: "EMBEDDINGS_MODEL", path: "embeddings.api.model", kind: "text" },
  { name: "EMBEDDINGS_CACHE_DIR", path: "embeddings.local.cacheDir", kind: "text" },
  { name: "DATABASE_URL", path: "state.databaseUrl", kind: "secret" },
  { name: "DATA_DIR", path: "state.dataDir", kind: "text" },
  { name: "VECTOR_URL", path: "vectors.url", kind: "text" },
  { name: "SKILLS_DIRS", path: "skills.dirs", kind: "list" },
  { name: "OTEL_EXPORTER_OTLP_ENDPOINT", path: "telemetry.otlpEndpoint", kind: "text" },
  { name: "MCP_SERVER_ENABLED", path: "mcpServer.enabled", kind: "bool" },
];

/** Config file extensions and the parser each one uses. */
const FILE_EXTENSIONS = new Set([".yaml", ".yml", ".json"]);

/** Explains how to fill a value that is required but missing. */
const MISSING_HINTS: Record<string, string> = {
  "llm.primary.baseUrl": "set LLM_API_BASE_URL or llm.primary.baseUrl",
  "llm.primary.model": "set LLM_MODEL or llm.primary.model",
  "llm.secondary.baseUrl": "set LLM_SECONDARY_BASE_URL or llm.secondary.baseUrl",
  "llm.secondary.model": "set LLM_SECONDARY_MODEL or llm.secondary.model",
  "embeddings.api.baseUrl": "set EMBEDDINGS_API_BASE_URL or embeddings.api.baseUrl",
  "embeddings.api.model": "set EMBEDDINGS_MODEL or embeddings.api.model",
};

/** Command-line options accepted by {@link loadConfig}. */
const FLAG_OPTIONS = {
  config: { type: "string" },
  port: { type: "string" },
  "llm-mode": { type: "string" },
  "log-level": { type: "string" },
} as const;

/** Reads a file from disk as UTF-8. */
const defaultReadFile: ReadFile = (path) => readFileSync(path, "utf8");

/**
 * Loads, layers and validates configuration. Precedence, lowest to highest:
 * schema defaults, config file, environment variables, command-line flags.
 * Every problem found is reported in one {@link ConfigError}.
 *
 * @param options argv, environment and an optional file reader
 * @returns the validated config and the source of each leaf setting
 * @throws ConfigError listing every invalid or conflicting setting
 */
export function loadConfig(options: LoadOptions): LoadedConfig {
  const issues: string[] = [];
  const readFile = options.readFile ?? defaultReadFile;
  const flags = parseFlags(options.argv, issues);
  const configPath = flags.configPath ?? nonEmptyValue(options.env.CONFIG_FILE);
  const file = readConfigFile(configPath, readFile, options.env, issues);
  const env = readEnvLayer(options.env, readFile, issues);

  const merged = deepMerge(deepMerge(file.values, env.values), flags.layer.values);
  const origins = new Map([...file.origins, ...env.origins, ...flags.layer.origins]);
  const parsed = ConfigSchema.safeParse(merged);
  if (!parsed.success) {
    issues.push(...parsed.error.issues.map((issue) => formatIssue(issue, origins)));
  }
  if (issues.length > 0 || !parsed.success) {
    throw new ConfigError(issues);
  }
  return { config: parsed.data, sources: sourcesFor(parsed.data, origins) };
}

/**
 * Parses command-line flags into a layer. Unknown flags are recorded as issues.
 *
 * @param argv command-line arguments
 * @param issues collector for problems
 * @returns the config path from `--config`, and the values the flags set
 */
function parseFlags(
  argv: readonly string[],
  issues: string[],
): { configPath: string | undefined; layer: Layer } {
  const layer = emptyLayer();
  let values: { config?: string; port?: string; "llm-mode"?: string; "log-level"?: string };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: FLAG_OPTIONS,
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    issues.push(`command line: ${messageOf(error)}`);
    return { configPath: undefined, layer };
  }
  if (values.port !== undefined) {
    const port = parseInteger("--port", values.port, issues);
    if (port !== undefined) {
      assign(layer, "server.port", port, { kind: "flag", note: "flag --port" });
    }
  }
  if (values["llm-mode"] !== undefined) {
    assign(layer, "llm.mode", values["llm-mode"], { kind: "flag", note: "flag --llm-mode" });
  }
  if (values["log-level"] !== undefined) {
    assign(layer, "telemetry.logLevel", values["log-level"], {
      kind: "flag",
      note: "flag --log-level",
    });
  }
  return { configPath: values.config, layer };
}

/**
 * Reads and parses the config file, then resolves its secret references.
 *
 * @param path config file path, or undefined when no file is configured
 * @param readFile injected file reader
 * @param env injected environment, used to resolve `{ env }` references
 * @param issues collector for problems
 * @returns the file layer; empty when no file is named or it failed to load
 */
function readConfigFile(
  path: string | undefined,
  readFile: ReadFile,
  env: Env,
  issues: string[],
): Layer {
  if (path === undefined) {
    return emptyLayer();
  }
  const ext = extname(path).toLowerCase();
  if (!FILE_EXTENSIONS.has(ext)) {
    issues.push(
      `${path}: unsupported config file extension "${ext || "(none)"}"; use .yaml, .yml or .json`,
    );
    return emptyLayer();
  }
  const raw = parseConfigText(path, ext, readFile, issues);
  if (raw === undefined) {
    return emptyLayer();
  }
  resolveFileSecrets(raw, env, readFile, issues);
  const origins = new Map<string, Origin>();
  for (const leaf of leafValues(raw).keys()) {
    origins.set(leaf, { kind: "file", note: `config file ${path}` });
  }
  return { values: raw, origins };
}

/**
 * Reads a YAML or JSON file and checks that its top level is a mapping.
 *
 * @param path config file path
 * @param ext lower-case file extension, `.json` or YAML
 * @param readFile injected file reader
 * @param issues collector for problems
 * @returns the parsed mapping, or undefined after recording an issue
 */
function parseConfigText(
  path: string,
  ext: string,
  readFile: ReadFile,
  issues: string[],
): Record<string, unknown> | undefined {
  const format = ext === ".json" ? "JSON" : "YAML";
  let text: string;
  try {
    text = readFile(path);
  } catch (error) {
    issues.push(`${path}: cannot read config file: ${messageOf(error)}`);
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = format === "JSON" ? JSON.parse(text) : parseYaml(text);
  } catch (error) {
    issues.push(`${path}: cannot parse ${format}: ${messageOf(error)}`);
    return undefined;
  }
  if (parsed === null) {
    return {};
  }
  if (!isPlainObject(parsed)) {
    issues.push(`${path}: the config file must contain a mapping at the top level`);
    return undefined;
  }
  return parsed;
}

/**
 * Builds the environment layer from {@link ENV_BINDINGS}. Empty values count as unset.
 *
 * @param env injected environment
 * @param readFile injected file reader for `NAME_FILE` variants
 * @param issues collector for problems
 * @returns the environment layer
 */
function readEnvLayer(env: Env, readFile: ReadFile, issues: string[]): Layer {
  const layer = emptyLayer();
  for (const binding of ENV_BINDINGS) {
    const raw =
      binding.kind === "secret"
        ? secretFromEnv(binding.name, env, readFile, issues)
        : nonEmptyValue(env[binding.name]);
    if (raw === undefined) {
      continue;
    }
    const value = convertEnvValue(binding, raw, issues);
    if (value !== undefined) {
      assign(layer, binding.path, value, { kind: "env", note: `env ${binding.name}` });
    }
  }
  return layer;
}

/**
 * Converts a raw environment string to the type its binding expects.
 *
 * @param binding the binding being read
 * @param raw the non-empty raw value
 * @param issues collector for problems
 * @returns the typed value, or undefined after recording an issue
 */
function convertEnvValue(binding: EnvBinding, raw: string, issues: string[]): unknown {
  switch (binding.kind) {
    case "int":
      return parseInteger(binding.name, raw, issues);
    case "bool":
      return parseBoolean(binding.name, raw, issues);
    case "list":
      return raw
        .split(/[,:]/)
        .map((item) => item.trim())
        .filter((item) => item !== "");
    default:
      return raw;
  }
}

/**
 * Parses a base-10 integer, recording an issue naming `label` when it is not one.
 *
 * @param label variable or flag name, used in the message
 * @param raw the raw text
 * @param issues collector for problems
 * @returns the integer, or undefined after recording an issue
 */
function parseInteger(label: string, raw: string, issues: string[]): number | undefined {
  if (!/^[+-]?\d+$/.test(raw.trim())) {
    issues.push(`${label}: must be an integer, got "${raw}"`);
    return undefined;
  }
  return Number(raw.trim());
}

/**
 * Parses the literal strings `true` or `false`, recording an issue otherwise.
 *
 * @param label variable name, used in the message
 * @param raw the raw text
 * @param issues collector for problems
 * @returns the boolean, or undefined after recording an issue
 */
function parseBoolean(label: string, raw: string, issues: string[]): boolean | undefined {
  if (raw === "true" || raw === "false") {
    return raw === "true";
  }
  issues.push(`${label}: must be "true" or "false", got "${raw}"`);
  return undefined;
}

/**
 * Formats one zod issue as `key: cause`, adding the hint or origin when known.
 *
 * @param issue the issue reported by zod
 * @param origins provenance of each leaf path, used to name variables and flags
 * @returns the human-readable line
 */
function formatIssue(issue: z.core.$ZodIssue, origins: Map<string, Origin>): string {
  const path = formatPath(issue.path);
  if (issue.code === "unrecognized_keys") {
    const keys = issue.keys.map((key) => `"${key}"`).join(", ");
    return `${path || "config"}: unknown key${issue.keys.length > 1 ? "s" : ""} ${keys}`;
  }
  let message = issue.message;
  const hint = MISSING_HINTS[path];
  if (issue.code === "invalid_type" && hint !== undefined) {
    message += `; ${hint}`;
  }
  const origin = origins.get(path);
  if (origin !== undefined) {
    message += ` (from ${origin.note})`;
  }
  return `${path || "config"}: ${message}`;
}

/**
 * Renders a zod issue path as a dotted key with `[index]` for list items.
 *
 * @param path the issue path
 * @returns the dotted path, empty for the root
 */
function formatPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>((acc, part) => {
    if (typeof part === "number") {
      return `${acc}[${part}]`;
    }
    const key = String(part);
    return acc === "" ? key : `${acc}.${key}`;
  }, "");
}

/**
 * Works out which layer each leaf of the resolved config came from.
 *
 * @param config the validated config
 * @param origins provenance of every path set by a layer
 * @returns map of leaf path to source
 */
function sourcesFor(config: Config, origins: Map<string, Origin>): Record<string, ConfigSource> {
  const sources: Record<string, ConfigSource> = {};
  for (const leaf of leafValues(config).keys()) {
    sources[leaf] = origins.get(leaf)?.kind ?? "default";
  }
  return sources;
}

/**
 * Deep-merges two plain objects. Arrays and scalars in `over` replace those in `base`.
 *
 * @param base lower-precedence values
 * @param over higher-precedence values
 * @returns a new merged object
 */
function deepMerge(
  base: Record<string, unknown>,
  over: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const previous = out[key];
    out[key] = isPlainObject(previous) && isPlainObject(value) ? deepMerge(previous, value) : value;
  }
  return out;
}

/**
 * Sets a value at a dotted path, creating intermediate objects, and records its origin.
 *
 * @param layer the layer to update
 * @param path dotted path
 * @param value the value to set
 * @param origin where the value came from
 */
function assign(layer: Layer, path: string, value: unknown, origin: Origin): void {
  const keys = path.split(".");
  const last = keys.pop() as string;
  let node = layer.values;
  for (const key of keys) {
    const child = node[key];
    if (!isPlainObject(child)) {
      node[key] = {};
    }
    node = node[key] as Record<string, unknown>;
  }
  node[last] = value;
  layer.origins.set(path, origin);
}

/**
 * Creates a layer with no values.
 *
 * @returns an empty layer
 */
function emptyLayer(): Layer {
  return { values: {}, origins: new Map() };
}
