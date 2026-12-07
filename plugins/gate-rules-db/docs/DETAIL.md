# 门禁失败判据库

把 `pipeline-skill` 的 `gate-failure-analysis/references/rules.json`（version 105）导入一个 SQLite 库，其他插件通过 `ctx.gateRules` 查询与匹配。

## 数据规模

| 大类 | 小类 | 规则 |
|---|---:|---:|
| 代码问题 `code` | 14 | — |
| 工程问题 `eng` | 8 | — |
| 环境问题 `env` | 9 | — |
| **合计** | **31** | **440** |

## 常用查询

```js
ctx.gateRules.stats()
ctx.gateRules.categories()
ctx.gateRules.subcategories('code')
ctx.gateRules.rules({ categoryId: 'env', limit: 20 })
ctx.gateRules.search('OBS')
ctx.gateRules.findFirst(logText, { jobName: 'Compile (linux)' })
```

## 匹配结果示例

日志里出现 `conflicting declaration of C function` 时：

```
code / compile_error / via log
pattern: conflicting declaration of C function
desc:    函数声明冲突(与 CANN 头文件已有声明不兼容…)
```

若 Job 名是 `UT_build`，同一条日志会被 `job_overrides` 改判为 `llt_compile_fail`。

## 限制

- 只有正则与优先级，没有模型推理；`generic` 规则默认不参与。
- `fallback_only` 小类不参与默认匹配。
- 数据库文件默认在 `<profile>/storages/gate-rules.db`；可用 `dbPath` 覆盖，`dataPath` 可指向新的规则文件以重新导入。
