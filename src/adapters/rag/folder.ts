import type { Dirent } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Logger, RagDocument, RagSource } from "../../core/ports.js";
import { StartupError } from "../../core/resilience.js";
import { globToRegExp } from "./glob.js";

/** Glob used when the source does not configure one. */
const DEFAULT_GLOB = "**/*.{md,txt}";

/** Largest file loaded when the source does not configure a cap: 5 MiB. */
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;

/** Options for {@link FolderSource}. */
export interface FolderSourceOptions {
  /** Source id from `rag.sources[].id`. */
  id: string;
  /** Root directory from `rag.sources[].path`. */
  path: string;
  /** Glob over root-relative `/` paths. Defaults to `**\/*.{md,txt}`. */
  glob?: string;
  /** Files larger than this are skipped and logged. Defaults to 5 MiB. */
  maxFileBytes?: number;
  /** Receives warnings about skipped files. */
  logger: Logger;
}

/** A file that passed the glob and size checks, before it becomes a document. */
interface Candidate {
  rel: string;
  abs: string;
}

/**
 * RAG source that reads text files from a directory tree.
 *
 * Hidden entries (names starting with `.`) are skipped. Symlinks are followed only when they
 * resolve inside the root; symlinked directories are not walked. Documents are yielded in
 * ascending order of their root-relative path.
 */
export class FolderSource implements RagSource {
  readonly id: string;
  readonly type = "folder";
  private readonly root: string;
  private readonly matcher: RegExp;
  private readonly maxFileBytes: number;
  private readonly logger: Logger;

  /**
   * @param opts Source options.
   * @throws RangeError when `maxFileBytes` is not a positive integer or the glob is invalid.
   */
  constructor(opts: FolderSourceOptions) {
    const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    if (!Number.isInteger(maxFileBytes) || maxFileBytes < 1) {
      throw new RangeError(`maxFileBytes must be a positive integer, got ${maxFileBytes}`);
    }
    this.id = opts.id;
    this.root = resolve(opts.path);
    this.matcher = globToRegExp(opts.glob ?? DEFAULT_GLOB);
    this.maxFileBytes = maxFileBytes;
    this.logger = opts.logger.child({ component: "rag-folder", sourceId: opts.id });
  }

  /**
   * Confirms the root exists, is a directory and can be read.
   * @throws StartupError with setting `rag.sources[<id>].path` otherwise.
   */
  async check(): Promise<void> {
    try {
      const info = await stat(this.root);
      if (!info.isDirectory()) {
        throw new Error(`${this.root} is not a directory`);
      }
      await readdir(this.root);
    } catch (err) {
      throw new StartupError("rag-sources", `rag.sources[${this.id}].path`, err);
    }
  }

  /**
   * Walks the root and yields one document per matching file in path order.
   * @throws Error when the root or a directory inside it cannot be read.
   */
  async *list(): AsyncIterable<RagDocument> {
    const realRoot = await realpath(this.root);
    const candidates = await this.collect(this.root, realRoot);
    candidates.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    for (const candidate of candidates) {
      yield this.document(candidate.abs, realRoot);
    }
  }

  private async collect(dir: string, realRoot: string): Promise<Candidate[]> {
    const found: Candidate[] = [];
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) {
        continue;
      }
      const abs = join(dir, entry.name);
      const kind = await this.kindOf(entry, abs, realRoot);
      if (kind === "dir") {
        found.push(...(await this.collect(abs, realRoot)));
      } else if (kind === "file") {
        const candidate = await this.candidate(abs);
        if (candidate !== undefined) {
          found.push(candidate);
        }
      }
    }
    return found;
  }

  /** Classifies an entry as a file or directory to descend into, or undefined to skip it. */
  private async kindOf(
    entry: Dirent,
    abs: string,
    realRoot: string,
  ): Promise<"file" | "dir" | undefined> {
    if (entry.isDirectory()) {
      return "dir";
    }
    if (!entry.isSymbolicLink()) {
      return entry.isFile() ? "file" : undefined;
    }
    return this.symlinkKind(abs, realRoot);
  }

  /** Resolves a symlink and returns its kind when it stays inside the root. */
  private async symlinkKind(abs: string, realRoot: string): Promise<"file" | undefined> {
    let target: string;
    try {
      target = await realpath(abs);
    } catch (err) {
      this.logger.warn("rag file skipped: symlink cannot be resolved", {
        uri: fileUri(abs),
        error: describe(err),
      });
      return undefined;
    }
    if (!isInside(target, realRoot)) {
      this.logger.warn("rag file skipped: symlink points outside the source root", {
        uri: fileUri(abs),
      });
      return undefined;
    }
    const info = await stat(target);
    if (info.isDirectory()) {
      this.logger.debug("rag symlinked directory not followed", { uri: fileUri(abs) });
      return undefined;
    }
    return info.isFile() ? "file" : undefined;
  }

  /** Returns the candidate when the path matches the glob and fits the size cap. */
  private async candidate(abs: string): Promise<Candidate | undefined> {
    const rel = relative(this.root, abs).split(sep).join("/");
    if (!this.matcher.test(rel)) {
      return undefined;
    }
    const info = await stat(abs);
    if (info.size > this.maxFileBytes) {
      this.logger.warn("rag file skipped: exceeds size cap", {
        uri: fileUri(abs),
        bytes: info.size,
        maxFileBytes: this.maxFileBytes,
      });
      return undefined;
    }
    return { rel, abs };
  }

  private document(abs: string, realRoot: string): RagDocument {
    return {
      uri: fileUri(abs),
      load: async () => {
        const target = await realpath(abs);
        if (!isInside(target, realRoot)) {
          throw new Error(`${fileUri(abs)} now resolves outside the source root`);
        }
        return readFile(target, "utf8");
      },
    };
  }
}

/**
 * Builds the document uri for an absolute file path.
 * @param abs Absolute path.
 * @returns `file://` followed by the path.
 */
function fileUri(abs: string): string {
  return `file://${abs}`;
}

/**
 * Tells whether a resolved path lies inside a resolved root.
 * @param target Resolved path to test.
 * @param realRoot Resolved root directory.
 * @returns True when `target` is `realRoot` or below it.
 */
function isInside(target: string, realRoot: string): boolean {
  const rel = relative(realRoot, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
