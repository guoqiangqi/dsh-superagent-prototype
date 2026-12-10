/**
 * Standalone CLI command: `pnpm --filter @community-workflows/policy-engine audit:sa`
 * Audits `../../superagent` against all 6 Policy Engine compliance rules and exits non-zero on any violation.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { auditSuperagentCompliance } from './compliance-auditor.ts'

const currentDir = dirname(fileURLToPath(import.meta.url))
const defaultSuperagentDir = resolve(currentDir, '../../../../../superagent')
const targetDir = process.argv[2] ? resolve(process.argv[2]) : defaultSuperagentDir

const report = auditSuperagentCompliance(targetDir)

console.log(`[policy-engine] Audited superagent tree: ${targetDir}`)
console.log(`  Scanned TypeScript files : ${report.scannedFilesCount}`)
console.log(`  Verified Forge members   : ${report.checkedForgeMembers.length} (${report.checkedForgeMembers.join(', ')})`)
console.log(`  Verified Policy members  : ${report.checkedPolicyMembers.length} (${report.checkedPolicyMembers.join(', ')})`)
console.log(`  Verified HTML markers    : ${report.checkedMarkers.length}`)

if (report.compliant) {
  console.log('[policy-engine] PASS: 0 compliance violations found.')
  process.exit(0)
} else {
  console.error(`[policy-engine] FAIL: ${report.violations.length} compliance violation(s) detected:`)
  for (const v of report.violations) {
    const loc = v.line ? `${v.file}:${v.line}` : v.file
    console.error(`  - [${v.ruleId}] (${v.severity}) ${loc}: ${v.message}`)
  }
  process.exit(1)
}
