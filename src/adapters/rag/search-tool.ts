/**
 * The `rag_search` agent tool. It queries the guarded vector index and returns matches as
 * plain data. Failures become error results for the model and degrade the `vectors`
 * capability; the tool itself never throws, so a broken knowledge base cannot block a request.
 */
import { z } from "zod";
import { maskUrlsInText } from "../../core/mask.js";
import type { AgentTool } from "../../core/ports.js";
import type { StatusRegistry } from "../../core/status.js";

/** Largest `top_k` the model may request. A safety limit on result size, not a tunable. */
const MAX_TOP_K = 50;

/** Capability updated by this tool when a query fails or succeeds. */
const CAPABILITY = "vectors";

/** The part of the guarded vector index the tool needs. */
export interface SearchIndex {
  /**
   * Returns the nearest chunks for the query text.
   * @param text query text
   * @param topK maximum number of matches
   */
  query(
    text: string,
    topK: number,
  ): Promise<Array<{ id: string; score: number; metadata: Record<string, unknown> }>>;
}

/** Options for {@link createRagSearchTool}. Getters are read on every call. */
export interface RagSearchToolOptions {
  /** Returns the index, or undefined when embeddings are not available. */
  index: () => SearchIndex | undefined;
  /** Returns the default number of matches (`rag.topK`). */
  topK: () => number;
  /** Registry whose `vectors` capability is degraded or recovered by query outcomes. */
  status: StatusRegistry;
}

/** Arguments the model may supply. */
const ArgsSchema = z.object({
  query: z.string().trim().min(1),
  top_k: z.int().min(1).max(MAX_TOP_K).optional(),
});

/**
 * Creates the `rag_search` tool.
 *
 * @param opts index, default topK and status registry
 * @returns the tool; its results are `[{ text, uri, score }]` or `{ error }`
 */
export function createRagSearchTool(opts: RagSearchToolOptions): AgentTool {
  return {
    name: "rag_search",
    description:
      "Search the knowledge base for passages relevant to a question. Returns text, uri and score for each match.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to search for." },
        top_k: { type: "integer", minimum: 1, maximum: MAX_TOP_K },
      },
      required: ["query"],
      additionalProperties: false,
    },
    sideEffects: false,
    source: "rag",
    execute: (args: unknown) => search(opts, args),
  };
}

/**
 * Runs one search and converts every outcome into a result value.
 *
 * @param opts tool options
 * @param args raw arguments from the model
 * @returns matches, or an error object for the model
 */
async function search(opts: RagSearchToolOptions, args: unknown): Promise<unknown> {
  const parsed = ArgsSchema.safeParse(args);
  if (!parsed.success) {
    return { error: `invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}` };
  }
  const index = opts.index();
  if (index === undefined) {
    return { error: "knowledge base unavailable: embeddings are not available" };
  }
  try {
    const matches = await index.query(parsed.data.query, parsed.data.top_k ?? opts.topK());
    opts.status.recover(CAPABILITY);
    return matches.map((match) => ({
      text: String(match.metadata.text ?? ""),
      uri: String(match.metadata.uri ?? ""),
      score: match.score,
    }));
  } catch (err) {
    const reason = maskUrlsInText(err instanceof Error ? err.message : String(err));
    opts.status.degrade(CAPABILITY, `query failed: ${reason}`);
    return { error: `knowledge base unavailable: ${reason}` };
  }
}
