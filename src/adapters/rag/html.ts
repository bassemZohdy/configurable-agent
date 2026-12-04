/** Named entities decoded by {@link stripHtml}. */
const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

const ENTITY_PATTERN = /&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi;

/**
 * Converts an HTML document to plain text without a parser. Comments, `<script>` and
 * `<style>` blocks (including unclosed ones) are dropped, remaining tags become spaces, the
 * common named entities and numeric character references are decoded in a single pass, and
 * runs of whitespace collapse to one space. The output is deterministic.
 *
 * @param html HTML source.
 * @returns Plain text with surrounding whitespace removed.
 */
export function stripHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(ENTITY_PATTERN, decodeEntity)
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Decodes one entity match. Unknown or invalid entities are returned unchanged.
 * @param match Full matched text, such as `&amp;`.
 * @param body Text between `&` and `;`.
 * @returns The decoded character, or the original match.
 */
function decodeEntity(match: string, body: string): string {
  if (body.startsWith("#x") || body.startsWith("#X")) {
    return codePoint(Number.parseInt(body.slice(2), 16), match);
  }
  if (body.startsWith("#")) {
    return codePoint(Number.parseInt(body.slice(1), 10), match);
  }
  return NAMED_ENTITIES.get(body.toLowerCase()) ?? match;
}

function codePoint(code: number, fallback: string): string {
  const valid = Number.isInteger(code) && code >= 0 && code <= 0x10ffff;
  const isSurrogate = code >= 0xd800 && code <= 0xdfff;
  return valid && !isSurrogate ? String.fromCodePoint(code) : fallback;
}
