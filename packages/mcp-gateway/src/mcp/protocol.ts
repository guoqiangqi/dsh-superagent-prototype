/**
 * Standard Model Context Protocol (MCP) JSON-RPC 2.0 Dispatcher (`McpProtocolDispatcher`).
 *
 * Implements role-adaptive tool discovery (`tools/list`), governed execution (`tools/call`),
 * read-only policy & progress resources (`resources/list`, `resources/read`), and workflow
 * prompts (`prompts/list`, `prompts/get`) over both stdio and Streamable HTTP (`/mcp`).
 */
import { z } from 'zod'
import { redactDiagnosticText } from '../gateway/desensitize.ts'
import { GatewayAuthError } from '../auth/gitcode-identity.ts'
import { CommunityMcpGatewayService, GatewayDomainError } from '../gateway/core-service.ts'
import { MCP_GATEWAY_VERSION, type ResolvedCommunityIdentity } from '../types.ts'

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id?: string | number | null
  readonly method: string
  readonly params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0'
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: {
    readonly code: number
    readonly message: string
    readonly data?: unknown
  }
}

interface McpToolDescriptor {
  readonly name: string
  readonly description: string
  readonly minRole: 'contributor' | 'committer' | 'maintainer'
  readonly allowCandidateObserver?: boolean
  readonly inputSchema: Record<string, unknown>
}

const ROLE_RANK: Readonly<Record<ResolvedCommunityIdentity['role'], number>> = {
  contributor: 1,
  committer: 3,
  maintainer: 4,
}

export const LIST_REPOSITORIES_TOOL: McpToolDescriptor = {
  name: 'community_list_repositories',
  description: '列出当前网关同等托管的所有社区仓库及当前登录账号在各仓库的治理角色（多仓模式下不存在默认仓，调用其他工具时可通过 X-Community-Repo 请求头或 repo 参数指定目标仓库）。',
  minRole: 'contributor',
  inputSchema: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
}

export const WORKSPACE_SUMMARY_TOOL: McpToolDescriptor = {
  name: 'community_workspace_summary',
  description: '跨仓全局聚合视图：无需指定单个仓库，一次性汇总当前账号在全部托管仓库中的待决审批、本人待办 Issue/PR 及未读动态知会红点（自动按各仓实际角色隔离权限）。',
  minRole: 'contributor',
  inputSchema: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
}

const NOTIFICATION_CATEGORIES = [
  'assigned_to_me',
  'co_review_paired',
  'contributor_appeal',
  'appeal_resolved',
  'author_updated_ready_for_rereview',
  'pr_review_feedback',
  'pr_ready_to_merge',
  'pr_merge_conflict',
  'direct_mention_reply',
  'linked_item_progress',
  'check_remediation_required',
  'triage_assigned_author',
  'submission_received',
  'item_activity_digest',
  'ci_failure_alert',
  'gate_unblocked_progress',
  'sla_timeout_escalation',
  'quota_overflow_reroute',
  'lifecycle_terminal',
  'governance_decision_sync',
  'ops_health_alert',
] as const

const NotificationCategorySchema = z.enum(NOTIFICATION_CATEGORIES)

const MCP_TOOLS: readonly McpToolDescriptor[] = [
  { name: 'community_get_item_journey', description: '读取具体 Issue/PR 的协作轨迹与当前角色可见的决策依据。', minRole: 'contributor',
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['issue', 'pr'], description: '事项类型：issue 或 pr' }, number: { type: 'integer', minimum: 1, description: 'Issue 或 PR 编号' } }, required: ['kind', 'number'], additionalProperties: false } },
  {
    name: 'community_whoami',
    description: '查看当前平台认证身份、在目标仓的统一治理角色（contributor / committer / maintainer，及只读 isAdmin 标记）与原位协同权限边界（与管理员运维后台物理隔离）。',
    minRole: 'contributor',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'community_get_precheck_contract',
    description: '拉取目标仓受保护主干分支当前生效的只读公开仓规契约快照（Issue 必填要素、PR 门禁要求、按目录挂载的 Skill/SDD 设计规格及必测 CI / NPU 实机标签）。',
    minRole: 'contributor',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'community_precheck_submission',
    description: '在提交 Issue 或推送 PR 前执行本地原位预检：校验必填模板、关联 Issue 要求、敏感文件与新增 diff 行硬编码密钥（零明文回显）、匹配必测 NPU 门禁，并检索公开 Fact/Decision 与在途社区 Issue/PR 查重避撞。',
    minRole: 'contributor',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['issue', 'pr'], description: '拟提交类型：issue 或 pr' },
        title: { type: 'string', description: '拟提交标题' },
        body: { type: 'string', description: '拟提交正文描述' },
        targetBranch: { type: 'string', description: '目标分支名（默认 master）' },
        changedPaths: { type: 'array', items: { type: 'string' }, description: 'PR 改动文件相对路径列表' },
        addedDiffPreview: { type: 'string', description: '可选本地 git diff 新增行片段，用于前置密钥扫描（绝不回显明文）' },
      },
      required: ['kind', 'title', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'community_my_work_status',
    description: '非刷屏进度透明查询：查看当前登录开发者名下 Issue / PR 的工作流阶段、等待原因、差额审批角色、待补实机回执及误拦复议入口。',
    minRole: 'contributor',
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'integer', description: '可选指定 Issue 或 PR 编号；不填则返回本人全部在途事项' },
        kind: { type: 'string', enum: ['issue', 'pr'], description: '同号事项按类型区分' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'community_my_notifications',
    description: '主动拉取当前账号的「动态知会」信息流，每条消息均携带核心摘要与 actionIntent 性质标签（fyi=仅知会无需下一步动作；decision=需维护者决策；modify=需修改或补充处理），支持按事件类型或 actionIntent 筛选。',
    minRole: 'contributor',
    inputSchema: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          enum: [...NOTIFICATION_CATEGORIES],
          description: '可选按知会事件类型筛选',
        },
        actionIntent: {
          type: 'string',
          enum: ['fyi', 'decision', 'modify'],
          description: '可选按动作性质筛选：fyi（仅知会，无需操作）、decision（需维护者决策）、modify（需修改/处理）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'community_submit_appeal',
    description: '贡献者针对被风控隔离（needs-human-review）、判重（duplicate）或规范检查拦截的本人 Issue / PR 提交结构化复议与反例依据，直接推送至维护者待决审批与动态知会队列申请放行。',
    minRole: 'contributor',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['issue', 'pr'], description: '申诉目标类型：issue 或 pr' },
        number: { type: 'integer', description: '本人提交的 Issue 或 PR 编号' },
        reason: { type: 'string', description: '复议核心理由（至少 6 个字符，严禁包含密钥或 Token）' },
        counterExample: { type: 'string', description: '可选反例证据或独立根因对比说明' },
      },
      required: ['kind', 'number', 'reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'community_diagnose_my_pr_ci',
    description: '拉取本人指定 PR 的脱敏门禁/CI 失败归因（命中 gate-rules-db 规则、涉事文件与修复建议），供当前 Coding Agent 直接在本地工作区修复。',
    minRole: 'contributor',
    inputSchema: {
      type: 'object',
      properties: {
        prNumber: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: '本人提交的 PR 编号' },
      },
      required: ['prNumber'],
      additionalProperties: false,
    },
  },
  {
    name: 'community_maintainer_inbox',
    description: '按维护者注意力令牌桶配额拉取待决事项收件箱：包含异常刷单洪峰短路批次卡、同根 Issue 归并候选卡、多竞争 PR 选稿与陪审配对卡，以及 PolicyGatedForge 暂存的 Draft 待审草稿箱（带观察期陪审标签的 Contributor 为只读陪审视图）。',
    minRole: 'committer',
    allowCandidateObserver: true,
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'community_inspect_policy',
    description: '只读检视目标仓三层继承策略快照：L-Sys 系统硬红线、L-Org 社区底线插件与防过载/防误拦对称熔断护栏、L-Repo 仓库生效配置及跨仓 cann/community SIG 名册摘要。',
    minRole: 'contributor',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'community_review_draft',
    description: '维护者对当前治理步骤给出最终评审结论：认可程序分析结果直接执行，或修改结论/标签/指派人/评审级别/正文后执行，也可选择解除门禁放行或跳过平台外发，确保流程绝不堵塞。',
    minRole: 'committer',
    inputSchema: {
      type: 'object',
      properties: {
        actionId: { type: 'string', description: '待审草稿的 actionId（如 egress-1）' },
        decision: { type: 'string', enum: ['approve', 'discard'], description: '提交最终评审结论 (approve) 或否决跳过 (discard)' },
        finalOutcome: { type: 'string', description: '可选最终结论代码（如 confirm_block / pass_and_continue / allow_bypass / keep_all_linked / close_current / keep_independent / confirm_duplicate / keep_open / publish）' },
        editedBody: { type: 'string', description: '可选微调后的回复正文（严禁包含内部信用分）' },
        addLabels: { type: 'string', description: '可选修改后的待添加标签（逗号分隔）' },
        removeLabels: { type: 'string', description: '可选修改后的待移除标签（逗号分隔）' },
        assigneeLogin: { type: 'string', description: '可选修改后的指派对象账号' },
        reviewEvent: { type: 'string', description: '可选修改后的 PR 评审结论（COMMENT / REQUEST_CHANGES / APPROVE）' },
        verdictResult: { type: 'string', description: '可选修改后的结构化检查/判定结论' },
        conclusionReason: { type: 'string', description: '可选修改后的核心结论与依据说明' },
        nextStep: { type: 'string', description: '可选修改后的下一步建议' },
        note: { type: 'string', description: '可选维护者评审备注' },
        skipPublicWrite: { type: 'boolean', description: '是否仅记录结论并推进流程、不向平台发帖' },
      },
      required: ['actionId', 'decision'],
      additionalProperties: false,
    },
  },
  {
    name: 'community_confirm_decision',
    description: '维护者原位拍板工程决定：确认同根 Issue 归并 Decision（或排除异根保持独立）、确认多竞争 PR 选稿并指派导师+候补陪审、确认异常洪峰隔离或授予 guard-override 豁免，全部经 PolicyGatedForge 回写原帖。',
    minRole: 'committer',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '待决卡片 ID（如 CARD-DEDUP-10811）' },
        action: {
          type: 'string',
          enum: [
            'confirm_dedup_decision',
            'close_current_duplicate_decision',
            'keep_independent_decision',
            'confirm_pr_selection',
            'assign_with_co_reviewer',
            'batch_quarantine_confirm',
            'grant_guard_override',
          ],
        },
        note: { type: 'string', description: '可选维护者补充决策说明' },
      },
      required: ['cardId', 'action'],
      additionalProperties: false,
    },
  },
  {
    name: 'community_preempt_takeover',
    description: '第 1 控制抢占通道（preempt）：正式维护者一键紧急接管并冻结指定社区 Issue 或 PR（initiate），立即暂停自动处理与外发写入；或在人工核清后显式恢复受控推进（resume）。',
    minRole: 'maintainer',
    inputSchema: {
      type: 'object',
      properties: {
        targetKind: { type: 'string', enum: ['issue', 'pr'], description: '社区目标类型：issue 或 pr（推荐与 targetNumber 配合使用）' },
        targetNumber: { type: 'integer', description: '社区 Issue 或 PR 编号（如 10）' },
        targetRef: { type: 'string', description: '社区目标引用简写（如 issue#10 或 pr#42）' },
        ticketId: { type: 'string', description: '兼容旧版调用的目标标识（如 issue#10 或 pr#42）' },
        mode: { type: 'string', enum: ['initiate', 'resume'], description: '发起人工接管冻结 (initiate) 或解除冻结恢复 (resume)' },
        reason: { type: 'string', description: '可选接管或恢复说明' },
      },
      required: ['mode'],
      additionalProperties: false,
    },
  },
  {
    name: 'community_validate_repo_policy_draft',
    description: '对拟修改的 .community-workflow/policy.yaml 文本执行 RepoPolicySchema 白名单校验、L-Org 底线裁剪检查与 retroactive 在途影响 Diff 预检，生成合规 YAML 草稿供人工提 PR（遵守 SA-COMP-06 绝不自动修改或推送仓库文件）。',
    minRole: 'committer',
    inputSchema: {
      type: 'object',
      properties: {
        yamlText: { type: 'string', description: '待校验的 .community-workflow/policy.yaml 完整 YAML 文本' },
      },
      required: ['yamlText'],
      additionalProperties: false,
    },
  },
]

const PrecheckArgsSchema = z.object({
  kind: z.enum(['issue', 'pr']),
  title: z.string(),
  body: z.string(),
  targetBranch: z.string().optional(),
  changedPaths: z.array(z.string()).optional(),
  addedDiffPreview: z.string().optional(),
})

export function listMcpToolsForRank(
  rank: number,
  options?: { readonly includeRepoArg?: boolean | 'optional'; readonly includeListReposTool?: boolean },
): Array<{ readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown> }> {
  const repoProp = {
    repo: { type: 'string', minLength: 1, description: '目标仓库，建议填写 platform:owner/repo，也可传 owner/repo 或项目 ID。' },
    repository: { type: 'string', minLength: 1, description: 'repo 的别名，可与 platform 一起指定目标仓库。' },
    platform: { type: 'string', enum: ['github', 'gitcode', 'atomgit'], description: '与 repo 或 repository 一起指定平台，跨平台同名仓必须明确平台。' },
  }
  const requireRepo = { anyOf: [{ required: ['repo'] }, { required: ['repository'] }] }
  const tools = MCP_TOOLS
    .filter(t => rank >= (t.allowCandidateObserver ? 2 : ROLE_RANK[t.minRole]))
    .map(({ name, description, inputSchema }) => {
      if (!options?.includeRepoArg) return { name, description, inputSchema }
      const origProps = (inputSchema.properties && typeof inputSchema.properties === 'object')
        ? inputSchema.properties as Record<string, unknown>
        : {}
      return {
        name,
        description,
        inputSchema: {
          ...inputSchema,
          properties: { ...repoProp, ...origProps },
          ...(options.includeRepoArg === true ? requireRepo : { dependentSchemas: { platform: requireRepo } }),
        },
      }
    })
  if (options?.includeListReposTool) {
    return [
      {
        name: LIST_REPOSITORIES_TOOL.name,
        description: LIST_REPOSITORIES_TOOL.description,
        inputSchema: LIST_REPOSITORIES_TOOL.inputSchema,
      },
      {
        name: WORKSPACE_SUMMARY_TOOL.name,
        description: WORKSPACE_SUMMARY_TOOL.description,
        inputSchema: WORKSPACE_SUMMARY_TOOL.inputSchema,
      },
      ...tools,
    ]
  }
  return tools
}

export function listMcpPromptsForRank(rank: number, selector?: 'required' | 'optional') {
  const repoArgs = selector ? [{
    name: 'repo',
    description: '目标仓库，如 github:owner/repo 或 gitcode:owner/repo。传入时覆盖连接指定的仓库。',
    required: selector === 'required',
  }] : []
  return [
    {
      name: 'precheck-before-pr',
      description: '推送代码前拉取仓规快照、检查敏感信息并检索在途工作',
      arguments: [
        ...repoArgs,
        { name: 'title', description: '拟提交 PR 标题', required: true },
        { name: 'changedPaths', description: '逗号分隔的改动文件路径', required: false },
      ],
    },
    {
      name: 'fix-my-pr-ci',
      description: '拉取本人 PR 的脱敏 CI 诊断与关联规格，在本地完成修复',
      arguments: [
        ...repoArgs,
        { name: 'prNumber', description: '本人 PR 的正整数编号，省略时先查询本人在途 PR。', required: false },
      ],
    },
    ...(rank >= ROLE_RANK.committer ? [{
      name: 'triage-maintainer-inbox',
      description: '按维护者注意力配额汇总待决卡片与待审草稿，逐项辅助拍板',
      arguments: repoArgs,
    }] : []),
  ]
}

export function roleRankOf(viewerOrRole: Pick<ResolvedCommunityIdentity, 'role' | 'candidateObservation'> | ResolvedCommunityIdentity['role']): number {
  if (typeof viewerOrRole === 'string') {
    return ROLE_RANK[viewerOrRole]
  }
  if (viewerOrRole.role === 'contributor' && viewerOrRole.candidateObservation) {
    return 2
  }
  return ROLE_RANK[viewerOrRole.role]
}

export class McpProtocolDispatcher {
  private readonly service: CommunityMcpGatewayService

  constructor(service: CommunityMcpGatewayService) {
    this.service = service
  }

  /**
   * Handles one JSON-RPC 2.0 request or notification.
   * Returns `null` for notifications (messages without `id`).
   */
  async dispatch(message: unknown, token: string | undefined, multiRepo = false): Promise<JsonRpcResponse | null> {
    if (!message || typeof message !== 'object') {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC request payload' },
      }
    }
    const req = message as JsonRpcRequest
    const hasId = Object.prototype.hasOwnProperty.call(req, 'id') && req.id !== undefined
    const id = req.id ?? null

    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return hasId
        ? { jsonrpc: '2.0', id, error: { code: -32600, message: 'Malformed JSON-RPC 2.0 envelope' } }
        : null
    }

    // Notifications (e.g., `notifications/initialized`, `notifications/cancelled`) require no response
    if (!hasId || req.method.startsWith('notifications/')) {
      return null
    }

    try {
      const result = await this.handleMethod(req.method, req.params ?? {}, token, multiRepo)
      return { jsonrpc: '2.0', id, result }
    } catch (error) {
      if (error instanceof z.ZodError) {
        const issues = error.issues.map(i => ({ path: i.path.join('.'), message: i.message }))
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: `Invalid params: ${issues.map(i => `${i.path || '<root>'}: ${i.message}`).join('; ')}`,
            data: { code: 'INVALID_PARAMS', issues },
          },
        }
      }
      if (error instanceof GatewayAuthError) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32001, message: error.message, data: { code: error.code, status: error.statusCode } },
        }
      }
      if (error instanceof GatewayDomainError) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32003, message: error.message, data: { code: error.code, status: error.statusCode, ...(error.details ? { details: error.details } : {}) } },
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }

  private async handleMethod(
    method: string,
    params: Record<string, unknown>,
    token: string | undefined,
    multiRepo: boolean,
  ): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        const clientVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26'
        const supported = ['2025-03-26', '2024-11-05']
        const protocolVersion = supported.includes(clientVersion) ? clientVersion : '2024-11-05'
        return {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: {
            name: '@community-workflows/mcp-gateway',
            version: MCP_GATEWAY_VERSION,
          },
          instructions: '面向开源社区贡献者与维护者的原位无感协同 MCP 网关（按个人平台身份自适应暴露预检避撞、进度诊断、Draft 原位审发与 Decision 拍板工具；与管理员后台物理权限隔离）。',
        }
      }

      case 'ping':
        return {}

      case 'tools/list': {
        const viewer = await this.service.authenticate(token)
        return {
          tools: listMcpToolsForRank(roleRankOf(viewer), multiRepo
            ? { includeRepoArg: 'optional', includeListReposTool: true }
            : undefined),
        }
      }

      case 'tools/call': {
        const toolName = typeof params.name === 'string' ? params.name : ''
        const rawArgs = (params.arguments && typeof params.arguments === 'object')
          ? params.arguments as Record<string, unknown>
          : {}
        const output = await this.invokeTool(toolName, rawArgs, token)
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(output, null, 2),
            },
          ],
          structuredContent: output,
          isError: false,
        }
      }

      case 'resources/list': {
        await this.service.authenticate(token)
        return {
          resources: [
            {
              uri: 'community://policy/precheck-contract',
              name: '目标仓生效公开预检契约快照',
              description: '受保护主干生效的 Issue 模板要素、PR 门禁、挂载 Skill/SDD 与必测 NPU 标签',
              mimeType: 'application/json',
            },
            {
              uri: 'community://policy/three-tier-hierarchy',
              name: '三层继承策略只读视图 (L-Sys / L-Org / L-Repo)',
              description: '系统安全红线、社区底线插件与本仓四态出口及 SIG 名册快照',
              mimeType: 'application/json',
            },
            {
              uri: 'community://work/my-status',
              name: '本人相关 Issue/PR 透明进度与诊断',
              description: '当前账号名下事项的等待原因、差额审批角色与脱敏 CI 诊断',
              mimeType: 'application/json',
            },
            {
              uri: 'community://work/my-notifications',
              name: '本人动态知会信息流（指派 / 评审 / 整改 / 终态同步）',
              description: '当前登录账号按角色聚合的主动知会事件列表',
              mimeType: 'application/json',
            },
          ],
        }
      }

      case 'resources/read': {
        const uri = typeof params.uri === 'string' ? params.uri : ''
        let payload: unknown
        if (uri === 'community://policy/precheck-contract') {
          payload = await this.service.getPrecheckContract(token)
        } else if (uri === 'community://policy/three-tier-hierarchy') {
          payload = await this.service.inspectPolicyHierarchy(token)
        } else if (uri === 'community://work/my-status') {
          payload = await this.service.getMyWorkStatus(token)
        } else if (uri === 'community://work/my-notifications') {
          payload = await this.service.getRoleNotifications(token)
        } else {
          throw new GatewayDomainError(404, 'RESOURCE_NOT_FOUND', `未知的 MCP 资源 URI: ${uri}`)
        }
        return {
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify(payload, null, 2),
            },
          ],
        }
      }

      case 'prompts/list': {
        const viewer = await this.service.authenticate(token)
        return { prompts: listMcpPromptsForRank(roleRankOf(viewer), multiRepo ? 'optional' : undefined) }
      }

      case 'prompts/get': {
        const viewer = await this.service.authenticate(token)
        const name = typeof params.name === 'string' ? params.name : ''
        const args = (params.arguments && typeof params.arguments === 'object')
          ? params.arguments as Record<string, string>
          : {}
        const platform = viewer.platform ?? 'gitcode'
        const targetCtx = `目标 platform=${platform}，repository=${viewer.repository}。`
          + (multiRepo ? `每次调用单仓工具时请传入 repo=${platform}:${viewer.repository}。` : '')
        if (name === 'precheck-before-pr') {
          const title = redactDiagnosticText(String(args.title ?? ''))
          const paths = redactDiagnosticText(String(args.changedPaths ?? ''))
          return {
            description: '提交前原位仓规预检与查重避撞',
            messages: [{
              role: 'user',
              content: {
                type: 'text',
                text: `${targetCtx}请先调用 community_get_precheck_contract 获取仓规，核对拟提交 PR 的真实标题和正文，缺失时请向我确认。标题参考「${title || '待确认'}」，改动路径参考「${paths || '请从本地 Git 变更中获取'}」。`
                  + '请在本地检查新增代码中的敏感信息，再调用 community_precheck_submission，传入 kind=pr、title、body 和路径数组 changedPaths。需要检查新增行时仅提供可安全共享的 addedDiffPreview。列出阻塞项和关联的在途事项，协助我在本地修正。',
              },
            }],
          }
        }
        if (name === 'fix-my-pr-ci') {
          const rawPrNumber = String(args.prNumber ?? args.pr_number ?? '').trim()
          const prNumber = /^\d+$/.test(rawPrNumber) ? Number(rawPrNumber) : NaN
          return {
            description: '原位诊断并修复本人 PR 门禁失败',
            messages: [{
              role: 'user',
              content: {
                type: 'text',
                text: Number.isSafeInteger(prNumber) && prNumber > 0
                  ? `${targetCtx}请调用 community_diagnose_my_pr_ci（prNumber=${prNumber}）和 community_get_precheck_contract，读取门禁失败原因与该目录必须遵守的规范，定位本地代码并完成修复与单测验证。`
                  : `${targetCtx}请先调用 community_my_work_status 查询本人在途 PR。若有多条请让我选择，找不到时告知我并停止。确认编号后用 prNumber 调用 community_diagnose_my_pr_ci，再调用 community_get_precheck_contract 核对该目录必须遵守的规范，在本地修复并运行单测。`,
              },
            }],
          }
        }
        if (name === 'triage-maintainer-inbox') {
          if (ROLE_RANK[viewer.role] < ROLE_RANK.committer) {
            throw new GatewayDomainError(
              403,
              'MCP_PROMPT_FORBIDDEN',
              `当前账号 @${viewer.login} (${viewer.role}) 无权读取维护者专属 Prompt "${name}"。`,
            )
          }
          return {
            description: '维护者配额内待决事项原位审阅与拍板',
            messages: [{
              role: 'user',
              content: {
                type: 'text',
                text: `${targetCtx}请调用 community_maintainer_inbox 拉取我的待决卡片与待审草稿，按优先级列出每项的核心证据、风险与建议动作。未经我明确确认，请勿调用写入工具。`,
              },
            }],
          }
        }
        throw new GatewayDomainError(404, 'PROMPT_NOT_FOUND', `未知的 MCP Prompt: ${name}`)
      }

      default:
        throw new GatewayDomainError(404, 'MCP_METHOD_NOT_FOUND', `不支持的 MCP 方法: ${method}`)
    }
  }

  private async invokeTool(
    toolName: string,
    args: Record<string, unknown>,
    token: string | undefined,
  ): Promise<unknown> {
    switch (toolName) {
      case 'community_get_item_journey': {
        const parsed = z.object({ kind: z.enum(['issue', 'pr']), number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict().parse(args)
        return this.service.getItemDecisionView(token, parsed.kind, parsed.number)
      }
      case 'community_whoami':
        return { viewer: await this.service.authenticate(token) }

      case 'community_get_precheck_contract':
        return this.service.getPrecheckContract(token)

      case 'community_precheck_submission': {
        const parsed = PrecheckArgsSchema.parse(args)
        return this.service.precheckSubmission(token, parsed)
      }

      case 'community_my_work_status': {
        const num = typeof args.number === 'number' ? args.number : undefined
        const kind = args.kind === undefined ? undefined : z.enum(['issue', 'pr']).parse(args.kind)
        return this.service.getMyWorkStatus(token, num, kind)
      }

      case 'community_my_notifications': {
        const feed = await this.service.getRoleNotifications(token)
        const rawCategory = typeof args.category === 'string' ? args.category.trim() : ''
        const rawIntent = typeof args.actionIntent === 'string' ? args.actionIntent.trim() : ''
        if (!rawCategory && !rawIntent) return feed
        const category = rawCategory ? NotificationCategorySchema.parse(rawCategory) : undefined
        const actionIntent = rawIntent ? z.enum(['fyi', 'decision', 'modify']).parse(rawIntent) : undefined
        const filtered = feed.items.filter(item =>
          (!category || item.category === category)
          && (!actionIntent || (item.actionIntent ?? 'fyi') === actionIntent),
        )
        return {
          ...feed,
          totalCount: filtered.length,
          urgentPopupCount: filtered.filter(n => n.deliveryLevel === 'urgent_popup' && !feed.acknowledgedIds?.includes(n.notificationId)).length,
          unreadDotCount: filtered.filter(n => n.deliveryLevel === 'unread_dot' && !feed.acknowledgedIds?.includes(n.notificationId)).length,
          actionNeededCount: filtered.filter(n => n.severity === 'action_needed').length,
          items: filtered,
        }
      }

      case 'community_submit_appeal': {
        const schema = z.object({
          kind: z.enum(['issue', 'pr']),
          number: z.number().int().positive(),
          reason: z.string().min(6),
          counterExample: z.string().optional(),
        })
        const parsed = schema.parse(args)
        return this.service.submitContributorAppeal(token, parsed)
      }

      case 'community_diagnose_my_pr_ci': {
        const prNumber = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).parse(args.prNumber)
        const status = await this.service.getMyWorkStatus(token, prNumber)
        const found = status.items.find(i => i.kind === 'pr' && i.number === prNumber)
        if (!found) {
          throw new GatewayDomainError(
            404,
            'OWN_PR_NOT_FOUND',
            `未在当前账号 (@${status.viewer.login}) 名下找到 PR #${prNumber}（贡献者仅可拉取本人 PR 的详细门禁诊断）。`,
          )
        }
        return {
          viewer: status.viewer,
          prNumber: found.number,
          title: found.title,
          stage: found.stage,
          waitingReason: found.waitingReason,
          missingVerificationReceipts: found.missingVerificationReceipts,
          ciDiagnosis: found.ciDiagnosis ?? null,
        }
      }

      case 'community_maintainer_inbox':
        return this.service.getMaintainerInbox(token)

      case 'community_inspect_policy':
        return this.service.inspectPolicyHierarchy(token)

      case 'community_review_draft': {
        const parsed = z.object({
          actionId: z.string().min(1),
          decision: z.enum(['approve', 'discard']).default('approve'),
          editedBody: z.string().optional(),
          finalOutcome: z.string().optional(),
          addLabels: z.string().optional(),
          removeLabels: z.string().optional(),
          assigneeLogin: z.string().optional(),
          reviewEvent: z.string().optional(),
          verdictResult: z.string().optional(),
          conclusionReason: z.string().optional(),
          nextStep: z.string().optional(),
          note: z.string().optional(),
          skipPublicWrite: z.boolean().optional(),
        }).parse(args)
        return this.service.reviewHeldDraft(token, parsed)
      }

      case 'community_confirm_decision': {
        const parsed = z.object({
          cardId: z.string().min(1),
          action: z.enum([
            'confirm_dedup_decision',
            'close_current_duplicate_decision',
            'keep_independent_decision',
            'confirm_pr_selection',
            'assign_with_co_reviewer',
            'batch_quarantine_confirm',
            'grant_guard_override',
          ]),
          note: z.string().optional(),
        }).parse(args)
        return this.service.confirmCardDecision(token, parsed)
      }

      case 'community_preempt_takeover': {
        const parsed = z.object({
          targetKind: z.enum(['issue', 'pr']).optional(),
          targetNumber: z.number().int().positive().optional(),
          targetRef: z.string().min(1).optional(),
          ticketId: z.string().min(1).optional(),
          mode: z.enum(['initiate', 'resume']),
          reason: z.string().optional(),
        }).refine(
          data => Boolean((data.targetKind && data.targetNumber) || data.targetRef || data.ticketId),
          { message: '必须指定社区目标（targetKind + targetNumber 或 targetRef，如 issue#10 / pr#42）' },
        ).parse(args)
        return this.service.preemptTakeover(token, parsed)
      }

      case 'community_validate_repo_policy_draft': {
        const parsed = z.object({
          yamlText: z.string(),
        }).parse(args)
        return this.service.validateRepoPolicyDraft(token, parsed.yamlText)
      }

      default:
        throw new GatewayDomainError(404, 'UNKNOWN_MCP_TOOL', `未知的 MCP 工具: ${toolName}`)
    }
  }
}
