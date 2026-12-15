import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  detectSubmissionCollisions,
  type ConfirmedDecisionRecord,
  type IndexedCommunityItem,
  type OpenGoalTicketSummary,
} from '../src/bridges/sa-runtime-host.ts'

const decision: ConfirmedDecisionRecord = {
  decisionId: 'd', revision: 1, kind: 'competing_pr_selection', primaryNumber: 24,
  summary: 'allocator boundary regression', relatedNumbers: [], confirmedBy: 'maintainer', confirmedAt: '',
}
const item: IndexedCommunityItem = {
  kind: 'pr', number: 24, title: 'other title', body: '', state: 'open', author: 'author',
  labels: [], assignees: [], changedPaths: [], stage: 'P2', updatedAt: '',
}
const ticket: OpenGoalTicketSummary = {
  ticketId: 'pr#24', stage: 'P2', title: item.title, requiredDeliverables: [], neededContribution: 'review',
}
const query = {
  kind: 'pr' as const, title: decision.summary, body: '', changedPaths: [],
  items: [], openTickets: [], decisions: [decision],
}

test('a decision alone or a same-number Issue never establishes an active PR', () => {
  assert.deepEqual(detectSubmissionCollisions(query), [])
  assert.deepEqual(detectSubmissionCollisions({
    ...query, items: [{ ...item, kind: 'issue' }], openTickets: [{ ...ticket, ticketId: 'issue#24' }],
    decisions: [{ ...decision, goalTicketId: 'issue#24' }],
  }), [])
})

test('terminal status overrides a stale open ticket without hiding an unrelated same-number Issue', () => {
  for (const state of ['closed', 'merged'] as const) {
    const hits = detectSubmissionCollisions({
      ...query, items: [{ ...item, state }, { ...item, kind: 'issue', title: query.title }],
      decisions: [{ ...decision, goalTicketId: ticket.ticketId }], openTickets: [ticket],
    })
    assert.deepEqual(hits.map(hit => hit.redirectGoalTicket?.ticketId), ['issue#24'])
  }
})

test('an ambiguous primary or an unrelated ticket binding cannot redirect to an open Issue', () => {
  const legacy: ConfirmedDecisionRecord = { ...decision, kind: 'flood_quarantine', goalTicketId: 'legacy' }
  assert.deepEqual(detectSubmissionCollisions({
    ...query, items: [{ ...item, kind: 'issue' }, { ...item, state: 'merged' }],
    decisions: [{ ...legacy, targets: [{ kind: 'issue', number: 24 }, { kind: 'pr', number: 24 }] }],
  }), [])
  for (const binding of [{ primaryIssueNumber: 25 }, { boundTargets: [{ kind: 'pr' as const, number: 24 }] }]) {
    assert.deepEqual(detectSubmissionCollisions({
      ...query, decisions: [legacy], openTickets: [{ ...ticket, ticketId: 'legacy', ...binding }],
    }), [])
  }
})

test('a closed Issue decision stays inactive even when the same-number PR remains open', () => {
  assert.deepEqual(detectSubmissionCollisions({
    ...query, items: [{ ...item, kind: 'issue', state: 'closed' }, item],
    decisions: [{ ...decision, kind: 'root_cause_dedup', goalTicketId: 'legacy' }],
    openTickets: [{ ...ticket, ticketId: 'legacy', primaryIssueNumber: 24 }],
  }), [])
})

test('an open typed primary or a matching active ticket can support a decision redirect', () => {
  const mixed: ConfirmedDecisionRecord = { ...decision, kind: 'flood_quarantine', targetKind: 'pr',
    targets: [{ kind: 'issue', number: 24 }, { kind: 'pr', number: 24 }] }
  const hits = detectSubmissionCollisions({
    ...query, items: [{ ...item, kind: 'issue', state: 'closed' }, item], decisions: [mixed],
  })
  assert.equal(hits[0]?.relation, 'confirmed_decision')
  assert.equal(hits[0]?.redirectGoalTicket?.ticketId, 'pr#24')
  assert.equal(detectSubmissionCollisions({ ...query, openTickets: [ticket] })[0]?.redirectGoalTicket?.neededContribution, 'review')
})

test('confirmed decisions cannot reintroduce quarantined items or the Issue fixed by the submitted PR', () => {
  assert.deepEqual(detectSubmissionCollisions({ ...query, items: [{ ...item, labels: ['needs-human-review'] }], openTickets: [ticket] }), [])
  assert.deepEqual(detectSubmissionCollisions({
    ...query, body: 'Fixes #24', items: [{ ...item, kind: 'issue' }],
    decisions: [{ ...decision, kind: 'root_cause_dedup' }],
  }), [])
})
