/** Replacement shown in place of any secret. */
export const MASK = "***";

/** Query parameter names whose values are treated as secrets. */
const SECRET_PARAM = /token|key|password|secret|auth|signature|sig$/i;

/** Finds the `scheme://` that starts a URL inside free text. */
const SCHEME_START = /[a-z][a-z0-9+.-]*:\/\//gi;

/** Characters that end a URL token in free text. */
const TOKEN_END = /[\s"'<>]/;

/**
 * Tells whether a URL carries a username or a password.
 *
 * @param value candidate URL
 * @returns true when the URL parses and has userinfo; false otherwise, including when it does not parse
 */
export function hasUserinfo(value: string): boolean {
  try {
    const url = new URL(value);
    return url.username !== "" || url.password !== "";
  } catch {
    return false;
  }
}

/**
 * Masks credentials in a URL: userinfo becomes `***`, and the values of
 * secret-looking query parameters become `***`. Scheme, host, port and path are kept.
 * Values that do not parse as URLs fail closed when they contain `@` or `://`;
 * other plain text (such as a file path) is returned unchanged. When the userinfo is
 * followed by an `@` in the path, query or fragment (a raw `/` in a password), only
 * the scheme is kept.
 *
 * @param value a URL, or any string that may contain one
 * @returns the masked value
 */
export function maskUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value.includes("@") || value.includes("://") ? MASK : value;
  }
  const userinfo = url.username !== "" || url.password !== "";
  if (userinfo && `${url.pathname}${url.search}${url.hash}`.includes("@")) {
    // A raw "/" in the password ends the authority early, so the rest of the
    // password sits in the path. Keep none of it.
    return `${url.protocol}//${MASK}`;
  }
  const secretParams = [...url.searchParams.keys()].some((name) => SECRET_PARAM.test(name));
  if (!userinfo && !secretParams) {
    return value;
  }
  if (userinfo) {
    url.username = MASK;
    url.password = "";
  }
  if (secretParams) {
    const params = new URLSearchParams();
    for (const [name, param] of url.searchParams) {
      params.append(name, SECRET_PARAM.test(name) ? MASK : param);
    }
    url.search = params.toString();
  }
  return url.toString();
}

/**
 * Applies {@link maskUrl} to every URL found inside a piece of free text, such as an
 * error message.
 *
 * Fails closed: when an `@` appears after a URL token, before the next `scheme://` or line
 * break, the text from the token start through the end of the last non-whitespace run that
 * holds that `@` becomes `<scheme>://***`. This catches a password split by a space or a
 * delimiter. It also masks prose such as `see https://x.com or mail bob@x.com`, by design.
 *
 * @param text any text
 * @returns the text with each embedded URL masked
 */
export function maskUrlsInText(text: string): string {
  let out = "";
  let pos = 0;
  for (;;) {
    SCHEME_START.lastIndex = pos;
    const found = SCHEME_START.exec(text);
    if (found === null) {
      break;
    }
    const start = found.index;
    const end = tokenEnd(text, start + found[0].length);
    const tail = suspiciousTailEnd(text, end);
    out += text.slice(pos, start);
    if (tail === undefined) {
      out += maskUrl(text.slice(start, end));
      pos = end;
    } else {
      out += `${found[0]}${MASK}`;
      pos = tail;
    }
  }
  return out + text.slice(pos);
}

/**
 * Finds the end of a URL token that starts before `from`.
 * @param text the text being scanned
 * @param from index just after the `://`
 * @returns the index of the first character that ends the token
 */
function tokenEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length && !TOKEN_END.test(text.charAt(end))) {
    end++;
  }
  return end;
}

/**
 * Finds the end of a suspicious span after a URL token: the last `@` before the next
 * scheme or line break, extended over the non-whitespace run that holds it.
 * @param text the text being scanned
 * @param from index where the token ended
 * @returns the end index, or undefined when no `@` follows the token in its span
 */
function suspiciousTailEnd(text: string, from: number): number | undefined {
  const limit = spanLimit(text, from);
  const at = text.lastIndexOf("@", limit - 1);
  if (at < from) {
    return undefined;
  }
  let end = at + 1;
  while (end < text.length && !/\s/.test(text.charAt(end))) {
    end++;
  }
  return end;
}

/**
 * Finds where the span after a URL token stops: the next scheme, or a line break.
 * @param text the text being scanned
 * @param from index where the token ended
 * @returns the index where the span ends
 */
function spanLimit(text: string, from: number): number {
  SCHEME_START.lastIndex = from;
  const next = SCHEME_START.exec(text);
  let limit = next === null ? text.length : next.index;
  const newline = text.indexOf("\n", from);
  if (newline !== -1 && newline < limit) {
    limit = newline;
  }
  return limit;
}
