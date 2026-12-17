import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCordisPolicyEngineService, InMemoryPolicyStateStore, type SaForgeLike } from '../../policy-engine/src/index.ts'
import { CommunityMcpGatewayService, createSaPolicyEngineBridgeGatewayHost, GitcodeIdentityResolver, InMemoryAtomGitForge } from '../src/index.ts'

const fields = ['一、文档链接 （必填）', '二、问题文档片段 （必填）']
const body = `####  一、文档链接 （必填）
<!-- 请给出有问题的文档链接 -->

####  二、问题文档片段 （必填）
<!-- 请给出问题文档片段或截图 -->

💡 存在的问题（选填）`
const form = `name: Documentation|文档反馈
title: "[Documentation|文档反馈]: "
body:
  - type: markdown
    attributes:
      value: |
        Please fill in the following template.
  - type: textarea
    attributes:
      label:
      description: 提供尽可能多的信息描述产生了什么问题
      value: |
${body.replace(/^/gm, '        ')}
    validations:
      required: true`

function serviceFor(source: string, fallback = false) {
  const repoKey = 'org/docs'
  const stateStore = new InMemoryPolicyStateStore()
  const engine = createCordisPolicyEngineService({ defaultRepoKey: repoKey, defaultBranch: 'master', sourceMode: 'hybrid', stateStore })
  const forge: SaForgeLike = new InMemoryAtomGitForge(repoKey)
  forge.listDirectory = async dir => {
    const names = fallback
      ? (dir === '.gitcode/ISSUE_TEMPLATE' ? ['config.yml', 'broken.yml'] : [...Array.from({ length: 6 }, (_, i) => i + '.yml'), 'documentation.yml'])
      : ['invalid.yml', 'documentation.yml']
    return names.map(name => ({ name, type: 'file' as const, path: dir + '/' + name }))
  }
  forge.readFile = async path => path.endsWith('/documentation.yml') ? source : 'body: ['
  const host = createSaPolicyEngineBridgeGatewayHost({
    getRepository: () => repoKey, getPrimarySource: () => 'gitcode', getForge: () => forge,
    getPrecheckRules: () => ({ issueCheckEnabled: true, issueCheckBlockAccept: true }),
    policyEngine: {
      stateStore, service: { core: engine.core }, getCompiled: () => engine.getCompiled(repoKey),
      effectiveView: () => ({ repoKey, effectiveYaml: '', repoPolicy: { found: false, branch: 'master', commitSha: 'base' } }),
      listDrafts: () => [], isTicketTakenOver: () => false,
      startTakeover: () => { throw new Error('unexpected takeover') },
      resumeTakeover: () => { throw new Error('unexpected takeover') },
    },
  })
  return new CommunityMcpGatewayService({ host, auth: new GitcodeIdentityResolver({ repository: repoKey, allowDemoPersonas: true }) })
}

test('precheck uses required Markdown sections of an unlabeled textarea, never the next YAML property', async () => {
  const service = serviceFor(form)
  const login = 'demo-pat-zhangyujia77'
  const { contract } = await service.getPrecheckContract(login)
  assert.deepEqual(contract.issueRequiredSections, fields)
  assert.deepEqual(contract.issueTemplates, [{ name: 'Documentation|文档反馈', fileName: 'documentation.yml',
    titlePrefix: '[Documentation|文档反馈]:', requiredFields: fields }])
  const check = (body: string) => service.precheckSubmission(login, { kind: 'issue', title: '[Documentation|文档反馈]: 文档公式有误', body })
  const linked = body.replace('<!-- 请给出有问题的文档链接 -->', 'https://example.org/docs')
  for (const [text, missing] of [[body, fields], [linked + '\n这里是选填的修改建议', [fields[1]]]] as const) {
    const result = await check(text)
    assert.equal(result.readyToSubmit, false)
    const gap = result.findings.find(f => f.code === 'ISSUE_TEMPLATE_MISSING_FIELDS')
    assert.ok(gap)
    assert.deepEqual(gap.missingFields, missing)
    assert.ok(gap.message.includes(missing.join('、')))
    if (missing.length === 1) assert.ok(!gap.message.includes(fields[0]!))
  }
  assert.equal((await check(linked.replace('<!-- 请给出问题文档片段或截图 -->', '将索引范围写成了闭区间'))).readyToSubmit, true)
})

for (const multiple of [false, true]) test(`precheck validates every selected experience option (multiple=${multiple})`, async () => {
  const service = serviceFor(`name: Experience Request|体验需求
title: "[Experience Request|体验需求]: "
body:
  - type: dropdown
    attributes:
      label: 体验活动所处阶段
      multiple: ${multiple}
      options:
        - 感知学习（了解基础概念、查阅开发资料等）
        - 环境安装部署
        - 算子编译
    validations:
      required: true
  - type: dropdown
    attributes:
      label: 体验改进触点（问题出现在哪类内容或环节）
      options: [算子接口, 开发资料]
    validations:
      required: true
  - type: textarea
    attributes:
      label: 详细描述
    validations:
      required: true`)
  const login = 'demo-pat-zhangyujia77'
  const check = (stage: string, touch = '开发资料') => service.precheckSubmission(login, {
    kind: 'issue', title: '[Experience Request|体验需求]: 文档缺少示例',
    body: `### 体验活动所处阶段\n${stage}\n### 体验改进触点（问题出现在哪类内容或环节）\n${touch}\n### 详细描述\n缺少如何配置工具的示例。`,
  })
  const invalid = await check('算子调用')
  assert.equal(invalid.readyToSubmit, false)
  const gap = invalid.findings.find(f => f.code === 'ISSUE_TEMPLATE_MISSING_FIELDS')
  assert.match(gap?.message ?? '', /体验活动所处阶段/)
  assert.doesNotMatch(gap?.message ?? '', /体验改进触点/)
  assert.match(gap?.remediation ?? '', /算子编译/)
  assert.equal((await check('算子编译')).readyToSubmit, true)
  assert.equal((await check('算子编译', '其他触点')).readyToSubmit, false)
  assert.equal((await check('算子编译\n算子调用')).readyToSubmit, false)
  assert.equal((await check('感知学习（了解基础概念、查阅开发资料等）, 算子编译')).readyToSubmit, multiple)
  assert.equal((await check('环境安装部署\n算子编译')).readyToSubmit, multiple)
  const { contract } = await service.getPrecheckContract(login)
  assert.deepEqual(contract.issueTemplates?.[0]?.dropdowns?.[0], {
    label: '体验活动所处阶段', options: ['感知学习（了解基础概念、查阅开发资料等）', '环境安装部署', '算子编译'], multiple,
  })
})

test('precheck follows issue-check directory fallback and reads a valid seventh candidate', async () => {
  const service = serviceFor(form, true)
  const token = 'demo-pat-zhangyujia77'
  const { contract } = await service.getPrecheckContract(token)
  assert.deepEqual(contract.issueRequiredSections, fields)
  const check = (body: string) => service.precheckSubmission(token, {
    kind: 'issue', title: '[Documentation|文档反馈]: 文档公式有误', body,
  })
  const linked = body.replace('<!-- 请给出有问题的文档链接 -->', 'https://example.org/docs')
  assert.equal((await check(linked)).readyToSubmit, false)
  assert.equal((await check(linked.replace('<!-- 请给出问题文档片段或截图 -->', '索引范围写成了闭区间'))).readyToSubmit, true)
})
