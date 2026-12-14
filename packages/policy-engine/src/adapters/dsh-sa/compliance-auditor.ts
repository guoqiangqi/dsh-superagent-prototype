/**
 * Automated SuperAgent Policy Compliance Auditor (`auditSuperagentCompliance`).
 *
 * Continuously verifies that upstream/colleague commits under `superagent/` adhere to
 * the Policy & Governance Engine's contracts and `L-Sys` security red lines:
 * - `SA-COMP-01`: `Forge` & `Policy` port interface synchronization (zero uncovered write methods bypassing Gate ③);
 * - `SA-COMP-02`: 100% HTML comment governance marker registration (`<!-- dsh-superagent-* -->` -> `ScenarioId` or explicit command);
 * - `SA-COMP-03`: `L-Sys` subprocess credential isolation (no raw `...process.env`, no untrusted `ISSUE_TITLE` shell env, no raw sandbox stdout in public comments);
 * - `SA-COMP-04`: Single egress gateway discipline (governance plugins never bypass `Forge` via direct `fetch` / `GitcodeClient` / `hosting/*`);
 * - `SA-COMP-05`: `Hypothesis != Decision` framing & public comment desensitization (`AGENT_DISCLOSURE`, `AI Hypothesis`, no `profile.score` in public `formatGovernanceReport`);
 * - `SA-COMP-06`: No automated self-modification of `.community-workflow/policy.yaml`.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { EXPLICIT_COMMAND_MARKERS, MARKER_TO_SCENARIO } from './gated-forge.ts'

export type ComplianceRuleId =
  | 'SA-COMP-01'
  | 'SA-COMP-02'
  | 'SA-COMP-03'
  | 'SA-COMP-04'
  | 'SA-COMP-05'
  | 'SA-COMP-06'
  | 'SA-COMP-07'
  | 'SA-COMP-08'
  | 'SA-COMP-09'

export interface ComplianceViolation {
  readonly ruleId: ComplianceRuleId
  readonly severity: 'error' | 'warning'
  readonly file: string
  readonly line?: number
  readonly message: string
}

export interface SuperagentComplianceReport {
  readonly compliant: boolean
  readonly scannedFilesCount: number
  readonly checkedForgeMembers: readonly string[]
  readonly checkedPolicyMembers: readonly string[]
  readonly checkedMarkers: readonly string[]
  readonly violations: readonly ComplianceViolation[]
}

/** Read-only members on `Forge` explicitly passed through by `PolicyGatedForge`. */
export const COVERED_FORGE_READ_MEMBERS: ReadonlySet<string> = new Set([
  'source',
  'hostLabel',
  'repository',
  'login',
  'load',
  'comments',
  'changedPaths',
  'maintainers',
  'hasRepositoryWrite',
  'readCommit',
  'checkStatus',
  'failedCheckLogs',
  'readFile',
  'listDirectory',
  'listRecent',
  'listPage',
  'loadOpenPull',
  'pullFiles',
  'reviewHistory',
  'prepareReviewWorktree',
])

/** Mutating members on `Forge` explicitly intercepted by `PolicyGatedForge` Gate ③ (`reviewEgress`). */
export const COVERED_FORGE_GATED_WRITE_MEMBERS: ReadonlySet<string> = new Set([
  'comment',
  'updateComment',
  'addAssignee',
  'setLabels',
  'closeIssue',
  'closePull',
  'merge',
  'rerunFailedChecks',
  'publishReview',
])

/** `Policy` port members in `src/core/ports.ts` implemented by `SaPolicyAdapter`. */
export const COVERED_SA_POLICY_MEMBERS: ReadonlySet<string> = new Set([
  'version',
  'paused',
  'gate',
  'revalidate',
  'admitsInferred',
  'evalTimeoutMs',
])

const GOVERNANCE_PLUGIN_DIRS: readonly string[] = [
  'intake-guard',
  'intake-dedup',
  'auto-responder',
  'issue-triage-label',
  'pr-check',
  'ci-doctor',
  'stale-lifecycle',
  'issue-check',
]

function walkTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full))
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      out.push(full)
    }
  }
  return out.sort()
}

/** Extracts top-level member names from a named TypeScript `export interface <Name> { ... }` block. */
export function extractInterfaceMembers(sourceText: string, interfaceName: string): string[] {
  const headerRegex = new RegExp(`export\\s+interface\\s+${interfaceName}(?:\\s*<[^>]*>)?\\s*\\{`, 'm')
  const match = headerRegex.exec(sourceText)
  if (!match) return []

  const startIdx = match.index + match[0].length
  let depth = 1
  let endIdx = startIdx
  while (endIdx < sourceText.length && depth > 0) {
    const ch = sourceText[endIdx]
    if (ch === '{') depth += 1
    else if (ch === '}') depth -= 1
    endIdx += 1
  }

  const body = sourceText.slice(startIdx, endIdx - 1)
  // Strip block comments and line comments before parsing member identifiers
  const cleaned = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  const members: string[] = []
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const m = /^(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\??\s*[:(<]/.exec(line)
    if (m?.[1]) {
      members.push(m[1])
    }
  }
  return [...new Set(members)]
}

function findLineNumber(content: string, index: number): number {
  let line = 1
  for (let i = 0; i < index && i < content.length; i++) {
    if (content[i] === '\n') line += 1
  }
  return line
}

/** Strips `//` and `/* ... *\/` comments while keeping `\n` intact so line numbers remain 100% accurate. */
function stripCodeCommentsPreservingLines(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, block => block.replace(/[^\r\n]/g, ' '))
    .replace(/(^|[^:])\/\/.*$/gm, (_full, prefix: string) => prefix)
}

/** Mask comments and literals without changing offsets; braces inside them are not syntax. */
function maskNonCode(source: string, maskLiterals = true): string {
  // Use UTF-16 offsets, matching RegExp indices and String.slice even for non-BMP text.
  const masked = source.split('')
  const blank = (start: number, end: number) => {
    for (let i = start; i < end; i++) if (source[i] !== '\n' && source[i] !== '\r') masked[i] = ' '
  }
  const commentEnd = (start: number): number => {
    if (source[start + 1] === '/') {
      const end = source.indexOf('\n', start + 2)
      return end < 0 ? source.length : end
    }
    const end = source.indexOf('*/', start + 2)
    return end < 0 ? source.length : end + 2
  }
  const literalEnd = (start: number): number => {
    const quote = source[start]
    let i = start + 1
    while (i < source.length) {
      if (source[i] === '\\') { i += 2; continue }
      if (source[i] === quote) return i + 1
      if (quote === '`' && source[i] === '$' && source[i + 1] === '{') {
        let depth = 1
        i += 2
        while (i < source.length && depth > 0) {
          const ch = source[i]
          if (ch === "'" || ch === '"' || ch === '`') { i = literalEnd(i); continue }
          if (ch === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) { i = commentEnd(i); continue }
          if (ch === '{') depth++
          if (ch === '}') depth--
          i++
        }
        continue
      }
      i++
    }
    return source.length
  }
  let previous = ''
  for (let i = 0; i < source.length;) {
    const ch = source[i]!
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
      const end = commentEnd(i)
      blank(i, end); i = end; continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = literalEnd(i)
      if (maskLiterals) blank(i, end)
      previous = 'literal'; i = end; continue
    }
    // Regex literals may contain quotes and braces, too. Division cannot start an expression.
    if (ch === '/' && (!previous || /^(?:[=(:,[!&|?;{}]|return|throw|case|=>)$/.test(previous))) {
      let end = i + 1
      let inClass = false
      while (end < source.length && source[end] !== '\n') {
        if (source[end] === '\\') { end += 2; continue }
        if (source[end] === '[') inClass = true
        else if (source[end] === ']') inClass = false
        else if (source[end] === '/' && !inClass) { end++; break }
        end++
      }
      if (maskLiterals) blank(i, end)
      previous = 'literal'; i = end; continue
    }
    const word = /^[\w$]+/.exec(source.slice(i))?.[0]
    previous = word ?? ch
    i += word?.length ?? 1
  }
  return masked.join('')
}

/** Locate method declarations (not calls), then balance lexical parameter/body delimiters. */
function effectiveViewBodies(source: string): { bodies: string[]; extractionFailed: boolean } {
  const code = maskNonCode(source)
  const declaration = /(?:^|[;{}])\s*(?:(?:public|private|protected|async|static|override)\s+)*effectiveView\s*\(/g
  const bodies: string[] = []
  let extractionFailed = false
  const afterBalanced = (start: number, open: string, close: string): number => {
    let depth = 0
    for (let i = start; i < code.length; i++) {
      if (code[i] === open) depth++
      if (code[i] === close && --depth === 0) return i + 1
    }
    return -1
  }
  const skipSpace = (start: number) => {
    while (start < code.length && /\s/.test(code[start]!)) start++
    return start
  }
  for (const match of code.matchAll(declaration)) {
    const paramsStart = match.index + match[0].lastIndexOf('(')
    let bodyStart = afterBalanced(paramsStart, '(', ')')
    if (bodyStart < 0) { extractionFailed = true; continue }
    bodyStart = skipSpace(bodyStart)
    if (code[bodyStart] === ':') {
      bodyStart++
      while (bodyStart < code.length && !/[{;}]/.test(code[bodyStart]!)) bodyStart++
      // An inline object return type is followed by the actual method body.
      if (code[bodyStart] === '{') {
        const typeEnd = afterBalanced(bodyStart, '{', '}')
        if (typeEnd >= 0 && code[skipSpace(typeEnd)] === '{') bodyStart = skipSpace(typeEnd)
      }
    } else if (code[bodyStart] !== '{') {
      // Unqualified calls such as effectiveView(); are not declarations.
      if (bodyStart >= code.length) extractionFailed = true
      continue
    }
    if (code[bodyStart] !== '{') { extractionFailed = true; continue }
    const bodyEnd = afterBalanced(bodyStart, '{', '}')
    if (bodyEnd < 0) { extractionFailed = true; continue }
    bodies.push(maskNonCode(source.slice(bodyStart, bodyEnd), false))
  }
  return { bodies, extractionFailed }
}

/**
 * Runs all 6 architectural compliance checks against a `superagent` source tree on disk.
 */
export function auditSuperagentCompliance(superagentRootDir: string): SuperagentComplianceReport {
  const srcDir = join(superagentRootDir, 'src')
  const allFiles = walkTsFiles(srcDir)
  const violations: ComplianceViolation[] = []

  // ==========================================================================
  // SA-COMP-01: Forge & Policy Port Signature Sync
  // ==========================================================================
  const forgeFile = join(srcDir, 'hosting', 'forge.ts')
  const checkedForgeMembers: string[] = []
  if (!existsSync(forgeFile)) {
    violations.push({
      ruleId: 'SA-COMP-01',
      severity: 'error',
      file: 'src/hosting/forge.ts',
      message: 'Missing src/hosting/forge.ts — cannot verify Forge egress contract',
    })
  } else {
    const forgeContent = readFileSync(forgeFile, 'utf8')
    const members = extractInterfaceMembers(forgeContent, 'Forge')
    checkedForgeMembers.push(...members)
    for (const member of members) {
      if (!COVERED_FORGE_READ_MEMBERS.has(member) && !COVERED_FORGE_GATED_WRITE_MEMBERS.has(member)) {
        violations.push({
          ruleId: 'SA-COMP-01',
          severity: 'error',
          file: 'src/hosting/forge.ts',
          message: `Uncovered Forge interface member "${member}": must be wired into PolicyGatedForge (read pass-through or Gate ③ write interception)`,
        })
      }
    }
  }

  const portsFile = join(srcDir, 'core', 'ports.ts')
  const checkedPolicyMembers: string[] = []
  if (!existsSync(portsFile)) {
    violations.push({
      ruleId: 'SA-COMP-01',
      severity: 'error',
      file: 'src/core/ports.ts',
      message: 'Missing src/core/ports.ts — cannot verify Policy ingress port contract',
    })
  } else {
    const portsContent = readFileSync(portsFile, 'utf8')
    const members = extractInterfaceMembers(portsContent, 'Policy')
    checkedPolicyMembers.push(...members)
    for (const member of members) {
      if (!COVERED_SA_POLICY_MEMBERS.has(member)) {
        violations.push({
          ruleId: 'SA-COMP-01',
          severity: 'error',
          file: 'src/core/ports.ts',
          message: `Uncovered Policy port member "${member}": must be implemented on SaPolicyAdapter`,
        })
      }
    }
  }

  // ==========================================================================
  // SA-COMP-02 & SA-COMP-06: Governance Markers & Protected Policy Immutability
  // ==========================================================================
  const registeredMarkerPrefixes = [
    ...MARKER_TO_SCENARIO.map(([marker]) => marker.replace(/\s*-->$/, '')),
    ...EXPLICIT_COMMAND_MARKERS.map(marker => marker.replace(/\s*-->$/, '')),
  ]
  const discoveredMarkers = new Set<string>()

  for (const absPath of allFiles) {
    const relPath = relative(superagentRootDir, absPath).replace(/\\/g, '/')
    const text = readFileSync(absPath, 'utf8')

    // SA-COMP-02: Every `<!-- dsh-superagent-...` marker must map to a governed scenario or explicit command
    const markerRegex = /<!--\s*dsh-superagent-[a-z0-9-]+(?::|\s*-->)/g
    let m: RegExpExecArray | null
    while ((m = markerRegex.exec(text)) !== null) {
      const rawToken = m[0]
      const normalizedPrefix = rawToken.replace(/\s*-->$/, '')
      discoveredMarkers.add(normalizedPrefix)
      const isCovered = registeredMarkerPrefixes.some(
        prefix => normalizedPrefix === prefix || normalizedPrefix.startsWith(prefix),
      )
      if (!isCovered) {
        violations.push({
          ruleId: 'SA-COMP-02',
          severity: 'error',
          file: relPath,
          line: findLineNumber(text, m.index),
          message: `Unregistered governance comment marker "${rawToken}": register its ScenarioId in MARKER_TO_SCENARIO so Gate ③ 4-state egress applies`,
        })
      }
    }

    // SA-COMP-06: Runtime/plugin code must never auto-modify `.community-workflow/policy.yaml`
    const writePolicyMatch = /writeFile[^\n]*policy\.yaml|\.community-workflow\/policy\.yaml[^\n]*(?:write|commit|push)/i.exec(text)
    if (writePolicyMatch) {
      violations.push({
        ruleId: 'SA-COMP-06',
        severity: 'error',
        file: relPath,
        line: findLineNumber(text, writePolicyMatch.index),
        message: 'L-Sys violation: automated code must never modify or push `.community-workflow/policy.yaml`',
      })
    }
  }

  // ==========================================================================
  // SA-COMP-03 & SA-COMP-04: Subprocess Credential Redlines & No Forge Bypass
  // ==========================================================================
  const dispatchAndGovFiles = allFiles.filter(absPath => {
    const rel = relative(superagentRootDir, absPath).replace(/\\/g, '/')
    if (/^src\/app\/[a-z0-9-]*dispatch\.ts$/.test(rel)) return true
    return GOVERNANCE_PLUGIN_DIRS.some(dir => rel.startsWith(`src/plugins/${dir}/`))
  })

  for (const absPath of dispatchAndGovFiles) {
    const relPath = relative(superagentRootDir, absPath).replace(/\\/g, '/')
    const rawText = readFileSync(absPath, 'utf8')
    const text = stripCodeCommentsPreservingLines(rawText)
    const isGovPlugin = GOVERNANCE_PLUGIN_DIRS.some(dir => relPath.startsWith(`src/plugins/${dir}/`))

    // SA-COMP-03a: Never leak `...process.env` or `env: process.env` into child_process calls
    const rawEnvSpread = /(?:\.\.\.process\.env|env\s*:\s*process\.env\b)/.exec(text)
    if (rawEnvSpread) {
      violations.push({
        ruleId: 'SA-COMP-03',
        severity: 'error',
        file: relPath,
        line: findLineNumber(text, rawEnvSpread.index),
        message: 'L-Sys credential leak risk: raw `process.env` passed to subprocess in governance module; use `sanitizedSandboxEnv`',
      })
    }

    // SA-COMP-03b: Never inject untrusted user-authored titles/bodies into subprocess env vars
    const untrustedEnvVar = /\b(?:ISSUE_TITLE|ISSUE_BODY|PR_TITLE|PR_BODY|COMMENT_BODY)\s*:/.exec(text)
    if (untrustedEnvVar) {
      violations.push({
        ruleId: 'SA-COMP-03',
        severity: 'error',
        file: relPath,
        line: findLineNumber(text, untrustedEnvVar.index),
        message: 'L-Sys shell injection risk: untrusted user text (`ISSUE_TITLE`/`BODY`) injected into subprocess environment',
      })
    }

    // SA-COMP-04: Pure governance plugins must not import `hosting/` or call `fetch(` / `child_process` directly
    if (isGovPlugin) {
      const hostingImport = /from\s+['"][^'"]*hosting\//.exec(text)
      if (hostingImport) {
        violations.push({
          ruleId: 'SA-COMP-04',
          severity: 'error',
          file: relPath,
          line: findLineNumber(text, hostingImport.index),
          message: 'Governance plugins must be pure analyzers and must not import `hosting/*` directly (all host writes belong behind Forge Gate ③)',
        })
      }
      const directFetchOrExec = /\b(?:fetch\s*\(|node:child_process|GitcodeClient\b)/.exec(text)
      if (directFetchOrExec) {
        violations.push({
          ruleId: 'SA-COMP-04',
          severity: 'error',
          file: relPath,
          line: findLineNumber(text, directFetchOrExec.index),
          message: `Governance plugin directly invokes "${directFetchOrExec[0]}" — external I/O and host writes must route through governed ports`,
        })
      }
    } else if (relPath !== 'src/app/workflow-dispatch.ts') {
      // Governance dispatchers (`community-dispatch`, `dedup-dispatch`, `issue-check-dispatch`) must not bypass `Forge` with raw `fetch(` or `GitcodeClient`
      const bypassCall = /\b(?:fetch\s*\(|GitcodeClient\b)/.exec(text)
      if (bypassCall) {
        violations.push({
          ruleId: 'SA-COMP-04',
          severity: 'error',
          file: relPath,
          line: findLineNumber(text, bypassCall.index),
          message: `Dispatcher bypasses Forge interface via "${bypassCall[0]}" — all platform mutations must use ForgeRegistry so Gate ③ intercepts them`,
        })
      }
    }
  }

  // ==========================================================================
  // SA-COMP-05: Hypothesis Framing, Disclosure & Public Desensitization
  // ==========================================================================
  const verifyFile = join(srcDir, 'plugins', 'auto-responder', 'verify.ts')
  if (existsSync(verifyFile)) {
    const verifyText = readFileSync(verifyFile, 'utf8')
    if (!verifyText.includes('sanitizedSandboxEnv') || !verifyText.includes('redactSandboxOutput')) {
      violations.push({
        ruleId: 'SA-COMP-03',
        severity: 'error',
        file: 'src/plugins/auto-responder/verify.ts',
        message: 'Missing `sanitizedSandboxEnv` or `redactSandboxOutput` security helpers in verify.ts',
      })
    }
    if (!verifyText.includes('AI Hypothesis')) {
      violations.push({
        ruleId: 'SA-COMP-05',
        severity: 'error',
        file: 'src/plugins/auto-responder/verify.ts',
        message: 'Issue verification public output must carry explicit `AI Hypothesis` framing (`Hypothesis != Decision`)',
      })
    }
    if (/验证输出摘要/.test(verifyText)) {
      violations.push({
        ruleId: 'SA-COMP-03',
        severity: 'error',
        file: 'src/plugins/auto-responder/verify.ts',
        message: 'Raw sandbox stdout/stderr `<details>` block must not be rendered into public issue comments',
      })
    }
  }

  const reportFile = join(srcDir, 'analysis', 'report.ts')
  if (existsSync(reportFile)) {
    const reportText = readFileSync(reportFile, 'utf8')
    if (!reportText.includes('This is by an automated agent, not a human.')) {
      violations.push({
        ruleId: 'SA-COMP-05',
        severity: 'error',
        file: 'src/analysis/report.ts',
        message: 'Unified governance report renderer must preserve mandatory machine disclosure banner',
      })
    }
  }

  const guardScanFile = join(srcDir, 'plugins', 'intake-guard', 'scan.ts')
  if (existsSync(guardScanFile)) {
    const scanText = readFileSync(guardScanFile, 'utf8')
    // Ensure `profile.score` or `profile.trustTier` is never interpolated inside any `formatGovernanceReport({...})` call
    const reportCalls = scanText.match(/formatGovernanceReport\(\{[\s\S]*?\}\)/g) ?? []
    for (const block of reportCalls) {
      if (/profile\.(?:score|trustTier)\b/.test(block) || /\b信用分/.test(block)) {
        violations.push({
          ruleId: 'SA-COMP-05',
          severity: 'error',
          file: 'src/plugins/intake-guard/scan.ts',
          message: 'Public governance comment must remain desensitized and never expose internal developer reputation score or trust tier',
        })
      }
    }
  }

  // ==========================================================================
  // SA-COMP-07: Policy Engine First-Class Runtime Wiring & SQLite State Store
  // ==========================================================================
  const bridgeFile = join(srcDir, 'app', 'policy-engine-bridge.ts')
  const stateStoreFile = join(srcDir, 'app', 'policy-state-store.ts')
  const runtimeFile = join(srcDir, 'app', 'runtime.ts')
  if (existsSync(runtimeFile)) {
    const runtimeText = readFileSync(runtimeFile, 'utf8')
    if (!existsSync(bridgeFile) || !existsSync(stateStoreFile)) {
      violations.push({
        ruleId: 'SA-COMP-07',
        severity: 'error',
        file: 'src/app/runtime.ts',
        message: 'Missing PolicyEngineBridge or SqlitePolicyStateStore wiring in superagent/src/app/',
      })
    } else if (!runtimeText.includes('PolicyEngineBridge') || !runtimeText.includes('policyEngine.wrapForge(')) {
      violations.push({
        ruleId: 'SA-COMP-07',
        severity: 'error',
        file: 'src/app/runtime.ts',
        message: 'Runtime must mount PolicyEngineBridge and wrap Forge instances via policyEngine.wrapForge()',
      })
    }
  }

  // ==========================================================================
  // SA-COMP-08: Policy Center API & Zero Credential Exposure
  // ==========================================================================
  const httpFile = join(srcDir, 'app', 'http.ts')
  const policyCenterFile = join(srcDir, 'client', 'policy-center.tsx')
  if (existsSync(httpFile)) {
    const httpText = readFileSync(httpFile, 'utf8')
    const requiredRoutes = ['GET policy/effective', 'POST policy/validate', 'POST policy/simulate-rbac']
    for (const route of requiredRoutes) {
      if (!httpText.includes(route)) {
        violations.push({
          ruleId: 'SA-COMP-08',
          severity: 'error',
          file: 'src/app/http.ts',
          message: `Missing mandatory Policy Center management route "${route}"`,
        })
      }
    }
    if (!existsSync(policyCenterFile)) {
      violations.push({
        ruleId: 'SA-COMP-08',
        severity: 'error',
        file: 'src/client/policy-center.tsx',
        message: 'Missing Policy Center UI panel (src/client/policy-center.tsx)',
      })
    }
  }
  if (existsSync(bridgeFile)) {
    const { bodies, extractionFailed } = effectiveViewBodies(readFileSync(bridgeFile, 'utf8'))
    if (extractionFailed) {
      violations.push({
        ruleId: 'SA-COMP-08',
        severity: 'warning',
        file: 'src/app/policy-engine-bridge.ts',
        message: 'Could not extract complete effectiveView method body for credential audit',
      })
    }
    if (bodies.some(body => /\b(?:token|secret|apiKey|password)\b/i.test(body))) {
      violations.push({
        ruleId: 'SA-COMP-08',
        severity: 'error',
        file: 'src/app/policy-engine-bridge.ts',
        message: 'PolicyEffectiveView must never expose raw credentials, tokens, or secrets',
      })
    }
  }

  // ==========================================================================
  // SA-COMP-09: Governance Plugin Settings Immutability
  // ==========================================================================
  for (const absPath of dispatchAndGovFiles) {
    const relPath = relative(superagentRootDir, absPath).replace(/\\/g, '/')
    const isGovPlugin = GOVERNANCE_PLUGIN_DIRS.some(dir => relPath.startsWith(`src/plugins/${dir}/`))
    if (!isGovPlugin) continue
    const text = stripCodeCommentsPreservingLines(readFileSync(absPath, 'utf8'))
    const saveMatch = /\bsaveSettings\s*\(/.exec(text)
    if (saveMatch) {
      violations.push({
        ruleId: 'SA-COMP-09',
        severity: 'error',
        file: relPath,
        line: findLineNumber(text, saveMatch.index),
        message: 'Pure governance plugins must never mutate store settings directly (use PolicyEnginePort)',
      })
    }
  }

  return Object.freeze({
    compliant: violations.every(v => v.severity !== 'error'),
    scannedFilesCount: allFiles.length,
    checkedForgeMembers: Object.freeze(checkedForgeMembers),
    checkedPolicyMembers: Object.freeze(checkedPolicyMembers),
    checkedMarkers: Object.freeze([...discoveredMarkers].sort()),
    violations: Object.freeze(violations),
  })
}
