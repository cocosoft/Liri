# lightweight executionMode 持久化与旧任务迁移方案

- Issue: [#409](https://github.com/cocosoft/Liri/issues/409) `[bug] lightweight executionMode 未持久化导致重启后执行模式丢失`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronJobStore.ts`、`app/tests/tasks/cron/cronExecutionModePersistence.test.ts`

## 目标

让显式 `executionMode: 'lightweight'` 真正持久化到 `cron_jobs`，重启、列表、编辑/读取后保持一致；同时将历史无 `target` 且无 `agentId` 的纯模型任务幂等迁移为 `lightweight`，避免升级后执行失败。

## 方案

### Task 1（TDD）：持久化 + 旧任务迁移

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronJobStore.ts`
- Test: 新建 `app/tests/tasks/cron/cronExecutionModePersistence.test.ts`

**Interfaces/DB：**
- `cron_jobs` schema 增加 `execution_mode TEXT`；增量迁移 `ALTER TABLE cron_jobs ADD COLUMN execution_mode TEXT DEFAULT NULL`。
- `rowToCronJob` 映射 `executionMode = row.execution_mode === 'lightweight' ? 'lightweight' : undefined`；
- `cronJobToRow` 写入 `execution_mode: job.executionMode ?? null`；
- 新增数据迁移（在列迁移后、init resolve 前执行）：
  `UPDATE cron_jobs SET execution_mode = 'lightweight' WHERE execution_mode IS NULL AND target IS NULL AND (agent_id IS NULL OR agent_id = '')`。

**Steps:**
- [x] **Step 1: 写失败测试**
  - `CronService.create({ executionMode: 'lightweight' })` 后关闭重开 store，`getJob` 仍返回 `executionMode='lightweight'`；
  - 直接写入无 `target`/无 `agentId` 的旧任务 + 有 `target` 的任务，重开库后旧任务迁移为 `lightweight`、有 target 的任务保持 undefined；
- [x] **Step 2: 验证失败**：新测试当前失败（字段丢失/未迁移）。
- [x] **Step 3: 最小实现**：schema/迁移/映射/数据迁移。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- lightweight 创建/更新后重开库仍保持 `lightweight`；
- 重开库后普通 target 任务不丢 `target`/不误标 lightweight；
- 旧无目标无 agentId 任务幂等迁移为 `lightweight`；
- 显式 `executionMode` 校验（非法值拒绝）不回归；
- cron 全量测试通过。

## Review Focus

- 新库既有列与旧库 ALTER 迁移幂等（`duplicate column` 忽略）；
- 数据迁移只在 `execution_mode IS NULL` 且无 `target`/`agentId` 时生效，不覆盖显式设置；
- `agent_id=''` 与 NULL 都视为无 agent；
- 目标为 `session/new/new_once` 的旧任务不被误迁移；
- `CronJobStore.upsertJob` 全字段写回不会丢 `execution_mode`。
