// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, all, find, tab, click, text } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

const item = {
  candidateId: 'c-approval', repoKey: 'owner/repo', subStoreId: 'criterion.code_review_rule',
  slotId: 'pr.code-review', sourcePlugin: 'review', scopePaths: ['ops/tile.cc'],
  summary: '核对算子边界检查', payload: { prNumber: 42 }, status: 'pending', createdAt: '2026-12-14T00:00:00Z',
} as const

async function openReview() {
  await mount()
  await click(tab(zh['tab.policy-center']))
  await click(find(zh.policyCenterSectionDecisions, '[role="tab"]'))
  const runtime = all('button').find(b => b.textContent?.startsWith(zh.policyCenterTabRuntime))
  expect(runtime).toBeTruthy()
  await click(runtime!)
}

it('shows the reviewer and scope, omits other repositories, and posts no editable login on confirmation', async () => {
  server.criteria = { reviewerLogin: 'alice', reviewableIds: ['c-approval'], items: [
    item, { ...item, candidateId: 'other', repoKey: 'other/repo', summary: '不应在本仓出现' },
  ] }
  await openReview()
  expect(text()).toContain('@alice')
  expect(text()).toContain('ops/tile.cc')
  expect(text()).not.toContain('不应在本仓出现')
  expect(text()).toContain('prNumber')
  await click('确认入库')
  expect(server.requests.find(r => r.path === 'policy/criteria/c-approval/confirm')).toMatchObject({ body: { repoKey: item.repoKey } })
  expect(text()).not.toContain(item.summary)
  expect(text()).toContain('已由维护者确认')
})

it('disables approvals without a reviewer and confirms project-wide flag changes before posting', async () => {
  server.criteria = { reviewableIds: [], items: [item] }
  server.canEditFeatureFlags = true
  await openReview()
  expect((find('驳回') as HTMLButtonElement).disabled).toBe(true)
  expect((find('确认入库') as HTMLButtonElement).disabled).toBe(true)
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
  try {
    const toggle = find('开启')
    await click(toggle)
    expect(server.requests.some(r => r.path === 'policy/feature-flags')).toBe(false)
    await click(toggle)
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('全部绑定仓库'))
    expect(server.requests.find(r => r.path === 'policy/feature-flags')?.body).toEqual({ sandboxReproExecution: true })
    expect(text()).toContain('已开启')
  } finally { confirm.mockRestore() }
})
