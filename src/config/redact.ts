import type { Config } from "./schema.js";

/** Replacement shown for every secret value. */
const MASK = "***";

/** Matches `scheme://userinfo@` at the start of a URL. */
const USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i;

/**
 * Masks the userinfo (user and password) in a URL, keeping scheme and host.
 *
 * @param url a URL string, possibly containing credentials
 * @returns the URL with its userinfo replaced by `***`
 */
export function maskUrl(url: string): string {
  return url.replace(USERINFO, `$1${MASK}@`);
}

/**
 * Returns a deep copy of the config that is safe to print. Every secret becomes
 * `***`, and credentials inside every URL-valued field are masked. The input
 * is not changed.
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
    if (endpoint !== undefined) {
      endpoint.baseUrl = maskUrl(endpoint.baseUrl);
      if (endpoint.apiKey !== undefined) {
        endpoint.apiKey = MASK;
      }
    }
  }
  if (copy.state.databaseUrl !== undefined) {
    copy.state.databaseUrl = MASK;
  }
  if (copy.vectors?.url !== undefined) {
    copy.vectors.url = maskUrl(copy.vectors.url);
  }
  if (copy.telemetry.otlpEndpoint !== undefined) {
    copy.telemetry.otlpEndpoint = maskUrl(copy.telemetry.otlpEndpoint);
  }
  for (const source of copy.rag.sources) {
    if (source.type === "url") {
      source.url = maskUrl(source.url);
    }
  }
  for (const server of copy.tools.mcp) {
    if (server.url !== undefined) {
      server.url = maskUrl(server.url);
    }
    for (const name of Object.keys(server.env ?? {})) {
      if (server.env !== undefined) {
        server.env[name] = MASK;
      }
    }
  }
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
