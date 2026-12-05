import { isPlainObject, type SecretRef, SecretRefSchema } from "./schema.js";

/** Environment map, as read from `process.env` or injected by a caller. */
export type Env = Readonly<Record<string, string | undefined>>;

/** Reads a whole file as UTF-8 text. Throws when the file cannot be read. */
export type ReadFile = (path: string) => string;

/** Outcome of resolving one secret: its value, or why it could not be resolved. */
export type Resolution = { ok: true; value: string } | { ok: false; error: string };

/** Config-file fields that hold a secret, as dotted paths. */
const SECRET_PATHS = [
  "auth.token",
  "llm.primary.apiKey",
  "llm.secondary.apiKey",
  "embeddings.api.apiKey",
  "state.databaseUrl",
] as const;

/**
 * Returns the value, or undefined when it is absent or empty.
 *
 * @param value raw environment value
 * @returns the value, or undefined when unset or empty
 */
export function nonEmptyValue(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

/**
 * Describes an error thrown by the runtime as a single line.
 *
 * @param error any thrown value
 * @returns its message, or its string form
 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Reads a secret from a mounted file. Contents are trimmed.
 *
 * @param path absolute path of the file
 * @param readFile injected file reader
 * @returns the trimmed value, or a description of why it could not be read
 */
export function readSecretFile(path: string, readFile: ReadFile): Resolution {
  let text: string;
  try {
    text = readFile(path);
  } catch (error) {
    return { ok: false, error: `cannot read secret file ${path}: ${messageOf(error)}` };
  }
  const value = text.trim();
  return value === "" ? { ok: false, error: `secret file ${path} is empty` } : { ok: true, value };
}

/**
 * Resolves a `{ env }` or `{ file }` reference from the config file.
 *
 * @param ref the parsed reference
 * @param env injected environment
 * @param readFile injected file reader
 * @returns the secret value, or a description naming the missing variable or file
 */
export function resolveRef(ref: SecretRef, env: Env, readFile: ReadFile): Resolution {
  if ("env" in ref) {
    const value = nonEmptyValue(env[ref.env]);
    return value === undefined
      ? { ok: false, error: `missing environment variable ${ref.env}` }
      : { ok: true, value };
  }
  return readSecretFile(ref.file, readFile);
}

/**
 * Reads a secret from `NAME` or `NAME_FILE`. Setting both is a conflict.
 *
 * @param name environment variable name, for example `LLM_API_KEY`
 * @param env injected environment
 * @param readFile injected file reader
 * @param issues collector for problems; receives one entry per failure
 * @returns the secret, or undefined when neither variable is set or on error
 */
export function secretFromEnv(
  name: string,
  env: Env,
  readFile: ReadFile,
  issues: string[],
): string | undefined {
  const direct = nonEmptyValue(env[name]);
  const fileVar = `${name}_FILE`;
  const filePath = nonEmptyValue(env[fileVar]);
  if (direct !== undefined && filePath !== undefined) {
    issues.push(`${name} and ${fileVar} are both set; set only one of them`);
    return undefined;
  }
  if (filePath === undefined) {
    return direct;
  }
  const result = readSecretFile(filePath, readFile);
  if (!result.ok) {
    issues.push(`${fileVar}: ${result.error}`);
    return undefined;
  }
  return result.value;
}

/**
 * Resolves one secret value found in the config file. Literals are rejected.
 *
 * @param value raw value found at the secret position
 * @param label dotted key path, used in messages
 * @param env injected environment
 * @param readFile injected file reader
 * @param issues collector for problems
 * @returns the resolved secret, or undefined after recording an issue
 */
function resolveFileSecret(
  value: unknown,
  label: string,
  env: Env,
  readFile: ReadFile,
  issues: string[],
): string | undefined {
  if (typeof value === "string") {
    issues.push(
      `${label}: a literal secret is not allowed in the config file; use { env: VAR_NAME } or { file: /path }`,
    );
    return undefined;
  }
  const parsed = SecretRefSchema.safeParse(value);
  if (!parsed.success) {
    issues.push(`${label}: must be { env: VAR_NAME } or { file: /path }`);
    return undefined;
  }
  const result = resolveRef(parsed.data, env, readFile);
  if (!result.ok) {
    issues.push(`${label}: ${result.error}`);
    return undefined;
  }
  return result.value;
}

/**
 * Replaces every secret reference in a parsed config file with its value.
 * Secret positions are found by path, so no other field is touched. Mutates
 * `raw` in place.
 *
 * @param raw the parsed file object
 * @param env injected environment
 * @param readFile injected file reader
 * @param issues collector for problems
 */
export function resolveFileSecrets(
  raw: Record<string, unknown>,
  env: Env,
  readFile: ReadFile,
  issues: string[],
): void {
  for (const path of SECRET_PATHS) {
    const keys = path.split(".");
    const key = keys.pop() as string;
    const parent = keys.reduce<unknown>(
      (node, part) => (isPlainObject(node) ? node[part] : undefined),
      raw,
    );
    if (isPlainObject(parent) && parent[key] !== undefined) {
      replaceSecret(parent, key, path, env, readFile, issues);
    }
  }
  resolveMcpEnv(raw, env, readFile, issues);
}

/**
 * Resolves the `env` map of every MCP server entry in the file.
 *
 * @param raw the parsed file object
 * @param env injected environment
 * @param readFile injected file reader
 * @param issues collector for problems
 */
function resolveMcpEnv(
  raw: Record<string, unknown>,
  env: Env,
  readFile: ReadFile,
  issues: string[],
): void {
  const tools = raw.tools;
  const servers = isPlainObject(tools) ? tools.mcp : undefined;
  if (!Array.isArray(servers)) {
    return;
  }
  servers.forEach((server: unknown, index) => {
    const serverEnv = isPlainObject(server) ? server.env : undefined;
    if (!isPlainObject(serverEnv)) {
      return;
    }
    for (const name of Object.keys(serverEnv)) {
      replaceSecret(serverEnv, name, `tools.mcp[${index}].env.${name}`, env, readFile, issues);
    }
  });
}

/**
 * Replaces one secret in place, or removes the key when it cannot be resolved.
 *
 * @param holder object that holds the secret
 * @param key key of the secret inside `holder`
 * @param label dotted key path, used in messages
 * @param env injected environment
 * @param readFile injected file reader
 * @param issues collector for problems
 */
function replaceSecret(
  holder: Record<string, unknown>,
  key: string,
  label: string,
  env: Env,
  readFile: ReadFile,
  issues: string[],
): void {
  const value = resolveFileSecret(holder[key], label, env, readFile, issues);
  if (value === undefined) {
    delete holder[key];
  } else {
    holder[key] = value;
  }
}
