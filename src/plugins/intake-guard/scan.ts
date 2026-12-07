/** Deterministic anti-spam, prompt-injection, and profile-aware rate-limit scanner for public repositories. */
import type { DeveloperProfileRecord } from '../../analysis/corpus.ts'
import { rateMultiplier } from './profile.ts'
import type { GuardSettings } from './settings.ts'

export const GUARD_MARKER = '<!-- dsh-superagent-guard -->'
const DISCLOSURE = 'This is by an automated agent, not a human.'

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
  profile: DeveloperProfileRecord
  settings: GuardSettings
}): GuardDecision {
  const { title, body, pull, isComment = false, profile, settings } = input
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
          comment: `${DISCLOSURE}\n\n### 安全防护提示\n\n${reason}\n\n若为误判（例如正在讨论安全测试用例），请由仓库维护者添加 \`guard-override\` 标签放行或直接 @ 智能体继续处理。\n\n${GUARD_MARKER}`,
        }
      }
    }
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
        comment: `${DISCLOSURE}\n\n### 自动风控拦截\n\n当前提交未通过社区防刷与质量网关：${reason}\n\n已暂缓进入自动化处理流程；如为有效问题，请补充完整技术上下文后由维护者人工放行。\n\n${GUARD_MARKER}`,
      }
    }
  }

  // 3. Developer-profile-aware sliding-window rate limiting
  const mult = rateMultiplier(profile.trustTier)
  if (Number.isFinite(mult)) {
    const effectiveHourly = Math.max(1, Math.floor(settings.rateLimitPerHour * mult))
    const effectiveBurst = Math.max(1, Math.floor(settings.burstLimitPerTenMin * mult))
    if (profile.burstCount > effectiveBurst || profile.windowCount > effectiveHourly) {
      const reason = `账号 @${profile.login}（画像等级：${profile.trustTier}，信用分：${profile.score}）短时间内提交频率超出限额（10 分钟内 ${profile.burstCount}/${effectiveBurst}，1 小时内 ${profile.windowCount}/${effectiveHourly}）。`
      return {
        outcome: 'rate_limited',
        blocked: true,
        quarantine: false,
        reason,
        comment: `${DISCLOSURE}\n\n### 提交频控提示\n\n检测到当前账号短时间内提交较为频繁。为保障社区评审与 CI 资源平稳运行，本单已暂缓进入自动化处理队列，请稍后再试或等待维护者处理。\n\n${GUARD_MARKER}`,
      }
    }
  }

  return { outcome: 'allow', blocked: false, quarantine: false, reason: 'ok' }
}
