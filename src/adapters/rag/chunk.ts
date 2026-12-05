/** Size and overlap of the chunks produced by {@link chunkText}, in UTF-16 code units. */
export interface ChunkOptions {
  /** Maximum chunk length. Must be an integer of at least 1. */
  size: number;
  /** Characters repeated at the start of each chunk from the end of the previous one. Must be an integer in [0, size). */
  overlap: number;
}

/**
 * Separators tried in order, coarsest first. Each pattern splits after the separator so the
 * separator stays with the text before it and joining the pieces restores the input.
 */
const SEPARATORS: readonly RegExp[] = [/(?<=\n\n)/, /(?<=\n)/, /(?<=[.!?]\s)/, /(?<=\s)/];

/**
 * Splits text into chunks of at most `size` characters with `overlap` characters carried
 * between consecutive chunks. Uses a recursive character splitter: paragraph breaks, then line
 * breaks, then sentence ends, then spaces, then a hard cut. Chunks are trimmed and empty
 * chunks are dropped. The output depends only on the input.
 *
 * Pieces are capped at `size - overlap` so that carried characters and the next piece always
 * fit in `size`.
 *
 * @param text Text to split.
 * @param options Chunk size and overlap.
 * @returns Trimmed, non-empty chunks in document order; empty when the text is blank.
 * @throws RangeError when `size` is not an integer of at least 1, or `overlap` is not an
 *   integer in [0, size).
 */
export function chunkText(text: string, options: ChunkOptions): string[] {
  validateOptions(options);
  const { size, overlap } = options;
  const pieces = splitPieces(text, size - overlap, 0);
  return mergePieces(pieces, size, overlap);
}

function validateOptions({ size, overlap }: ChunkOptions): void {
  if (!Number.isInteger(size) || size < 1) {
    throw new RangeError(`chunk size must be an integer >= 1, got ${size}`);
  }
  if (!Number.isInteger(overlap) || overlap < 0 || overlap >= size) {
    throw new RangeError(`chunk overlap must be an integer in [0, size), got ${overlap}`);
  }
}

/** Splits text into pieces of at most `unit` characters, trying separators from `level` on. */
function splitPieces(text: string, unit: number, level: number): string[] {
  if (text.length <= unit) {
    return [text];
  }
  const separator = SEPARATORS[level];
  if (separator === undefined) {
    return hardCut(text, unit);
  }
  const parts = text.split(separator).filter((part) => part.length > 0);
  if (parts.length <= 1) {
    return splitPieces(text, unit, level + 1);
  }
  return parts.flatMap((part) => splitPieces(part, unit, level + 1));
}

/** Cuts text into slices of `unit` characters without splitting a surrogate pair. */
function hardCut(text: string, unit: number): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + unit, text.length);
    if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) {
      end = end - 1 > start ? end - 1 : end + 1;
    }
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
}

/** Greedily packs pieces into chunks of at most `size`, carrying `overlap` characters forward. */
function mergePieces(pieces: string[], size: number, overlap: number): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const piece of pieces) {
    if (current.length + piece.length <= size) {
      current += piece;
      continue;
    }
    emit(chunks, current);
    current = tail(current, overlap) + piece;
  }
  emit(chunks, current);
  return chunks;
}

function emit(chunks: string[], raw: string): void {
  const trimmed = raw.trim();
  if (trimmed.length > 0) {
    chunks.push(trimmed);
  }
}

/** Returns the last `count` characters of `text`, or all of it when shorter. */
function tail(text: string, count: number): string {
  return text.slice(Math.max(0, text.length - count));
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
