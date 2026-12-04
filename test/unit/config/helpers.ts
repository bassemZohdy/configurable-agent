/**
 * Shared test helpers for the configuration module.
 */

/**
 * Builds an injected file reader backed by an in-memory map.
 *
 * @param files map of absolute path to file contents
 * @returns a reader that throws an ENOENT-style error for unknown paths
 */
export function fakeReadFile(files: Record<string, string>): (path: string) => string {
  return (path: string): string => {
    const content = files[path];
    if (content === undefined) {
      throw new Error(`ENOENT: no such file '${path}'`);
    }
    return content;
  };
}

/** Environment that disables auth so a load succeeds without a token. */
export const AUTH_OFF = { AUTH_DISABLED: "true" } as const;
