import type { Config } from "../../config/schema.js";
import type { Logger, RagSource } from "../../core/ports.js";
import { FolderSource } from "./folder.js";
import { UrlSource } from "./url.js";

/** One entry of `rag.sources` from the validated configuration. */
export type RagSourceConfig = Config["rag"]["sources"][number];

/** Dependencies shared by every source created from configuration. */
export interface RagSourceDeps {
  /** Logger for skipped files and other source-level warnings. */
  logger: Logger;
  /** Fetch implementation for URL sources. Defaults to the global `fetch`. */
  fetch?: UrlSourceFetch;
  /** Size cap for folder files, in bytes. Defaults to 5 MiB. */
  maxFileBytes?: number;
}

/** Fetch signature accepted by URL sources. */
type UrlSourceFetch = NonNullable<ConstructorParameters<typeof UrlSource>[0]["fetch"]>;

/**
 * Builds one {@link RagSource} per configured entry, keeping the configured order.
 * @param configSources `rag.sources` from the validated configuration.
 * @param deps Shared dependencies.
 * @returns Sources ready for {@link checkRagSources} and the ingest job.
 */
export function createRagSources(
  configSources: readonly RagSourceConfig[],
  deps: RagSourceDeps,
): RagSource[] {
  return configSources.map((source) => createSource(source, deps));
}

/**
 * Runs every source's `check()` in order and fails on the first problem.
 * @param sources Sources to validate.
 * @throws StartupError for the first misconfigured source.
 */
export async function checkRagSources(sources: readonly RagSource[]): Promise<void> {
  for (const source of sources) {
    await source.check();
  }
}

function createSource(source: RagSourceConfig, deps: RagSourceDeps): RagSource {
  switch (source.type) {
    case "folder":
      return new FolderSource({
        id: source.id,
        path: source.path,
        glob: source.glob,
        maxFileBytes: deps.maxFileBytes,
        logger: deps.logger,
      });
    case "url":
      return new UrlSource({ id: source.id, url: source.url, fetch: deps.fetch });
  }
}
