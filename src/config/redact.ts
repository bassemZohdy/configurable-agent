import { MASK, maskUrl, maskUrlsInText } from "../core/mask.js";
import type { Config } from "./schema.js";

export { maskUrl } from "../core/mask.js";

/** Captures the `scheme://` prefix of a value that starts with a URL scheme. */
const SCHEME_PREFIX = /^([a-z][a-z0-9+.-]*:\/\/)/i;

/** Matches an scp-like git remote with userinfo, such as `user:token@host:path`. */
const SCP_USERINFO = /^[^@\s/:]+(:[^@\s/]*)?@([^\s/:@]+:.*)$/;

/**
 * Tells whether a value holds whitespace or a control character anywhere.
 *
 * @param value any string
 * @returns true when a space-like or control character is present
 */
function hasWhitespaceOrControl(value: string): boolean {
  for (const char of value) {
    if (char.charCodeAt(0) < 0x20 || /\s/.test(char)) {
      return true;
    }
  }
  return false;
}

/**
 * Masks a leaf whose trimmed value starts with a URL scheme. Such a value is one URL or
 * it is hidden: with whitespace or a control character it becomes `<scheme>://***` whole,
 * without tokenising; otherwise it is masked as a URL, then passed through the free-text
 * masker as a second pass.
 *
 * @param value the trimmed leaf
 * @param prefix the `scheme://` prefix of the value
 * @returns the masked leaf
 */
function maskSchemeLeaf(value: string, prefix: string): string {
  if (hasWhitespaceOrControl(value)) {
    return `${prefix}${MASK}`;
  }
  return maskUrlsInText(maskUrl(value));
}

/**
 * Masks one string leaf. A leaf that starts with a URL scheme is masked as a single URL; any
 * other leaf that holds a URL has its URLs masked per line, and an scp-like remote loses its
 * userinfo.
 *
 * @param value any string from the config
 * @returns the masked string
 */
function maskLeaf(value: string): string {
  const trimmed = value.trim();
  const scheme = SCHEME_PREFIX.exec(trimmed);
  if (scheme !== null) {
    return maskSchemeLeaf(trimmed, scheme[1] ?? "");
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
