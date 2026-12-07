/**
 * gate-rules-db: import the gate-failure rule set into SQLite and expose it as
 * `ctx.gateRules` for other plugins.
 *
 * Source data: gate-failure-analysis/references/rules.json (version 105), a
 * category → subcategory → rule list where the rule order is the priority.
 * The database is rebuilt whenever the bundled file's version or checksum
 * changes; nothing else is written by this plugin.
 */

import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

export const name = 'gate-rules-db'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_DATA = join(HERE, 'data', 'rules.json')

function resolveDbPath(ctx, config) {
  if (typeof config?.dbPath === 'string' && config.dbPath.length > 0) return config.dbPath
  // The launcher exposes the booted profile's directory. DSH_PROFILE_DIR is
  // only set for shell calls, not for the plugin process, so prefer the service.
  const profile = typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
  if (profile?.dir !== undefined) return join(profile.dir, 'storages', 'gate-rules.db')
  const profileDir = process.env.DSH_PROFILE_DIR
  if (profileDir !== undefined) return join(profileDir, 'storages', 'gate-rules.db')
  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(dshHome, 'storages', 'gate-rules.db')
}

function compile(pattern) {
  // The source file uses Python-style leading inline flags such as "(?i)".
  // JavaScript has no inline flags, so lift a leading group into RegExp flags.
  let source = pattern
  let flags = ''
  const leading = /^\(\?([imsux]+)\)/.exec(source)
  if (leading !== null) {
    flags = leading[1].replace(/[ux]/g, '')
    source = source.slice(leading[0].length)
  }
  try {
    return new RegExp(source, flags)
  } catch {
    return null
  }
}

function likeEscape(text) {
  return text.replace(/[%_\\]/g, (m) => `\\${m}`)
}

export function apply(ctx, config = {}) {
  const dataPath = typeof config?.dataPath === 'string' && config.dataPath.length > 0
    ? config.dataPath
    : DEFAULT_DATA
  const raw = readFileSync(dataPath, 'utf8')
  const checksum = createHash('sha256').update(raw).digest('hex')
  const data = JSON.parse(raw)
  if (!Array.isArray(data.categories)) {
    throw new Error('gate-rules-db: rules file has no categories array')
  }

  const dbPath = resolveDbPath(ctx, config)
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(`
    CREATE TABLE IF NOT EXISTS gate_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gate_categories (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      color TEXT,
      hint TEXT,
      position INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gate_subcategories (
      id TEXT PRIMARY KEY,
      category_id TEXT NOT NULL,
      label TEXT NOT NULL,
      job_pattern TEXT,
      job_overrides TEXT,
      fallback_only INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gate_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subcategory_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      pattern TEXT NOT NULL,
      description TEXT NOT NULL,
      generic INTEGER NOT NULL DEFAULT 0,
      auto INTEGER NOT NULL DEFAULT 0,
      context_flag INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_gate_rules_sub
      ON gate_rules(subcategory_id, position);
  `)

  const getMeta = (key) => {
    const row = db.prepare('SELECT value FROM gate_meta WHERE key = ?').get(key)
    return row === undefined ? undefined : row.value
  }
  const setMeta = (key, value) => {
    db.prepare('INSERT OR REPLACE INTO gate_meta (key, value) VALUES (?, ?)').run(key, String(value))
  }

  const storedVersion = getMeta('rules_version')
  const storedChecksum = getMeta('checksum')
  if (storedVersion !== String(data.version) || storedChecksum !== checksum) {
    db.exec('BEGIN')
    try {
      db.exec('DELETE FROM gate_rules; DELETE FROM gate_subcategories; DELETE FROM gate_categories;')
      const insertCategory = db.prepare(
        'INSERT INTO gate_categories (id, label, color, hint, position) VALUES (?, ?, ?, ?, ?)',
      )
      const insertSub = db.prepare(`
        INSERT INTO gate_subcategories
          (id, category_id, label, job_pattern, job_overrides, fallback_only, position)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      const insertRule = db.prepare(`
        INSERT INTO gate_rules
          (subcategory_id, position, pattern, description, generic, auto, context_flag)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)

      let invalidPatterns = 0
      data.categories.forEach((category, ci) => {
        insertCategory.run(
          category.id,
          category.label,
          category.color ?? null,
          category.hint ?? null,
          ci,
        )
        ;(category.subcategories ?? []).forEach((sub, si) => {
          insertSub.run(
            sub.id,
            category.id,
            sub.label,
            sub.job_pattern === undefined ? null : sub.job_pattern,
            sub.job_overrides === undefined ? null : JSON.stringify(sub.job_overrides),
            sub.fallback_only === true ? 1 : 0,
            si,
          )
          ;(sub.rules ?? []).forEach((rule, ri) => {
            if (compile(rule.pattern) === null) invalidPatterns += 1
            insertRule.run(
              sub.id,
              ri,
              rule.pattern,
              rule.desc,
              rule.generic === true ? 1 : 0,
              rule.auto === true ? 1 : 0,
              rule.context === true ? 1 : 0,
            )
          })
        })
      })
      setMeta('rules_version', data.version)
      setMeta('checksum', checksum)
      setMeta('description', data.description ?? '')
      setMeta('source', dataPath)
      setMeta('imported_at', new Date().toISOString())
      setMeta('invalid_patterns', invalidPatterns)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  const rulesCache = new Map()
  function rulesOf(subId) {
    let cached = rulesCache.get(subId)
    if (cached === undefined) {
      cached = db
        .prepare('SELECT position, pattern, description, generic FROM gate_rules WHERE subcategory_id = ? ORDER BY position')
        .all(subId)
        .map((row) => ({ ...row, regex: compile(row.pattern) }))
      rulesCache.set(subId, cached)
    }
    return cached
  }

  function jobMatches(pattern, jobName) {
    if (pattern === undefined || jobName === undefined) return false
    const regex = compile(pattern)
    return regex === null ? false : regex.test(jobName)
  }

  function match(logText, { jobName, includeGeneric = false } = {}) {
    if (typeof logText !== 'string') throw new Error('gate-rules-db: logText must be a string')
    const subs = db.prepare(`
      SELECT s.id, s.category_id, s.label, s.job_pattern, s.job_overrides, s.fallback_only,
             c.label AS category_label, c.position AS category_position
      FROM gate_subcategories s
      JOIN gate_categories c ON c.id = s.category_id
      ORDER BY c.position, s.position
    `).all()

    const hits = []
    for (const sub of subs) {
      if (sub.fallback_only === 1) continue
      let hit = null
      for (const rule of rulesOf(sub.id)) {
        if (rule.regex === null) continue
        if (!includeGeneric && rule.generic === 1) continue
        if (rule.regex.test(logText)) {
          hit = { rule, via: 'log' }
          break
        }
      }
      if (hit === null && jobMatches(sub.job_pattern, jobName)) {
        hit = { rule: null, via: 'job' }
      }
      if (hit === null) continue

      let entry = {
        category: sub.category_id,
        categoryLabel: sub.category_label,
        subcategory: sub.id,
        subcategoryLabel: sub.label,
        via: hit.via,
        pattern: hit.rule?.pattern ?? null,
        description: hit.rule?.description ?? sub.label,
        generic: hit.rule?.generic === 1,
      }
      if (sub.job_overrides !== null) {
        for (const override of JSON.parse(sub.job_overrides)) {
          if (jobMatches(override.job_pattern, jobName)) {
            entry = {
              ...entry,
              via: 'override',
              subcategory: override.to,
              subcategoryLabel: override.to,
              description: override.desc ?? entry.description,
              overriddenFrom: sub.id,
            }
            break
          }
        }
      }
      hits.push(entry)
    }
    return hits
  }

  const service = {
    source: { path: dataPath, version: data.version, checksum },
    dbPath,
    stats() {
      return {
        version: data.version,
        categories: Number(db.prepare('SELECT COUNT(*) AS n FROM gate_categories').get().n),
        subcategories: Number(db.prepare('SELECT COUNT(*) AS n FROM gate_subcategories').get().n),
        rules: Number(db.prepare('SELECT COUNT(*) AS n FROM gate_rules').get().n),
        invalidPatterns: Number(getMeta('invalid_patterns') ?? 0),
        importedAt: getMeta('imported_at'),
      }
    },
    categories() {
      return db.prepare('SELECT id, label, color, hint, position FROM gate_categories ORDER BY position').all()
    },
    subcategories(categoryId) {
      const rows = categoryId === undefined
        ? db.prepare('SELECT id, category_id, label, job_pattern, fallback_only, position FROM gate_subcategories ORDER BY position').all()
        : db.prepare('SELECT id, category_id, label, job_pattern, fallback_only, position FROM gate_subcategories WHERE category_id = ? ORDER BY position').all(categoryId)
      return rows.map((row) => ({
        ...row,
        job_pattern: row.job_pattern,
        fallback_only: row.fallback_only === 1,
      }))
    },
    rules({ subcategoryId, categoryId, limit = 100, offset = 0 } = {}) {
      if (!Number.isInteger(limit) || limit <= 0 || limit > 500) {
        throw new Error('gate-rules-db: limit must be an integer between 1 and 500')
      }
      if (!Number.isInteger(offset) || offset < 0) {
        throw new Error('gate-rules-db: offset must be a non-negative integer')
      }
      const sql = categoryId === undefined
        ? `SELECT r.id, r.subcategory_id, r.position, r.pattern, r.description, r.generic, r.auto, r.context_flag
           FROM gate_rules r
           WHERE (? IS NULL OR r.subcategory_id = ?)
           ORDER BY r.id LIMIT ? OFFSET ?`
        : `SELECT r.id, r.subcategory_id, r.position, r.pattern, r.description, r.generic, r.auto, r.context_flag
           FROM gate_rules r JOIN gate_subcategories s ON s.id = r.subcategory_id
           WHERE s.category_id = ?
           ORDER BY r.id LIMIT ? OFFSET ?`
      const rows = categoryId === undefined
        ? db.prepare(sql).all(subcategoryId ?? null, subcategoryId ?? null, limit, offset)
        : db.prepare(sql).all(categoryId, limit, offset)
      return rows.map((row) => ({ ...row, generic: row.generic === 1, auto: row.auto === 1, context: row.context_flag === 1 }))
    },
    search(text, { limit = 20 } = {}) {
      if (typeof text !== 'string' || text.length === 0) return []
      const rows = db.prepare(`
        SELECT r.id, r.subcategory_id, s.category_id, c.label AS category_label, s.label AS subcategory_label,
               r.position, r.pattern, r.description, r.generic, r.auto, r.context_flag
        FROM gate_rules r
        JOIN gate_subcategories s ON s.id = r.subcategory_id
        JOIN gate_categories c ON c.id = s.category_id
        WHERE r.pattern LIKE ? ESCAPE '\\' OR r.description LIKE ? ESCAPE '\\'
        ORDER BY r.id LIMIT ?
      `).all(`%${likeEscape(text)}%`, `%${likeEscape(text)}%`, limit)
      return rows.map((row) => ({ ...row, generic: row.generic === 1, auto: row.auto === 1, context: row.context_flag === 1 }))
    },
    match,
    findFirst: (logText, options = {}) => match(logText, options)[0] ?? null,
    findFirst(logText, options = {}) {
      return this.match(logText, options)[0] ?? null
    },
  }

  ctx.effect(() => {
    const disposeService = ctx.provide('gateRules', service)
    return () => {
      disposeService()
      db.close()
    }
  }, 'gate-rules-db service')
}
