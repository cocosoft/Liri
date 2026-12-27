# project 模块摘要 items.db 保留上限修复方案

- Issue:
  - [#1473](https://github.com/cocosoft/Liri/issues/1473) `[bug][project] 已迁移项目摘要写入 items.db 仅 upsert 不清理旧行，50 条保留上限失效`
- 日期：2026-12-27
- 关联文件：
  - `app/src/chat/services/SessionSummarizer.ts`
  - `app/tests/project/projectSummariesRetention.test.ts`

## 1. 目标与根因

SessionSummarizer._saveSummaries() 已迁移分支只 upsertBatch(summaries)，不删除本次列表之外的旧 summary 行；summarize() 在 >50 条时 slice(-50) 裁剪后写回，但 items.db 旧行永久残留，下次 _loadSummaries 又全量读回，导致 50 条保留上限失效/DB 无限增长/与 summaries.json 整文件写回语义不一致。

**成功标准**：_saveSummaries 已迁移分支全量 upsert 前删除 items.db 中 type='summary' 且 id 不在本次 sessionId 集合内的旧行；补回归测试验证 50 条旧摘要 + 新会话触发裁剪后 DB 行数 50、旧 s00 被删、新 s50 存在。

## 2. 实施原则

- 使用 ProjectItemStore 现有 list('context')/delete(id)/upsertBatch；
- 删除仅针对 type==='summary' 且不在本次列表的 id，不动 context 其他类型/artifact；
- 保持 JSON 分支行为不变。

## 3. 任务分解

### Task 1（RED）：新增测试

`projectSummariesRetention.test.ts`：预置 items.db 50 条 summary（s00..s49，createdAt 10 分钟前，无 summaries.json）；summarize s50（3 条消息）触发新增+阶段小结+slice(-50)；断言 DB summary 行数 50、不含 s00、含 s50。

先运行 `cd app && bun test tests/project/projectSummariesRetention.test.ts` 确认 RED（接收 52 条，旧行残留）。

### Task 2（GREEN）：实现全量覆盖清理

- _saveSummaries 已迁移分支 initialize 后列出 context，删除 type=summary 且 id 不在 nextSummaryIds 的旧行，再 upsertBatch。

### Task 3：验证与收尾

- project + handler 相关测试（98 examples）
- 修改文件 ESLint 0 errors / 0 warnings
- app `tsc --noEmit` 过滤本次相关文件无类型错误
- 回填「实施结果」，提交修复并关闭 Issue。

## 4. 质量保证

- 新增用例 RED→GREEN；连同既有 project/handler 测试共 98 pass / 0 fail（35 files）；
- 既有 items.db 摘要加载/会话摘要/阶段小结流程不回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 误删 context 其他类型 | 仅删除 type==='summary' 且不在本次集合的行 |
| 新条目被误删 | 删除集合基于 nextSummaryIds（含 sessionId/phase_id），先删旧再 upsert 本次 |
| 与 JSON 分支语义分裂 | JSON 分支保持整文件写回；items.db 分支补齐全量覆盖删除 |

## 6. 明确不做

- 不修改 50 条裁剪阈值；
- 不改变 summaries.json JSON 分支读写；
- 不调整 SessionSummarizer 其他摘要/决策/阶段逻辑。

## 实施结果（2026-12-27）

- `SessionSummarizer.ts`：_saveSummaries 已迁移分支增加旧 summary 行清理（不在本次 sessionId 集合的 type='summary' 行删除）。
- 新增 `projectSummariesRetention.test.ts`。
- 修复前 RED：裁剪后 items.db 仍有 52 条 summary（含 s00/s01）；修复后 GREEN：50 条、不含 s00、含 s50。
- 验证：
  - project + handler 相关测试：98 pass / 0 fail（35 files）
  - 修改文件 ESLint：0 errors / 0 warnings
  - app `tsc --noEmit` 过滤本次相关文件无类型错误
