/** Replacement shown in place of any secret. */
export const MASK = "***";

/** Query parameter names whose values are treated as secrets. */
const SECRET_PARAM = /token|key|password|secret|auth|signature|sig$/i;

/** Finds `scheme://...` runs of URL characters inside free text. */
const URL_IN_TEXT = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*/gi;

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
 * @param text any text
 * @returns the text with each embedded URL masked
 */
export function maskUrlsInText(text: string): string {
  return text.replace(URL_IN_TEXT, (match) => maskUrl(match));
}
