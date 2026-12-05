/**
 * Rewrites `?` placeholders to PostgreSQL `$1..$n` form. A `?` inside a
 * single-quoted string literal or a double-quoted identifier is left as-is.
 * Comments and PostgreSQL escape strings (`E'...'`) are not parsed, so SQL
 * written for this port must not put `?` in comments.
 *
 * @param sql SQL text using `?` placeholders
 * @returns the same SQL with `$n` placeholders, numbered from 1 in order
 */
export function toPostgresPlaceholders(sql: string): string {
  let out = "";
  let index = 0;
  let placeholder = 0;
  while (index < sql.length) {
    const ch = sql.charAt(index);
    if (ch === "'" || ch === '"') {
      const end = quotedEnd(sql, index, ch);
      out += sql.slice(index, end);
      index = end;
    } else if (ch === "?") {
      placeholder += 1;
      out += `$${placeholder}`;
      index += 1;
    } else {
      out += ch;
      index += 1;
    }
  }
  return out;
}

/**
 * Finds the index just past the closing quote of a literal or identifier.
 * A doubled quote inside the literal is an escaped quote, not the end.
 *
 * @param sql SQL text
 * @param start index of the opening quote
 * @param quote the quote character
 * @returns index after the closing quote, or the text length when unterminated
 */
function quotedEnd(sql: string, start: number, quote: string): number {
  let index = start + 1;
  while (index < sql.length) {
    if (sql.charAt(index) === quote) {
      if (sql.charAt(index + 1) === quote) {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }
  return sql.length;
}
