import { MASK, maskUrl, maskUrlsInText } from "../core/mask.js";
import type { Config } from "./schema.js";

export { maskUrl } from "../core/mask.js";

/** Matches a value that starts with a URL scheme, such as `postgres://`. */
const STARTS_WITH_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/** Matches an scp-like git remote with userinfo, such as `user:token@host:path`. */
const SCP_USERINFO = /^[^@\s/:]+(:[^@\s/]*)?@([^\s/:@]+:.*)$/;

/**
 * Masks one string leaf: a value that is a URL is masked as a whole, other values have
 * their embedded URLs masked, and an scp-like remote loses its userinfo.
 *
 * @param value any string from the config
 * @returns the masked string
 */
function maskLeaf(value: string): string {
  const trimmed = value.trim();
  if (STARTS_WITH_SCHEME.test(trimmed)) {
    // The whole value is one URL: masking it as a unit fails closed on split passwords.
    return maskUrl(trimmed);
  }
  if (value.includes("://")) {
    return maskUrlsInText(value);
  }
  const scp = SCP_USERINFO.exec(value);
  return scp === null ? value : `${MASK}@${scp[2]}`;
}

/**
 * Walks every string leaf of a value in place and masks each one that may carry credentials.
 *
 * @param value object or array to walk; mutated in place
 */
function maskStringLeaves(value: unknown): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      if (typeof item === "string") {
        value[index] = maskLeaf(item);
      } else {
        maskStringLeaves(item);
      }
    });
  } else if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      const child = record[key];
      if (typeof child === "string") {
        record[key] = maskLeaf(child);
      } else {
        maskStringLeaves(child);
      }
    }
  }
}

/**
 * Returns a deep copy of the config that is safe to print. Every secret field
 * becomes `***`; then every string leaf is walked and any URL or scp-like git
 * remote is masked, so a URL field added later cannot be missed. The input is
 * not changed.
 *
 * @param config the resolved configuration
 * @returns a redacted copy with the same shape
 */
export function redactConfig(config: Config): Config {
  const copy = structuredClone(config);
  if (copy.auth.token !== undefined) {
    copy.auth.token = MASK;
  }
  for (const endpoint of [copy.llm.primary, copy.llm.secondary, copy.embeddings?.api]) {
    if (endpoint?.apiKey !== undefined) {
      endpoint.apiKey = MASK;
    }
  }
  if (copy.state.databaseUrl !== undefined) {
    copy.state.databaseUrl = MASK;
  }
  for (const server of copy.tools.mcp) {
    for (const name of Object.keys(server.env ?? {})) {
      if (server.env !== undefined) {
        server.env[name] = MASK;
      }
    }
  }
  // Every other string, including URLs added to the schema later, goes through the walk.
  maskStringLeaves(copy);
  return copy;
}

/**
 * Renders the redacted config as stable, indented JSON for logs and the `config` command.
 *
 * @param config the resolved configuration
 * @returns pretty-printed JSON with every secret masked
 */
export function formatResolvedConfig(config: Config): string {
  return JSON.stringify(redactConfig(config), null, 2);
}
