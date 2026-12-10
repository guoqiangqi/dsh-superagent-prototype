// Deterministic zero-dependency path & branch glob matcher.
// Supports universal wildcard ("*"), recursive segments ("**"), single-segment wildcard, and "?".

function normalizeSlashes(input: string): string {
  return input.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
}

function escapeRegexChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch
}

function globToRegExp(rawPattern: string): RegExp {
  const pattern = normalizeSlashes(rawPattern)
  if (pattern === '*' || pattern === '**') {
    return /^.*$/
  }

  let regex = '^'
  let i = 0
  while (i < pattern.length) {
    if (pattern[i] === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        // `**/` matches zero or more directories (`""` or `"a/b/"`)
        regex += '(?:.+/)?'
        i += 3
        continue
      }
      if (i > 0 && pattern[i - 1] === '/') {
        // `/**` at end matches anything inside that directory
        regex += '.*'
        i += 2
        continue
      }
      regex += '.*'
      i += 2
      continue
    }
    if (pattern[i] === '*') {
      regex += '[^/]*'
      i += 1
      continue
    }
    if (pattern[i] === '?') {
      regex += '[^/]'
      i += 1
      continue
    }
    regex += escapeRegexChar(pattern[i]!)
    i += 1
  }
  regex += '$'
  return new RegExp(regex)
}

/** Matches a repository-relative file path against a single glob pattern. */
export function matchGlob(pattern: string, filePath: string): boolean {
  const normalizedPath = normalizeSlashes(filePath)
  if (!normalizedPath) return false
  return globToRegExp(pattern).test(normalizedPath)
}

/** True when `filePath` matches at least one pattern in `patterns`. */
export function matchesAnyGlob(patterns: readonly string[], filePath: string): boolean {
  return patterns.some(pattern => matchGlob(pattern, filePath))
}

/** True when `branchName` matches any branch pattern (exact name, `*`, `release/*`, etc.). */
export function matchesTargetBranch(branchPatterns: readonly string[], branchName: string): boolean {
  const normalized = normalizeSlashes(branchName)
  if (!normalized) return false
  return branchPatterns.some(pattern => globToRegExp(pattern).test(normalized))
}
