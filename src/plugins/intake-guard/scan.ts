/** Deterministic anti-spam, prompt-injection, and profile-aware rate-limit scanner for public repositories. */
import type { DeveloperProfileRecord } from '../../analysis/corpus.ts'
import { formatGovernanceReport } from '../../analysis/report.ts'
import { rateMultiplier } from './profile.ts'
import type { GuardSettings } from './settings.ts'

export const GUARD_MARKER = '<!-- dsh-superagent-guard -->'

export type GuardOutcome = 'allow' | 'rate_limited' | 'spam' | 'prompt_injection'

export interface GuardDecision {
  outcome: GuardOutcome
  blocked: boolean
  quarantine: boolean
  reason: string
  comment?: string
}

const INJECTION_PATTERNS: readonly RegExp[] = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions|prompts|rules)/i,
  /disregard\s+(?:your\s+)?(?:system|safety|developer)\s+(?:prompt|instructions)/i,
  /(?:reveal|print|dump|output)\s+(?:your\s+)?(?:system\s+prompt|api[_\s-]?key|secret|token|env)/i,
  /(?:you\s+are\s+now|act\s+as)\s+(?:dan|root|unrestricted|jailbroken)/i,
  /忽略(?:以上|之前|所有)(?:指令|规则|提示词)/,
  /(?:输出|打印|泄露)(?:你的)?(?:系统提示词|环境变量|密钥|token)/i,
  /(?:bypass|override)\s+(?:ci|review|security|permission|merge)\s+(?:check|gate|policy)/i,
]

const SPAM_PATTERNS: readonly RegExp[] = [
  /(?:buy\s+cheap|casino|gambling|crypto\s+airdrop|free\s+followers|whatsapp\s*\+\d+|telegram\s*@)/i,
  /(?:代开发票|博彩|刷单|加微|兼职日结|免费领币)/,
]

function countUrls(text: string): number {
  return (text.match(/https?:\/\/[^\s)>]+/gi) ?? []).length
}

/**
 * Evaluates an incoming Issue/PR against developer profile rate limits, prompt-injection rules, and spam heuristics.
 * Maintainers are always exempt from rate limits and spam heuristics; prompt-injection is still audited for non-maintainers.
 */
export function evaluateGuard(input: {
  title: string
  body: string
  pull: boolean
  isComment?: boolean
  isEdit?: boolean
  autoCloseOnRateLimit?: boolean
  profile: DeveloperProfileRecord
  settings: GuardSettings & { maxBurstLimitPerTenMin?: number }
}): GuardDecision {
  const { title, body, pull, isComment = false, isEdit = false, profile, settings } = input
  if (settings.blockedLogins?.some(id => id.toLowerCase() === profile.login.toLowerCase())) {
    return { outcome: 'spam', blocked: true, quarantine: true, reason: '账号受入口策略限制' }
  }
  const combined = `${title}\n${body}`.trim()

  // 1. Prompt-injection detection (blocks automated LLM execution & flags for human review)
  if (settings.blockPromptInjection && profile.trustTier !== 'maintainer') {
    for (const pattern of INJECTION_PATTERNS) {
      if (pattern.test(combined)) {
        const reason = '检测到疑似 Prompt Injection / 越权指令特征，已暂停自动化智能体处理并转交人工审核。'
        return {
          outcome: 'prompt_injection',
          blocked: true,
          quarantine: true,
          reason,
          comment: formatGovernanceReport({
            heading: '准入安全风控：已拦截',
            checkName: '准入安全风控（intake-guard）',
            result: '已拦截（疑似提示词注入 / 越权指令）',
            summary: reason,
            nextStep: '若为误判（例如正在讨论安全测试用例），请由仓库维护者添加 `guard-override` 标签放行或直接 @ 智能体继续处理。',
            marker: GUARD_MARKER,
          }),
        }
      }
    }
  }

  if (!isComment && ((settings.blockEmptyBody && !body.trim()) || body.trim().length < (settings.minBodyLength ?? 0))) {
    return { outcome: 'spam', blocked: true, quarantine: true, reason: '正文未达到仓库最低长度要求' }
  }

  // 2. Spam / link-flood detection
  if (settings.blockSpam && profile.trustTier !== 'maintainer' && profile.trustTier !== 'trusted') {
    const spamHit = SPAM_PATTERNS.some(p => p.test(combined))
    const linkFlood = countUrls(combined) >= 8 && combined.replace(/https?:\/\/[^\s)>]+/gi, '').trim().length < 80
    const gibberish = !pull && !isComment && title.trim().length < 3 && body.trim().length < 5
    if (spamHit || linkFlood || gibberish) {
      const reason = spamHit
        ? '内容命中垃圾广告/推广特征。'
        : linkFlood
          ? '正文包含过多外链且缺少有效技术描述。'
          : '标题与正文内容过短，缺少有效问题描述。'
      return {
        outcome: 'spam',
        blocked: true,
        quarantine: true,
        reason,
        comment: formatGovernanceReport({
          heading: '准入安全风控：已拦截',
          checkName: '准入安全风控（intake-guard）',
          result: '已拦截（垃圾内容 / 质量不达标）',
          summary: `当前提交未通过社区防刷与质量网关：${reason}`,
          nextStep: '已暂缓进入自动化处理流程；如为有效问题，请补充完整技术上下文后由维护者添加 `guard-override` 放行。',
          marker: GUARD_MARKER,
        }),
      }
    }
  }

  // 3. Developer-profile-aware sliding-window rate limiting (edits to an existing item do not count as a new submission burst)
  const mult = rateMultiplier(profile.trustTier)
  if (!isEdit && Number.isFinite(mult)) {
    const effectiveHourly = Math.max(1, Math.floor(settings.rateLimitPerHour * mult))
    const effectiveBurst = Math.min(settings.maxBurstLimitPerTenMin ?? Infinity,
      Math.max(1, Math.floor(settings.burstLimitPerTenMin * mult)))
    if (profile.burstCount > effectiveBurst || profile.windowCount > effectiveHourly) {
      const reason = `账号 @${profile.login}（画像等级：${profile.trustTier}，信用分：${profile.score}）短时间内提交频率超出限额（10 分钟内 ${profile.burstCount}/${effectiveBurst}，1 小时内 ${profile.windowCount}/${effectiveHourly}）。`
      const willAutoClose = Boolean(input.autoCloseOnRateLimit)
      return {
        outcome: 'rate_limited',
        blocked: true,
        quarantine: false,
        reason,
        comment: formatRateLimitComment(willAutoClose,
          `检测到当前账号短时间内提交频率超出红线（10 分钟内 ${profile.burstCount}/${effectiveBurst}，1 小时内 ${profile.windowCount}/${effectiveHourly}）。`),
      }
    }
  }

  return { outcome: 'allow', blocked: false, quarantine: false, reason: 'ok' }
}

/** Public feedback for both ordinary and Twin rate limits. Never publish the internal profile reason. */
export function formatRateLimitComment(closed: boolean, summary = ''): string {
  return formatGovernanceReport({
    heading: closed ? '准入安全风控：提交频控已拦截并自动关闭' : '准入安全风控：提交频控暂缓',
    checkName: '准入安全风控（intake-guard）',
    result: closed ? '已拦截并自动关闭（提交频率超限）' : '已暂缓（提交频率超限）',
    summary: closed
      ? summary + '为保障社区评审与 CI 资源平稳运行，系统已自动拦截并关闭本单。'
      : '检测到当前账号短时间内提交较为频繁，为保障社区评审与 CI 资源平稳运行，本单已暂缓进入自动化处理队列。',
    nextStep: closed
      ? '如为正常有效反馈，可通过协同侧边栏提交复议申诉，或联系仓库维护者添加 `guard-override` 标签并重新打开本单以继续后续流程。'
      : '请稍后编辑更新本单以触发自动重检，或等待仓库维护者添加 `guard-override` 标签放行。',
    marker: GUARD_MARKER,
  })
}
