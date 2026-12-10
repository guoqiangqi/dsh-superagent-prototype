/**
 * OWNERS & MAINTAINERS hierarchical parser and nearest-ancestor resolver.
 * Compatible with AtomGit/Gitee/GitCode YAML-style `OWNERS` (`approvers`, `reviewers`, `maintainers`, `committers`, `owners`, `gitcode_id`/`github_id`/`gitee_id`),
 * Markdown/bullet `@login` `MAINTAINERS`, and structured `## Modules` pipe format (`- mod | @a, @b | paths: ... | labels: ...`).
 */
import type { ParsedModuleEntry } from '../types/index.ts'

const LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/
const SECTION_KEY = /^(approvers|reviewers|maintainers|committers|owners|agents)\s*:\s*(.*)$/i
const ID_FIELD_PATTERN = /^(?:-\s*)?(?:gitcode_id|github_id|gitee_id|atomgit_id|login|id)\s*:\s*(.+)$/i
const EMAIL_PATTERN = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/

function uniqueOrdered(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    const lower = item.toLowerCase()
    if (!seen.has(lower)) {
      seen.add(lower)
      out.push(item)
    }
  }
  return out
}

function isLikelyEmailAddress(text: string): boolean {
  const cleaned = text.trim().replace(/^<|>$/g, '')
  return EMAIL_PATTERN.test(cleaned)
}

/** Extracts all valid `@login` handles from a string while ignoring email addresses like `user@example.com`. */
function extractMentionLogins(raw: string): string[] {
  const logins: string[] = []
  // Match `@handle` only when preceded by start-of-string or non-identifier/email character
  const re = /(?:^|[\s,;|(\[])@([A-Za-z0-9][A-Za-z0-9._-]{0,62}[A-Za-z0-9]|[A-Za-z0-9])(?=$|[\s,;|)\]])/g
  let match: RegExpExecArray | null
  while ((match = re.exec(raw)) !== null) {
    const candidate = match[1]!
    if (LOGIN_PATTERN.test(candidate)) {
      logins.push(candidate)
    }
  }
  return logins
}

function extractLogin(rawToken: string): string | undefined {
  const cleaned = rawToken.trim().replace(/^[-*]\s+/, '').replace(/^["']|["']$/g, '').trim()
  if (!cleaned) return undefined
  if (isLikelyEmailAddress(cleaned)) return undefined

  const mentions = extractMentionLogins(cleaned)
  if (mentions.length > 0) return mentions[0]

  // Strip trailing email in angle brackets like `alice <alice@example.com>`
  const withoutEmail = cleaned.replace(/<[^>\s]+@[^>\s]+>/g, '').trim()
  const firstToken = (withoutEmail.split(/\s+/)[0] ?? '').replace(/[<>,"']/g, '')
  if (!firstToken || isLikelyEmailAddress(firstToken) || firstToken.includes('@')) return undefined
  return LOGIN_PATTERN.test(firstToken) ? firstToken : undefined
}

export interface ParsedOwnershipDocument {
  readonly rootOwners: readonly string[]
  readonly modules: readonly ParsedModuleEntry[]
}

/**
 * Parses a full MAINTAINERS or OWNERS document, extracting both top-level/root owners
 * and structured `## Modules` pipe entries (`- mod | @a, @b | paths: src/a/** | labels: area/a`).
 */
export function parseOwnershipDocument(
  content: string,
  source: 'maintainers' | 'owners' = 'owners',
): ParsedOwnershipDocument {
  const people: string[] = []
  const modules: ParsedModuleEntry[] = []
  let mode: 'people' | 'agents' | 'modules' | 'default' = 'default'

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue

    if (line.startsWith('#')) {
      const heading = line.replace(/^#+\s*/, '').trim().toLowerCase()
      if (heading === 'modules' || heading === 'module owners' || heading === 'sigs' || heading === '模块') {
        mode = 'modules'
      } else if (heading === 'agents' || heading === 'bots') {
        mode = 'agents'
      } else if (heading) {
        mode = 'default'
      }
      continue
    }

    // Structured module pipe row: `- moduleName | @alice, @bob | paths: src/a/**, src/b/** | labels: area/a`
    if (line.includes('|') && (mode === 'modules' || /^[-*]\s+/.test(line))) {
      const stripped = line.replace(/^[-*]\s+/, '')
      const parts = stripped.split('|').map(p => p.trim())
      if (parts.length >= 2) {
        const modName = parts[0]!
        const ownersPart = parts[1]!
        const parsedOwners: string[] = []
        for (const chunk of ownersPart.split(',')) {
          const mLogins = extractMentionLogins(chunk)
          if (mLogins.length > 0) {
            parsedOwners.push(...mLogins)
          } else {
            const single = extractLogin(chunk)
            if (single) parsedOwners.push(single)
          }
        }
        const paths: string[] = []
        const labels: string[] = []
        for (const extra of parts.slice(2)) {
          const pathsMatch = /^paths?\s*:\s*(.+)$/i.exec(extra)
          if (pathsMatch) {
            paths.push(...pathsMatch[1]!.split(',').map(s => s.trim()).filter(Boolean))
            continue
          }
          const labelsMatch = /^labels?\s*:\s*(.+)$/i.exec(extra)
          if (labelsMatch) {
            labels.push(...labelsMatch[1]!.split(',').map(s => s.trim()).filter(Boolean))
            continue
          }
        }
        const uniqOwners = uniqueOrdered(parsedOwners)
        if (modName && uniqOwners.length > 0) {
          modules.push(Object.freeze({
            name: modName,
            owners: Object.freeze(uniqOwners),
            paths: Object.freeze(paths),
            labels: Object.freeze(labels),
            source,
          }))
          people.push(...uniqOwners)
          continue
        }
      }
    }

    const keyMatch = SECTION_KEY.exec(line)
    if (keyMatch) {
      const keyName = keyMatch[1]!.toLowerCase()
      mode = keyName === 'agents' ? 'agents' : 'people'
      const inlineRest = keyMatch[2]?.trim()
      if (mode === 'people' && inlineRest) {
        const stripped = inlineRest.replace(/^\[|\]$/g, '')
        for (const part of stripped.split(',')) {
          const login = extractLogin(part)
          if (login) people.push(login)
        }
      }
      continue
    }

    if (mode === 'agents') continue

    // Support YAML object entries like `- gitcode_id: Alice` or `github_id: bob`
    const idFieldMatch = ID_FIELD_PATTERN.exec(line)
    if (idFieldMatch) {
      const login = extractLogin(idFieldMatch[1]!)
      if (login) people.push(login)
      continue
    }

    // Extract all `@mentions` first if present on a bullet/prose line
    const mentions = extractMentionLogins(line)
    if (mentions.length > 0) {
      people.push(...mentions)
      continue
    }

    const login = extractLogin(line)
    if (login && (mode === 'people' || line.startsWith('-') || line.startsWith('*') || LOGIN_PATTERN.test(line))) {
      people.push(login)
    }
  }

  return Object.freeze({
    rootOwners: Object.freeze(uniqueOrdered(people)),
    modules: Object.freeze(modules),
  })
}

/** Parses ordered human owner logins from an OWNERS or MAINTAINERS file content (ignoring `agents:` lists). */
export function parseOwnersContent(content: string): readonly string[] {
  return parseOwnershipDocument(content, 'owners').rootOwners
}

function normalizeDir(dir: string): string {
  return dir.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

/**
 * Builds a directory -> owners map from raw repository ownership files.
 * @param rawFiles Map from repo-relative file path (e.g. `"OWNERS"`, `"ops/transformer/OWNERS"`) to file text.
 * @param allowedFileNames Configured file basenames in priority order (e.g. `["OWNERS", "MAINTAINERS"]`).
 */
export function buildOwnersMap(
  rawFiles: ReadonlyMap<string, string> | Readonly<Record<string, string>> | undefined,
  allowedFileNames: readonly string[],
): ReadonlyMap<string, readonly string[]> {
  const result = new Map<string, readonly string[]>()
  if (!rawFiles) return result

  const entries: [string, string][] = rawFiles instanceof Map
    ? [...rawFiles.entries()]
    : Object.entries(rawFiles)

  const allowedSet = new Map(allowedFileNames.map((name, idx) => [name, idx]))
  // Also allow matching by exact relative path if caller configured e.g. `.github/MAINTAINERS`
  const allowedByFullPath = new Map(allowedFileNames.map((name, idx) => [normalizeDir(name), idx]))
  // Group candidate files by directory, ordered by allowedFileNames priority
  const byDir = new Map<string, { priority: number; logins: readonly string[] }[]>()

  for (const [rawPath, text] of entries) {
    const normalized = normalizeDir(rawPath)
    if (!normalized) continue
    const slashIdx = normalized.lastIndexOf('/')
    const dir = slashIdx === -1 ? '' : normalized.slice(0, slashIdx)
    const baseName = slashIdx === -1 ? normalized : normalized.slice(slashIdx + 1)

    const exactPriority = allowedByFullPath.get(normalized)
    const basePriority = allowedSet.get(baseName)
    const priority = exactPriority ?? basePriority
    if (priority === undefined) continue

    const targetDir = exactPriority !== undefined && normalized.includes('/') ? '' : dir
    const logins = parseOwnersContent(text)
    if (!logins.length) continue
    const bucket = byDir.get(targetDir) ?? []
    bucket.push({ priority, logins })
    byDir.set(targetDir, bucket)
  }

  for (const [dir, items] of byDir.entries()) {
    items.sort((a, b) => a.priority - b.priority)
    const merged = uniqueOrdered(items.flatMap(item => item.logins))
    if (merged.length) {
      result.set(dir, Object.freeze(merged))
    }
  }

  return result
}

/** Finds nearest-ancestor owners for a single file path (`""` is repo root). */
export function resolveOwnersForFile(
  filePath: string,
  ownersMap: ReadonlyMap<string, readonly string[]>,
): { readonly owners: readonly string[]; readonly matchedDir?: string } {
  const normalized = normalizeDir(filePath)
  const parts = normalized ? normalized.split('/').slice(0, -1) : []
  for (let depth = parts.length; depth >= 0; depth--) {
    const candidateDir = parts.slice(0, depth).join('/')
    const found = ownersMap.get(candidateDir)
    if (found && found.length > 0) {
      return { owners: found, matchedDir: candidateDir }
    }
  }
  return { owners: [] }
}

/**
 * Resolves union of nearest-ancestor owners across a set of changed paths.
 * When `changedPaths` is empty (e.g. an Issue without file paths), checks root directory `""`.
 */
export function resolveOwnersForPaths(
  changedPaths: readonly string[],
  ownersMap: ReadonlyMap<string, readonly string[]>,
): { readonly owners: readonly string[]; readonly allCoveredByOwnersFile: boolean } {
  if (changedPaths.length === 0) {
    const rootOwners = ownersMap.get('') ?? []
    return { owners: rootOwners, allCoveredByOwnersFile: rootOwners.length > 0 }
  }
  const collected: string[] = []
  let allCovered = true
  for (const path of changedPaths) {
    const res = resolveOwnersForFile(path, ownersMap)
    if (res.owners.length === 0) {
      allCovered = false
    } else {
      collected.push(...res.owners)
    }
  }
  return {
    owners: uniqueOrdered(collected),
    allCoveredByOwnersFile: allCovered && collected.length > 0,
  }
}
