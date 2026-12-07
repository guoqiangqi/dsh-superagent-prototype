# gate-rules-db

把 `pipeline-skill` 仓库里的门禁失败判据（`gate-failure-analysis/references/rules.json`，version 105）导入 SQLite，并以 `ctx.gateRules` 服务提供给其他插件。

- 来源：<https://gitcode.com/tanghaoran7/pipeline-skill/blob/main/gate-failure-analysis/references/rules.json>
- 数据：3 个大类、31 个小类、440 条规则
- 数据库：默认 `<profile>/storages/gate-rules.db`（WAL），可用行配置 `dbPath` 覆盖
- 导入：数据文件的 `version` 或 sha256 变化时自动重建；否则复用已有库

## 表结构

```
gate_meta         (key, value)                       -- rules_version / checksum / imported_at / invalid_patterns
gate_categories   (id, label, color, hint, position)
gate_subcategories(id, category_id, label, job_pattern, job_overrides, fallback_only, position)
gate_rules        (id, subcategory_id, position, pattern, description, generic, auto, context_flag)
```

## 服务 API（`ctx.gateRules`）

| 方法 | 说明 |
|---|---|
| `stats()` | 版本、类别/小类/规则数、无效正则数、导入时间 |
| `categories()` | 三个大类（id/label/color/hint） |
| `subcategories(categoryId?)` | 小类列表（含 `job_pattern`、`fallback_only`） |
| `rules({subcategoryId?, categoryId?, limit?, offset?})` | 规则分页，按文档顺序 |
| `search(text, {limit?})` | 在 pattern 与 description 上做 LIKE 搜索 |
| `match(logText, {jobName?, includeGeneric?})` | 每个小类取首条命中；无日志命中时按 `job_pattern` 兜底；命中后按 `job_overrides` 改判 |
| `findFirst(logText, opts?)` | 按「大类 → 小类 position」顺序返回第一条结果 |

`match` 返回的每条结果形如：

```js
{
  category: 'code', categoryLabel: '代码问题',
  subcategory: 'compile_error', subcategoryLabel: '编译错误',
  via: 'log' | 'job' | 'override',
  pattern: 'conflicting declaration of C function',
  description: '函数声明冲突(…）',
  generic: false,
  // via === 'override' 时另有 overriddenFrom
}
```

## 匹配语义（与源数据一致的部分）

- 规则顺序即优先级，同一小类内**首条命中**生效。
- `generic` 规则是「总结性报错」，默认跳过，只在 `includeGeneric: true` 时参与。
- `fallback_only` 的小类在时向前回溯时跳过，本服务默认不参与匹配。
- `job_pattern` 在日志未命中时按 Job 名兜底；`job_overrides` 在命中后按 Job 名细化改判。
- 源数据使用 Python 风格的 `(?i)` 前缀，导入时被转换为 JS 的 `i` 标志（否则 7 条规则与全部 job_pattern 都无法编译）。

## 其他插件调用

```js
export const inject = ['gateRules']

export function apply(ctx) {
  const hit = ctx.gateRules.findFirst(logText, { jobName: 'Compile (linux)' })
  if (hit) ctx.logger('my-plugin').info('gate failure: %s / %s', hit.category, hit.subcategory)
}
```

## 限制

- 不做语义判断，只做正则首条命中；复杂日志仍需要人或模型复核。
- 规则库随插件版本更新：换数据文件后重启插件即可重建。
- 单进程写入；不要让多个 profile 指向同一个数据库文件。
