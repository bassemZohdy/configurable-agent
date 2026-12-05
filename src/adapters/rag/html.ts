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

/** Closing tags of raw-text elements. Searched forward from a position with `lastIndex`. */
const CLOSE_SCRIPT = /<\/script\s*>/gi;
const CLOSE_STYLE = /<\/style\s*>/gi;

/** Opening tag of a raw-text element, anchored at the position being examined. */
const RAW_OPEN = /<(script|style)(?!\w)[^>]*>/iy;

/**
 * Converts an HTML document to plain text without a parser. Comments, `<script>` and
 * `<style>` blocks (including unclosed ones) are dropped, remaining tags become spaces, the
 * common named entities and numeric character references are decoded in a single pass, and
 * runs of whitespace collapse to one space. The output is deterministic. Every scan moves
 * forward and never revisits input, so the running time is linear in the input length.
 *
 * @param html HTML source.
 * @returns Plain text with surrounding whitespace removed.
 */
export function stripHtml(html: string): string {
  return collectText(html).replace(ENTITY_PATTERN, decodeEntity).replace(/\s+/g, " ").trim();
}

/**
 * Copies the text outside markup, replacing each markup span with one space.
 * @param html HTML source.
 * @returns The text with every markup span replaced by a space.
 */
function collectText(html: string): string {
  const parts: string[] = [];
  // Index of the last ">". A "<" after it cannot close a tag, so it is text without a scan.
  const lastGt = html.lastIndexOf(">");
  let textStart = 0;
  let lt = html.indexOf("<");
  while (lt !== -1) {
    const end = markupEnd(html, lt, lastGt);
    if (end === -1) {
      lt = html.indexOf("<", lt + 1);
      continue;
    }
    parts.push(html.slice(textStart, lt), " ");
    textStart = end;
    lt = html.indexOf("<", end);
  }
  parts.push(html.slice(textStart));
  return parts.join("");
}

/**
 * Finds where the markup starting at `lt` ends.
 * @param html HTML source.
 * @param lt Index of a `<` character.
 * @param lastGt Index of the last `>` in `html`, or -1 when there is none.
 * @returns The index just after the markup, or -1 when the `<` is plain text.
 */
function markupEnd(html: string, lt: number, lastGt: number): number {
  if (html.startsWith("<!--", lt)) {
    const close = html.indexOf("-->", lt + 4);
    return close === -1 ? html.length : close + 3;
  }
  if (lt > lastGt) {
    return -1;
  }
  RAW_OPEN.lastIndex = lt;
  const raw = RAW_OPEN.exec(html);
  if (raw !== null) {
    return rawTextEnd(html, lt + raw[0].length, raw[1]?.toLowerCase() === "script");
  }
  return html.indexOf(">", lt + 1) + 1;
}

/**
 * Finds the end of a raw-text element body.
 * @param html HTML source.
 * @param from Index just after the opening tag.
 * @param isScript True for `<script>`, false for `<style>`.
 * @returns The index just after the closing tag, or the input length when it is unclosed.
 */
function rawTextEnd(html: string, from: number, isScript: boolean): number {
  const close = isScript ? CLOSE_SCRIPT : CLOSE_STYLE;
  close.lastIndex = from;
  const match = close.exec(html);
  return match === null ? html.length : match.index + match[0].length;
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
