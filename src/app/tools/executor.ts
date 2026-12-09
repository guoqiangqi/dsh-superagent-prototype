/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { z } from 'zod'
import { liveTicket, type EngineForExecutor, type Ticket } from '../../core/index.ts'
import { IM_WORDS } from '../../infra/text.ts'
import { claimGitcodePull, gitcodePullsOf, linkTicketGitcodePull, readGitcodePull } from '../../plugins/gitcode-watch/gitcode-pr.ts'
import { claimPull, linkTicketPull, pullsOf, readPull } from '../../plugins/github-watch/github-pull.ts'
import type { GateRulesService } from '../../plugins/ci-doctor/plugin.ts'
import type { SourceContext } from '../../sources/host.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'

export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'replyStatus' | 'atomic'> & Partial<Pick<Store, 'settings'>>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  /** GitCode Source context. A GitCode ticket reports its pull request here, not on GitHub. */
  readonly gitcode?: SourceContext
  sendReplies(): Promise<void>
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  return [
    readTool('Read one page of a resource of this ticket that the resource parameter lists. Follow next_offset, and next_resource where a page names one.',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const trigger = host.store.triggers.get(args.trigger_id)
        const isCodeHost = trigger?.source === 'github' || trigger?.source === 'gitcode'
        const disclosure = 'This is by an automated agent, not a human.'
        const text = isCodeHost && !args.text.startsWith(disclosure) ? `${disclosure}\n\n${args.text}` : args.text
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('The thread key, which trigger/<id> of one of its messages shows as thread, such as feishu:<chat>:<root> or github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread, such as an Issue or another PR, for context only.',
      schema: z.object({
        thread: z.string().describe('Thread key, such as github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report progress, ready, blocked, failed or dropped, as the work and handoff sections say.',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
        summary: z.string().min(1).describe('For delegated tickets (when state is ready/blocked/failed/dropped), this summary is posted publicly to the issue/PR thread: write concisely in the same language as the user request (e.g. Chinese for Chinese threads), and never include internal trigger IDs, HTML disclosure tag checks, or internal system logs.'),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
        question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
        pr_number: z.number().int().positive().nullish().describe('The ticket\'s pull request on its own host: its source pull request, or one that account opened from a branch whose last path segment is DSH_SUPERAGENT_NAME.'),
        reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
        const origin = host.store.triggers.get(current.origin.triggerId)
        const onGitcode = origin?.source === 'gitcode'
          || (origin?.source !== 'github' && host.store.settings?.().executor.defaultForge === 'gitcode' && !!host.gitcode)
        const gitcodePull = args.pr_number != null && onGitcode
          ? await (async () => {
              if (!host.gitcode) throw new Error('GitCode source is not available')
              return readGitcodePull(host.gitcode, args.pr_number!, signal)
            })()
          : undefined
        const pull = args.pr_number != null && !onGitcode ? await readPull(host.github, args.pr_number, signal) : undefined
        // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
        const reported = host.store.atomic(() => {
          const refused = gitcodePull ? claimGitcodePull(host.gitcode!, ticketId, gitcodePull)
            : pull ? claimPull(host.github, ticketId, pull) : undefined
          if (refused) throw new Error(refused)
          const delegation = current.mandate.basis.via === 'delegation'
          const answerTo = args.reply_to_trigger_id
            ?? (delegation && args.state !== 'progress' && args.human_action == null ? current.origin.triggerId : undefined)
          const report = { state: args.state, summary: args.summary, ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(answerTo ? { answers: answerTo } : {}) }
          const updated = host.engine.report(ticketId, report)
          const relay = reportRelay(updated, report, delegation && !!answerTo)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          return { ticket: updated, answerTo, body: { reported: true, notification, ...(updated.attention ? { attention: updated.attention } : {}) } }
        })
        if (gitcodePull) await linkTicketGitcodePull(host.gitcode!, ticketId, gitcodePull)
        if (pull) await linkTicketPull(host.github, pull)
        if (current.mandate.basis.via === 'delegation' && reported.answerTo) {
          const disclosure = 'This is by an automated agent, not a human.'
          const text = args.summary.startsWith(disclosure) ? args.summary : `${disclosure}\n\n${args.summary}`
          const reply = host.engine.reply({ purpose: 'answer', ticketId, triggerId: reported.answerTo, text })
          if (reply.status !== 'sent') await host.sendReplies()
        }
        if (args.state === 'ready') {
          for (const number of pullsOf(reported.ticket, true)) await host.github.askMerge?.(number)
          for (const number of gitcodePullsOf(reported.ticket, true)) await host.gitcode?.askMerge?.(number, 'gitcode')
        }
        return reported.body
      },
    }),
    ...(host.resources.context?.get?.('gateRules')
      ? [tool({
        name: 'orchestrator_classify_gate_log',
        description: 'Classify a CI/gate failure log using the installed gate-rules-db service (code vs engineering vs environment failure with exact rule description).',
        schema: z.object({
          log: z.string().min(1).max(20_000).describe('Raw CI or gate failure log excerpt to classify.'),
          job_name: z.string().trim().min(1).max(200).optional().describe('Optional CI job name used for job-pattern fallback or override.'),
          include_generic: z.boolean().optional().describe('Include lower-priority generic summary rules when specific rules do not match.'),
        }).strict(),
        execute: async args => {
          const gateRules = host.resources.context.get('gateRules') as GateRulesService | undefined
          if (!gateRules) return { available: false, hit: null, matches: [] }
          const opts = { ...(args.job_name ? { jobName: args.job_name } : {}), ...(args.include_generic ? { includeGeneric: true } : {}) }
          const matches = gateRules.match(args.log, opts)
          const hit = matches.find(m => m.via !== 'job') ?? matches[0] ?? null
          return { available: true, hit, matches: matches.slice(0, 5) }
        },
      })]
      : []),
  ]
}
