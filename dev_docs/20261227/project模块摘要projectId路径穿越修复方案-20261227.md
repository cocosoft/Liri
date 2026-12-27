# project 模块摘要 projectId 路径穿越修复方案

- Issue:
  - [#1501](https://github.com/cocosoft/Liri/issues/1501) `[bug][project] SessionSummarizer.summarize 未校验 session metadata.projectId，../ 可路径穿越写入摘要`
- 日期：2026-12-27
- 关联文件：
  - `app/src/chat/services/SessionSummarizer.ts`
  - `app/tests/project/projectSummariesRetention.test.ts`

## 1. 目标与根因

SessionSummarizer.summarize() 直接把 `session.metadata?.projectId` 用于 `join(resolveDataDir(),'projects',projectId)` 并 mkdir/writeFile；未校验类型与路径安全。当 metadata.projectId 为 `../evil` 等时会在项目目录外创建目录并写 summaries.json，存在路径穿越/任意目录写入；与 handler 层 isSafeProjectId 口径不一致。

**成功标准**：新增本地 isSafeProjectId（string 非空、不含 `/`、`\`、`..`）；summarize 入口对非字符串/非法 projectId 记录 warn 并直接 return（不触发迁移、不建目录/写文件）；补测试验证 dataDir 外目录不创建。

## 2. 实施原则

- 不合法/非字符串 projectId 统一跳过，不影响其他会话；
- 保留裸数字/空值的静默返回语义，非法字符串 warn；
- 与既有 handlers 的 isSafeProjectId 判定逐项一致。

## 3. 任务分解

### Task 1（RED）：补测试

`projectSummariesRetention.test.ts` 新增用例：metadata.projectId=`../evil-summary-<ts>`（3 条消息）调用 summarize；断言 join(dataDir, evil-summary-<ts>) 目录与 summaries.json 均不存在。

先运行 `cd app && bun test tests/project/projectSummariesRetention.test.ts` 确认 RED（目录被创建）。

### Task 2（GREEN）：实现安全校验

- 新增 isSafeProjectId；summarize 入口 rawProjectId 仅 string 取值并在 truthy 后做 safe 校验，非法 warn return。

### Task 3：验证与收尾

- project + handler 相关测试（101 examples）
- 修改文件 ESLint 0 errors / 0 warnings
- app `tsc --noEmit` 过滤本次相关文件无类型错误
- 回填「实施结果」，提交修复并关闭 Issue。

## 4. 质量保证

- 新增用例 RED→GREEN；连同既有 project/handler 测试共 101 pass / 0 fail（35 files）；
- 既有 50 条摘要保留与损坏备份保护用例保持通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 合法 projectId 误拒 | 复用 handlers 同口径（仅拒绝空、/、\、..） |
| 非字符串 metadata.projectId | typeof 检查后视为缺失（与 !projectId 一致） |
| 非法值静默丢弃无观测 | 记录 warn（sessionId/projectId） |

## 6. 明确不做

- 不在本次改动校验 session 其他 metadata 字段；
- 不调整摘要生成/存储路径约定；
- 不修改 handlers 的现有 safe 校验。

## 实施结果（2026-12-27）

- `SessionSummarizer.ts`：新增 isSafeProjectId；summarize 入口对 metadata.projectId 做字符串类型与路径安全校验，非法 warn 并 return。
- 扩展 `projectSummariesRetention.test.ts` 新增非法 projectId 不越界写入用例。
- 修复前 RED：dataDir 外 evil-summary-<ts>/summaries.json 被创建；修复后 GREEN：目录未创建且记录 warn。
- 验证：
  - project + handler 相关测试：101 pass / 0 fail（35 files）
  - 修改文件 ESLint：0 errors / 0 warnings
  - app `tsc --noEmit` 过滤本次相关文件无类型错误
