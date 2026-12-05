/**
 * Shared batching and response validation for embedders. Keeps the rules about
 * batch sizes and vector shape in one place so every embedder enforces them alike.
 */

/** Raised when an embedding backend returns vectors that do not match the request. */
export class EmbeddingResponseError extends Error {
  /**
   * @param message what was wrong with the response, without any secret values
   */
  constructor(message: string) {
    super(`embedding response invalid: ${message}`);
    this.name = "EmbeddingResponseError";
  }
}

/**
 * Checks that a backend returned one vector per input, that every vector has the
 * same length, and that the length equals `expectedDimension` when it is known.
 *
 * @param vectors the vectors returned for one batch
 * @param expectedCount number of inputs sent in that batch
 * @param expectedDimension required vector length, or undefined to accept the first vector's length
 * @returns the validated vectors
 * @throws EmbeddingResponseError when the count, shape or length is wrong
 */
export function validateVectors(
  vectors: readonly number[][],
  expectedCount: number,
  expectedDimension?: number,
): number[][] {
  if (vectors.length !== expectedCount) {
    throw new EmbeddingResponseError(`expected ${expectedCount} vectors, got ${vectors.length}`);
  }
  const dimension = expectedDimension ?? vectors[0]?.length ?? 0;
  if (dimension === 0) {
    throw new EmbeddingResponseError("vectors are empty");
  }
  vectors.forEach((vector, index) => {
    if (!Array.isArray(vector) || vector.length !== dimension) {
      const actual = Array.isArray(vector) ? vector.length : typeof vector;
      throw new EmbeddingResponseError(
        `vector ${index} has length ${actual}, expected ${dimension}`,
      );
    }
    if (!vector.every((value) => Number.isFinite(value))) {
      throw new EmbeddingResponseError(`vector ${index} contains non-finite values`);
    }
  });
  return vectors.map((vector) => [...vector]);
}

/**
 * Embeds texts in fixed-size batches, in input order, validating each batch.
 *
 * @param texts the inputs; an empty list returns an empty list without calling the backend
 * @param batchSize maximum inputs per backend call; must be a positive integer
 * @param embedBatch performs one backend call for at most `batchSize` texts
 * @param expectedDimension required vector length, when known
 * @returns one vector per input, in input order
 * @throws RangeError when `batchSize` is not a positive integer
 * @throws EmbeddingResponseError when a batch response is invalid
 */
export async function embedInBatches(
  texts: readonly string[],
  batchSize: number,
  embedBatch: (batch: string[]) => Promise<number[][]>,
  expectedDimension?: number,
): Promise<number[][]> {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError(`batchSize must be a positive integer, got ${batchSize}`);
  }
  const out: number[][] = [];
  let dimension = expectedDimension;
  for (let start = 0; start < texts.length; start += batchSize) {
    const batch = texts.slice(start, start + batchSize);
    const vectors = validateVectors(await embedBatch(batch), batch.length, dimension);
    dimension ??= vectors[0]?.length;
    out.push(...vectors);
  }
  return out;
}
