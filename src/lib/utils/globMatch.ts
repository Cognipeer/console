/**
 * Glob matching with `*` as the only wildcard (any run of characters, including none),
 * anchored at both ends, case-sensitive: callers lower-case when they need to.
 *
 * Implemented with the iterative two-pointer scan instead of a generated regular
 * expression, so a pattern with many wildcards cannot cause exponential or
 * high-degree polynomial backtracking: the work is at most pattern length times value length.
 */
export function globMatch(pattern: string, value: string): boolean {
  let p = 0;
  let v = 0;
  let starP = -1;
  let starV = 0;

  while (v < value.length) {
    if (p < pattern.length && pattern[p] === '*') {
      starP = p;
      starV = v;
      p += 1;
    } else if (p < pattern.length && pattern[p] === value[v]) {
      p += 1;
      v += 1;
    } else if (starP !== -1) {
      starV += 1;
      v = starV;
      p = starP + 1;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p += 1;
  return p === pattern.length;
}
