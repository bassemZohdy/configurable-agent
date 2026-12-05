import { z } from "zod";
import { hasUserinfo } from "../core/mask.js";

/** The only configuration schema version this build understands. */
export const SCHEMA_VERSION = 1;

/** Default directory for the local embedding model files (the slm and slim images warm it here). */
export const DEFAULT_EMBEDDINGS_CACHE_DIR = "/opt/fastembed";

/** Default agent instructions used when `agent.instructions` is not set. */
export const DEFAULT_INSTRUCTIONS =
  "You are a helpful assistant. Answer accurately and concisely, and say so when you do not know.";

/**
 * Raised when configuration is invalid. Carries every problem found, each
 * entry naming the offending key or variable and the cause.
 */
export class ConfigError extends Error {
  /** One human-readable entry per problem, in the order they were found. */
  readonly issues: string[];

  /**
   * @param issues every problem found while loading configuration
   */
  constructor(issues: string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `  - ${issue}`).join("\n")}`);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

/**
 * Reference to a secret inside the config FILE. A secret is never a literal
 * there: it names an environment variable or a mounted file.
 */
export const SecretRefSchema = z.union(
  [z.strictObject({ env: z.string().min(1) }), z.strictObject({ file: z.string().min(1) })],
  {
    error:
      "must be { env: VAR_NAME } or { file: /path }; literal secrets are not allowed in the config file",
  },
);

/** A parsed secret reference: `{ env }` or `{ file }`. */
export type SecretRef = z.infer<typeof SecretRefSchema>;

const POSITIVE = z.int().positive();
const NON_NEGATIVE = z.int().nonnegative();
const PORT = z.int().min(1).max(65535);
const NON_EMPTY = z.string().min(1);
const URL_VALUE = z.url();
/** Model endpoint URL. Credentials belong in `apiKey`, never in the URL. */
const ENDPOINT_URL = URL_VALUE.refine((value) => !hasUserinfo(value), {
  message: "must not contain credentials; set the key with apiKey instead",
});
const ID = z.string().regex(/^[A-Za-z0-9_-]+$/, "must use only letters, digits, '_' or '-'");
const LOG_LEVEL = z.enum(["debug", "info", "warn", "error"]);
const POSTGRES_URL = /^postgres(ql)?:\/\//;
const VECTOR_URL = /^(file|libsql|postgres|postgresql):/;

/**
 * Refinement options that keep a cross-field check running when a field has
 * already failed, so one run reports every problem. Skips non-objects, whose
 * checks would read properties of a value that is not there.
 */
const RUN_EVEN_IF_INVALID = {
  when: ({ value }: { value: unknown }) => typeof value === "object" && value !== null,
};

/** Minimal shape needed to check id uniqueness in a list. */
interface HasId {
  readonly id: string;
}

/**
 * Adds one issue per repeated `id` in a list, pointing at the later entry.
 *
 * @param items the list to check
 * @param ctx zod refinement context used to report issues
 */
function checkUniqueIds(items: readonly HasId[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  items.forEach((item, index) => {
    if (!isPlainObject(item) || typeof item.id !== "string") {
      return;
    }
    if (seen.has(item.id)) {
      ctx.addIssue({
        code: "custom",
        message: `duplicate id "${item.id}"; ids must be unique within this list`,
        path: [index, "id"],
      });
    }
    seen.add(item.id);
  });
}

/**
 * Builds the configuration schema with a caller-chosen secret type. The
 * resolved config uses a non-empty string; the file format uses
 * {@link SecretRefSchema}. All structural and cross-field rules live here, so
 * every problem is reported in one pass.
 *
 * @param secret schema accepted at every secret position
 * @returns the strict configuration object schema
 */
export function buildConfigSchema<S extends z.ZodType>(secret: S) {
  const endpoint = z.strictObject({
    baseUrl: ENDPOINT_URL,
    model: NON_EMPTY,
    apiKey: secret.optional(),
  });

  const auth = z
    .strictObject({ disabled: z.boolean().default(false), token: secret.optional() })
    .superRefine((value, ctx) => {
      const hasToken = value.token !== undefined;
      if (hasToken && value.disabled) {
        ctx.addIssue({
          code: "custom",
          message: "auth.token and auth.disabled: true conflict; set only one of them",
        });
      }
      if (!hasToken && !value.disabled) {
        ctx.addIssue({
          code: "custom",
          message:
            "set AUTH_TOKEN or explicitly AUTH_DISABLED=true (or auth.token / auth.disabled in the config file)",
        });
      }
    }, RUN_EVEN_IF_INVALID)
    .prefault({});

  const llm = z
    .strictObject({
      mode: z.enum(["api", "slm", "auto"]).default("auto"),
      primary: endpoint.optional(),
      secondary: endpoint.optional(),
      slm: z
        .strictObject({
          modelPath: NON_EMPTY.default("/models/model.gguf"),
          binaryPath: NON_EMPTY.default("/usr/local/bin/llama-server"),
          port: PORT.default(8081),
          contextSize: POSITIVE.default(4096),
          threads: POSITIVE.optional(),
        })
        .prefault({}),
      retry: z
        .strictObject({
          maxAttempts: POSITIVE.default(3),
          baseDelayMs: NON_NEGATIVE.default(250),
          maxDelayMs: NON_NEGATIVE.default(4000),
        })
        .prefault({}),
      breaker: z
        .strictObject({
          failureThreshold: POSITIVE.default(5),
          openMs: POSITIVE.default(30000),
        })
        .prefault({}),
      probe: z
        .strictObject({
          intervalMs: POSITIVE.default(15000),
          healthyThreshold: POSITIVE.default(2),
        })
        .prefault({}),
      requestTimeoutMs: POSITIVE.default(60000),
    })
    .superRefine((value, ctx) => {
      if (value.mode === "api" && value.primary === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["primary"],
          message:
            "llm.mode is 'api' but llm.primary is not configured (set LLM_API_BASE_URL, LLM_MODEL and LLM_API_KEY, or llm.primary)",
        });
      }
      if (value.secondary !== undefined && value.primary === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["secondary"],
          message: "llm.secondary is set without llm.primary; configure the primary endpoint first",
        });
      }
    }, RUN_EVEN_IF_INVALID)
    .prefault({});

  const embeddings = z
    .strictObject({
      api: z
        .strictObject({
          baseUrl: ENDPOINT_URL,
          model: NON_EMPTY,
          apiKey: secret.optional(),
          dimension: POSITIVE.optional(),
        })
        .optional(),
      local: z
        .strictObject({ cacheDir: NON_EMPTY.default(DEFAULT_EMBEDDINGS_CACHE_DIR) })
        .prefault({}),
    })
    .prefault({});

  const state = z
    .strictObject({ databaseUrl: secret.optional(), dataDir: NON_EMPTY.default("/data") })
    .superRefine((value, ctx) => {
      if (typeof value.databaseUrl === "string" && !POSTGRES_URL.test(value.databaseUrl)) {
        ctx.addIssue({
          code: "custom",
          path: ["databaseUrl"],
          message: "must start with postgres:// or postgresql://",
        });
      }
    }, RUN_EVEN_IF_INVALID)
    .prefault({});

  const vectors = z
    .strictObject({ url: NON_EMPTY.optional() })
    .superRefine((value, ctx) => {
      if (value.url !== undefined && !VECTOR_URL.test(value.url)) {
        ctx.addIssue({
          code: "custom",
          path: ["url"],
          message: "must use one of the schemes file:, libsql:, postgres:, postgresql:",
        });
      }
    }, RUN_EVEN_IF_INVALID)
    .optional();

  const folderSource = z.strictObject({
    id: ID,
    type: z.literal("folder"),
    path: NON_EMPTY,
    glob: NON_EMPTY.optional(),
  });
  const urlSource = z.strictObject({ id: ID, type: z.literal("url"), url: URL_VALUE });

  const rag = z
    .strictObject({
      sources: z
        .array(z.discriminatedUnion("type", [folderSource, urlSource]))
        .superRefine(checkUniqueIds, RUN_EVEN_IF_INVALID)
        .default([]),
      chunking: z
        .strictObject({ size: POSITIVE.default(1000), overlap: NON_NEGATIVE.default(150) })
        .superRefine((value, ctx) => {
          if (value.overlap >= value.size) {
            ctx.addIssue({
              code: "custom",
              path: ["overlap"],
              message: "must be less than rag.chunking.size",
            });
          }
        }, RUN_EVEN_IF_INVALID)
        .prefault({}),
      ingest: z
        .strictObject({
          intervalMs: POSITIVE.default(300000),
          maxAttempts: POSITIVE.default(3),
          retryBaseDelayMs: NON_NEGATIVE.default(1000),
        })
        .prefault({}),
      topK: POSITIVE.default(5),
    })
    .prefault({});

  const skills = z
    .strictObject({
      dirs: z.array(NON_EMPTY).default(["/skills"]),
      registries: z
        .array(z.strictObject({ id: ID, url: URL_VALUE, ref: NON_EMPTY }))
        .superRefine(checkUniqueIds, RUN_EVEN_IF_INVALID)
        .default([]),
      scripts: z
        .strictObject({ allow: z.array(NON_EMPTY).default([]), timeoutMs: POSITIVE.default(30000) })
        .prefault({}),
    })
    .prefault({});

  const mcpServer = z
    .strictObject({
      id: ID,
      command: NON_EMPTY.optional(),
      args: z.array(z.string()).optional(),
      env: z.record(NON_EMPTY, secret).optional(),
      url: URL_VALUE.optional(),
      timeoutMs: POSITIVE.default(30000),
      breaker: z
        .strictObject({ failureThreshold: POSITIVE.default(3), openMs: POSITIVE.default(30000) })
        .prefault({}),
    })
    .superRefine((value, ctx) => {
      if ((value.command === undefined) === (value.url === undefined)) {
        ctx.addIssue({ code: "custom", message: "set exactly one of command or url" });
      }
    }, RUN_EVEN_IF_INVALID);

  const tools = z
    .strictObject({
      mcp: z.array(mcpServer).superRefine(checkUniqueIds, RUN_EVEN_IF_INVALID).default([]),
    })
    .prefault({});

  return z.strictObject({
    schemaVersion: z
      .literal(SCHEMA_VERSION, {
        error: `unsupported value; this build supports schemaVersion ${SCHEMA_VERSION}`,
      })
      .default(SCHEMA_VERSION),
    server: z.strictObject({ port: PORT.default(8080) }).prefault({}),
    auth,
    agent: z
      .strictObject({
        name: NON_EMPTY.default("agent"),
        instructions: NON_EMPTY.default(DEFAULT_INSTRUCTIONS),
        maxSteps: z.int().min(1).max(50).default(8),
      })
      .prefault({}),
    llm,
    embeddings,
    state,
    vectors,
    rag,
    skills,
    tools,
    telemetry: z
      .strictObject({
        otlpEndpoint: URL_VALUE.optional(),
        serviceName: NON_EMPTY.default("configurable-agent"),
        logLevel: LOG_LEVEL.default("info"),
      })
      .prefault({}),
    mcpServer: z.strictObject({ enabled: z.boolean().default(false) }).prefault({}),
    limits: z
      .strictObject({
        maxRequestBytes: POSITIVE.default(1048576),
        requestTimeoutMs: POSITIVE.default(120000),
        maxConcurrentRuns: POSITIVE.default(8),
        shutdownGraceMs: NON_NEGATIVE.default(20000),
      })
      .prefault({}),
  });
}

/** Resolved configuration: every secret is a non-empty string. */
export const ConfigSchema = buildConfigSchema(z.string().min(1));

/** The validated, resolved configuration object. */
export type Config = z.output<typeof ConfigSchema>;

/** File-format schema, where secrets are references. Used for JSON Schema export. */
const FileConfigSchema = buildConfigSchema(SecretRefSchema);

/**
 * Returns a JSON Schema (draft 2020-12) describing the configuration FILE format.
 *
 * @returns the JSON Schema object, suitable for writing to a `.schema.json` file
 */
export function configJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(FileConfigSchema, { io: "input" }) as Record<string, unknown>;
}

/**
 * Top-level or nested keys that can be applied without a restart. Any changed
 * key not covered by one of these prefixes requires a restart.
 */
export const LIVE_RELOADABLE_KEYS: readonly string[] = [
  "skills",
  "rag.sources",
  "rag.chunking",
  "rag.ingest",
  "rag.topK",
  "limits",
  "agent.instructions",
  "telemetry.logLevel",
];

/** Result of comparing two configurations. Values are never included. */
export interface ConfigDiff {
  /** Dotted paths whose value differs. */
  changed: string[];
  /** The subset of `changed` that needs a restart. */
  structural: string[];
}

/**
 * Lists the dotted key paths that differ between two configurations and
 * separates those that need a restart from those that are live-reloadable.
 * Only key paths are returned, so secret values never leave this function.
 *
 * @param oldCfg the configuration currently in effect
 * @param newCfg the candidate configuration
 * @returns the changed paths and the structural subset
 */
export function diffConfig(oldCfg: Config, newCfg: Config): ConfigDiff {
  const before = leafValues(oldCfg);
  const after = leafValues(newCfg);
  const paths = new Set([...before.keys(), ...after.keys()]);
  const changed = [...paths]
    .filter((path) => JSON.stringify(before.get(path)) !== JSON.stringify(after.get(path)))
    .sort();
  const structural = changed.filter((path) => !isLiveReloadable(path));
  return { changed, structural };
}

/**
 * Tells whether a dotted path falls under a live-reloadable key.
 *
 * @param path dotted key path, for example `rag.topK`
 * @returns true when the path can be applied without a restart
 */
function isLiveReloadable(path: string): boolean {
  return LIVE_RELOADABLE_KEYS.some((key) => path === key || path.startsWith(`${key}.`));
}

/**
 * Flattens a value into dotted leaf paths. Arrays and scalars are leaves.
 *
 * @param value the value to flatten
 * @param prefix path of `value`, empty at the root
 * @param out accumulator
 * @returns map of dotted path to leaf value
 */
export function leafValues(value: unknown, prefix = "", out = new Map<string, unknown>()) {
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (child !== undefined) {
        leafValues(child, prefix === "" ? key : `${prefix}.${key}`, out);
      }
    }
  } else if (prefix !== "") {
    out.set(prefix, value);
  }
  return out;
}

/**
 * Tells whether a value is a non-null object that is not an array.
 *
 * @param value any value
 * @returns true for plain objects
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
