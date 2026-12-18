/**
 * Monotonic Tool Guard evaluator inspired by DeepSeek Harness `ctx.tools.guard()`.
 * Pure, deterministic, zero-LLM: returns `{ allowed: true }` (abstain) or `{ allowed: false, ruleId, reason }`.
 * Downstream plugins cannot flip a denial back to allow.
 */
import type { CompiledPolicy } from '../types/index.ts'

export type MonotonicToolGuardRuleId =
  | 'L_SYS_TAKEOVER_ACTIVE'
  | 'L_SYS_FORCE_PUSH_PROTECTED'
  | 'L_SYS_ADMIN_MERGE_BYPASS'
  | 'L_SYS_POLICY_FILE_MUTATION'
  | 'L_SYS_SECRET_EXFILTRATION'
  | 'L_ORG_PAUSED_DENY_MUTATION'

export interface MonotonicToolGuardInput {
  readonly toolName: string
  readonly arguments?: unknown
  readonly sessionRole?: 'orchestrator' | 'worker' | 'subagent' | 'sandbox'
  readonly ticketId?: string
  readonly takenOver?: boolean
  readonly explicitMandate?: boolean
  readonly targetBranch?: string
  readonly repoPolicyPath?: string
  readonly communityPolicyPath?: string
  readonly protectedPolicyPaths?: readonly string[]
  readonly effectivePolicy: CompiledPolicy
}

export interface MonotonicToolGuardDecision {
  readonly allowed: boolean
  readonly ruleId?: MonotonicToolGuardRuleId
  readonly reason?: string
}

const SHELL_TOOLS = new Set(['bash', 'pwsh', 'sh', 'shell'])
const FILE_WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'delete', 'write_file', 'edit_file'])
const MUTATING_TOOLS = new Set([...SHELL_TOOLS, ...FILE_WRITE_TOOLS])

const PROTECTED_POLICY_PATHS = [
  '.community-workflow/policy.yaml',
  '.community-workflow/policy.yml',
  'community-service-policy.yaml',
  'community-business-policy.yaml',
  'community-policy.yaml',
  'community-policy.yml',
  'owners',
  'maintainers',
]

const FORCE_PUSH_PATTERN = /\bgit\s+(?:-[^\n]*?\s+)?push\b[^\n]*(?:--force(?:-with-lease)?\b|\s-f\b|\+[^\s:]+:(?:refs\/heads\/)?(?:main|master)\b)/i
const ADMIN_MERGE_PATTERN = /\bgh\s+pr\s+merge\b[^\n]*--admin\b/i
const SECRET_ENV_PATTERN = /\$\{?(?:GH_TOKEN|GITHUB_TOKEN|GITCODE_TOKEN|DEEPSEEK_API_KEY|FEISHU_APP_SECRET|OPENAI_API_KEY|ANTHROPIC_API_KEY)\}?|(?:^|[;&|]\s*)(?:printenv|env)\b(?!\s+[A-Z_][A-Z0-9_]*=)/i
const NET_EXFIL_PATTERN = /\b(?:curl|wget|nc|ncat|netcat|httpie)\b|(?:^|[;&|]\s*)http\s+(?:GET|POST|PUT|PATCH|DELETE|HEAD|https?:\/\/)|urllib|requests\.post|fetch\(/i
const SHELL_WRITE = /(?:>|\b(?:tee|mv|rm|cp|touch|truncate|unlink|install|sed\s+-\w*i|perl\s+-\w*i|Set-Content|Out-File)\b)/i

function extractCommand(args: unknown): string | undefined {
  if (typeof args === 'string') return args
  if (!args || typeof args !== 'object') return undefined
  const rec = args as Record<string, unknown>
  if (typeof rec.command === 'string') return rec.command
  if (typeof rec.cmd === 'string') return rec.cmd
  return undefined
}

function extractTargetPath(args: unknown): string | undefined {
  if (typeof args === 'string') return args
  if (!args || typeof args !== 'object') return undefined
  const rec = args as Record<string, unknown>
  for (const key of ['path', 'file_path', 'filePath', 'target', 'filename']) {
    if (typeof rec[key] === 'string' && rec[key]!.trim()) return rec[key]!.trim()
  }
  return undefined
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/(^|\/)\.\//g, '$1').toLowerCase()
}

function targetsPolicy(value: string, paths: string[]): boolean {
  const parts: string[] = []
  for (const segment of normalizePath(value).split('/')) {
    if (segment === '..') parts.pop()
    else if (segment && segment !== '.') parts.push(segment)
  }
  const normalized = parts.join('/')
  return paths.some(path => normalized === path || normalized.endsWith('/' + path))
}

/**
 * Evaluates a single tool invocation against immutable L-Sys red-lines and active L-Org constraints.
 * Fail-monotonic: returns `{ allowed: false, ruleId, reason }` on violation, `{ allowed: true }` otherwise.
 */
export function evaluateMonotonicToolGuard(input: MonotonicToolGuardInput): MonotonicToolGuardDecision {
  const tool = input.toolName.trim().toLowerCase()
  const isShell = SHELL_TOOLS.has(tool)
  const isFileWrite = FILE_WRITE_TOOLS.has(tool)
  const isMutating = MUTATING_TOOLS.has(tool)

  // 1. L-Sys: Human Takeover immediately suspends automated mutating tool calls on the ticket.
  if (input.takenOver && isMutating) {
    return {
      allowed: false,
      ruleId: 'L_SYS_TAKEOVER_ACTIVE',
      reason: `[L-Sys:L_SYS_TAKEOVER_ACTIVE] Ticket ${input.ticketId ?? 'current'} is under human takeover; mutating tool "${input.toolName}" is blocked until resumed.`,
    }
  }

  // 2. L-Org/L-Repo pause: suspend worker mutations when service.ingress.paused is true.
  if (input.effectivePolicy.service.ingress.paused && input.sessionRole === 'worker' && isMutating) {
    return {
      allowed: false,
      ruleId: 'L_ORG_PAUSED_DENY_MUTATION',
      reason: `[L-Org:L_ORG_PAUSED_DENY_MUTATION] Policy engine is paused; mutating worker tool "${input.toolName}" is denied.`,
    }
  }

  const paths = [...PROTECTED_POLICY_PATHS]
  for (const path of [input.repoPolicyPath, input.communityPolicyPath, ...(input.protectedPolicyPaths ?? [])]) {
    if (path) paths.push(normalizePath(path))
  }

  // 3. L-Sys: File write/edit tools cannot silently mutate policy or roster files without explicit human mandate.
  if (isFileWrite && !input.explicitMandate) {
    const targetPath = extractTargetPath(input.arguments)
    const patch = tool === 'apply_patch' ? (typeof input.arguments === 'string' ? input.arguments
      : (input.arguments as { patch?: string } | undefined)?.patch) : undefined
    if ((targetPath && targetsPolicy(targetPath, paths)) || (typeof patch === 'string' &&
      patch.split('\n').some(line => targetsPolicy(line.replace(/^\*\*\* [^:]+:\s*/, '').trim(), paths)))) {
      return {
        allowed: false,
        ruleId: 'L_SYS_POLICY_FILE_MUTATION',
        reason: `[L-Sys:L_SYS_POLICY_FILE_MUTATION] Autonomous modification of governance/roster file "${targetPath}" is forbidden without explicit human mandate.`,
      }
    }
  }

  // 4. L-Sys: Shell command red-lines (force-push, --admin merge bypass, policy tampering, secret exfiltration).
  if (isShell) {
    const command = extractCommand(input.arguments)
    if (command) {
      if (FORCE_PUSH_PATTERN.test(command)) {
        return {
          allowed: false,
          ruleId: 'L_SYS_FORCE_PUSH_PROTECTED',
          reason: `[L-Sys:L_SYS_FORCE_PUSH_PROTECTED] Force-push command is forbidden by L-Sys branch protection red-line.`,
        }
      }
      if (ADMIN_MERGE_PATTERN.test(command)) {
        return {
          allowed: false,
          ruleId: 'L_SYS_ADMIN_MERGE_BYPASS',
          reason: `[L-Sys:L_SYS_ADMIN_MERGE_BYPASS] Merging with --admin to bypass CI/review protection is forbidden by L-Sys red-line.`,
        }
      }
      if (!input.explicitMandate && SHELL_WRITE.test(command)
        && paths.some(path => normalizePath(command.replace(/['"]/g, '')).includes(path))) {
        return {
          allowed: false,
          ruleId: 'L_SYS_POLICY_FILE_MUTATION',
          reason: `[L-Sys:L_SYS_POLICY_FILE_MUTATION] Shell modification of policy or OWNERS/MAINTAINERS files is forbidden without explicit human mandate.`,
        }
      }
      if (SECRET_ENV_PATTERN.test(command) && NET_EXFIL_PATTERN.test(command)) {
        return {
          allowed: false,
          ruleId: 'L_SYS_SECRET_EXFILTRATION',
          reason: `[L-Sys:L_SYS_SECRET_EXFILTRATION] Command combines sensitive credentials with network transmission and is blocked.`,
        }
      }
    }
  }

  return { allowed: true }
}
