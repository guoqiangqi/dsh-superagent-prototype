/** OWNERS and MAINTAINERS matching: which changed files a review rule covers, and which review agents they name. */
import { isExternalRosterPath } from '../../hosting/roster.ts'

export type OwnershipKind = 'owners' | 'maintainers' | 'either'
export interface OwnershipFile {
  people: string[]
  /** Set only when the file has an `agents` key. An empty list names nobody. */
  agents?: string[]
}
export interface Coverage {
  covered: boolean
  people: string[]
  /** Unset when every covering file lets every enabled agent run. */
  agents?: string[]
}

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$/
const AGENT = /^[a-z][a-z0-9-]{0,40}$/
const KEY = /^(approvers|reviewers|maintainers|owners|committers|agents)\s*:\s*(.*)$/i
const SIG_ID_LINE = /^[-*]?\s*(?:gitcode_id|github_id|gitee_id)\s*:\s*["']?@?([A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9])?)["']?\s*$/i
const OTHER_YAML_KEY = /^[A-Za-z_][A-Za-z0-9_-]*\s*:/

/** Paths of `name` from the changed file's directory up to the repository root, nearest first. External repo specs (`owner/repo:path[@ref]`) apply globally as-is. */
export function ancestorFiles(file: string, name: string): string[] {
  if (isExternalRosterPath(name)) return [name]
  const dirs = file.split('/').slice(0, -1).filter(part => part && part !== '.' && part !== '..')
  const paths: string[] = []
  for (let i = dirs.length; i >= 0; i--) paths.push([...dirs.slice(0, i), name].join('/'))
  return paths
}

function unique(values: string[]): string[] {
  const seen = new Set<string>()
  return values.filter(value => !seen.has(value) && seen.add(value))
}

function loginOf(text: string): string | undefined {
  const mentioned = /(?:^|[^A-Za-z0-9._%+-])@([A-Za-z0-9_-]+)/.exec(text)?.[1]
  const word = (mentioned ?? text.replace(/^[-*]\s+/, '').split(/\s+/)[0] ?? '').replace(/[<>,"']/g, '')
  return LOGIN.test(word) ? word : undefined
}

/** Reads people and optional `agents` from an OWNERS, MAINTAINERS, or community SIG YAML document. Markdown `@login` lines count as people. */
export function parseOwnership(text: string): OwnershipFile {
  const people: string[] = []
  const agents: string[] = []
  let agentsKey = false
  let section: 'people' | 'agents' | 'modules' | 'skip' = 'skip'
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (/^#{1,6}\s+modules\b/i.test(line)) {
      section = 'modules'
      continue
    }
    if (section === 'modules' && /^#{1,6}\s+/.test(line)) {
      section = 'skip'
      continue
    }
    if (line.startsWith('#')) continue
    if (section === 'modules') {
      if (!line.startsWith('-') && !line.startsWith('*')) continue
      const [, ...rest] = line.replace(/^[-*]\s*/, '').split('|').map(part => part.trim())
      for (const part of rest) {
        if (/^(?:paths|labels)\s*:/i.test(part)) continue
        for (const token of part.split(/[,，\s]+/)) {
          const login = loginOf(token.trim())
          if (login) people.push(login)
        }
      }
      continue
    }
    const sigId = SIG_ID_LINE.exec(line)
    if (sigId?.[1]) {
      people.push(sigId[1])
      continue
    }
    const key = KEY.exec(line)
    if (key) {
      const name = key[1]!.toLowerCase()
      section = name === 'agents' ? 'agents' : 'people'
      if (name === 'agents') agentsKey = true
      const inline = key[2]?.trim()
      if (inline) collectInline(section, inline, people, agents)
      continue
    }
    if (section !== 'skip' && !line.startsWith('-') && !line.startsWith('*') && OTHER_YAML_KEY.test(line)) {
      // A non-roster YAML top-level/nested key (e.g. `name:`, `email:`, `repositories:`) ends the previous section.
      if (!/^\s+/.test(raw)) section = 'skip'
      continue
    }
    if (section === 'skip') {
      const mentions = [...line.matchAll(/(?:^|[^A-Za-z0-9._%+-])@([A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9])?)/g)].map(m => m[1]!)
      if (mentions.length) {
        people.push(...mentions)
        continue
      }
      const login = loginOf(line)
      if (login && (line.startsWith('-') || line.startsWith('*') || LOGIN.test(line))) people.push(login)
      continue
    }
    collect(section, line, people, agents)
  }
  return { people: unique(people), ...agentsKey ? { agents: unique(agents) } : {} }
}

function collectInline(section: 'people' | 'agents', text: string, people: string[], agents: string[]): void {
  const stripped = text.replace(/^\[/, '').replace(/\]$/, '').trim()
  if (!stripped) return
  for (const part of stripped.split(/[,，]/)) {
    const item = part.trim()
    if (item) collect(section, item, people, agents)
  }
}

function collect(section: 'people' | 'agents' | 'skip', text: string, people: string[], agents: string[]): void {
  const item = text.replace(/^[-*]\s+/, '').replace(/^["']|["']$/g, '')
  if (section === 'agents') {
    const id = item.split(/\s+/)[0] ?? ''
    if (AGENT.test(id)) agents.push(id)
    return
  }
  const login = loginOf(item)
  if (login) people.push(login)
}

function nearest(file: string, name: string, files: ReadonlyMap<string, string>): OwnershipFile | undefined {
  const path = ancestorFiles(file, name).find(candidate => files.has(candidate))
  return path === undefined ? undefined : parseOwnership(files.get(path) ?? '')
}

/**
 * Decides whether `changed` files are covered by the ownership files the rule names.
 * The nearest existing file on the path to the root wins. A covering file with no `agents` key
 * admits every enabled agent; otherwise only the named agents run.
 */
export function coverFiles(changed: readonly string[], files: ReadonlyMap<string, string>, rule: { ownership: OwnershipKind; ownersFile: string; maintainersFile: string }): Coverage {
  const people: string[] = []
  const named = new Set<string>()
  let covered = false
  let allAgents = false
  for (const file of changed) {
    const hits = [
      ...rule.ownership !== 'maintainers' ? [nearest(file, rule.ownersFile, files)] : [],
      ...rule.ownership !== 'owners' ? [nearest(file, rule.maintainersFile, files)] : [],
    ].filter((hit): hit is OwnershipFile => hit !== undefined)
    if (!hits.length) continue
    covered = true
    for (const hit of hits) {
      people.push(...hit.people)
      if (!hit.agents) allAgents = true
      else for (const agent of hit.agents) named.add(agent)
    }
  }
  if (!covered) return { covered: false, people: [] }
  return { covered: true, people: unique(people), ...allAgents ? {} : { agents: [...named] } }
}
