// Minimal glob matching for repo-relative paths: `**`, `*`, `?`. `**/X` also matches `X` at the root.
// Kept here (not Bun.Glob) so analyzers stay portable.

const cache = new Map<string, RegExp>();

export function globToRegExp(glob: string): RegExp {
  const cached = cache.get(glob);
  if (cached) return cached;
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const slashAfter = glob[i + 2] === "/";
        re += slashAfter ? "(?:.*/)?" : ".*";
        i += slashAfter ? 2 : 1;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  const result = new RegExp(`^${re}$`);
  cache.set(glob, result);
  return result;
}

export function matchGlob(glob: string, path: string): boolean {
  return globToRegExp(glob).test(path);
}
