/**
 * Compiles a path glob into an anchored regular expression over `/`-separated relative paths.
 *
 * Supported: `**` (any depth when followed by `/`, otherwise any characters), `*` (no `/`),
 * `?` (one character but not `/`), and `{a,b}` alternation without nesting. Every other
 * character, including `[`, matches literally.
 *
 * @param glob Glob pattern.
 * @returns A RegExp that matches the whole path.
 * @throws RangeError when a `{` has no closing `}`.
 */
export function globToRegExp(glob: string): RegExp {
  let source = "";
  let braceDepth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i);
    if (c === "*") {
      if (glob.startsWith("**/", i)) {
        source += "(?:.*/)?";
        i += 2;
      } else if (glob.charAt(i + 1) === "*") {
        source += ".*";
        i += 1;
      } else {
        source += "[^/]*";
      }
    } else if (c === "?") {
      source += "[^/]";
    } else if (c === "{") {
      source += "(?:";
      braceDepth++;
    } else if (c === "}" && braceDepth > 0) {
      source += ")";
      braceDepth--;
    } else if (c === "," && braceDepth > 0) {
      source += "|";
    } else {
      source += c.replace(/[.+^${}()|[\]\\/]/g, "\\$&");
    }
  }
  if (braceDepth > 0) {
    throw new RangeError(`unbalanced "{" in glob "${glob}"`);
  }
  return new RegExp(`^${source}$`);
}
