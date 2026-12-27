# 租户清除覆盖 cron 关联数据方案

- Issue: [#797](https://github.com/cocosoft/Liri/issues/797) `[bug] 租户清除仅删 cron_jobs，残留 cron_run_logs 与 delivery_queue 数据`
- 日期：2026-12-27
- 关联文件：`app/src/runtime/tenantPurge.ts`、`packages/tasks/src/tasks/cron/CronJobStore.ts`、`packages/tasks/src/tasks/cron/CronRunLog.ts`、`packages/tasks/src/tasks/cron/DeliveryQueue.ts`、`app/tests/runtime/tenantPurge.test.ts`

## 目标

删除租户时，共享库中该租户任务的 `cron_jobs`、`cron_run_logs`、`delivery_queue` 三表数据全部清除；其他租户与本机数据保留；report 记录对应清理数量。

## 方案

### Task 1（TDD）：按 jobIds 清理关联表

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronJobStore.ts`
- Modify: `packages/tasks/src/tasks/cron/CronRunLog.ts`
- Modify: `packages/tasks/src/tasks/cron/DeliveryQueue.ts`
- Modify: `app/src/runtime/tenantPurge.ts`
- Test: `app/tests/runtime/tenantPurge.test.ts`

**Interfaces/行为：**
- `CronJobStore.getJobIdsByOwnerPrefix(prefix): Promise<string[]>`：精确 `substr(owner_key,1,length(?))=?`，空前缀返回 []。
- `CronRunLog.deleteByJobIds(jobIds): Promise<number>`：空数组 0；IN 分块（500）删除 `cron_run_logs`，返回 changes 总和。
- `DeliveryQueue.deleteByJobIds(jobIds): Promise<number>`：同上删除 `delivery_queue`。
- `tenantPurge`：
  - `TenantPurgeReport.removed` 新增 `cronRunLogs`、`cronDeliveryQueue`（默认 0）；
  - cronJobs 步骤先取 owned jobIds，按 run logs → delivery queue → cron_jobs 顺序清理（前两步失败不删 jobs，保证可重跑定位）；
  - 无 jobIds 时跳过关联表清理。
- 测试：`seedSharedDb` 为 `job-acme`/`job-other` 各写一条 run log 与一条 delivery_queue 行；purge 后断言 report 计数与两表行归属。

**Steps:**
- [x] **Step 1: 写失败测试**：seed 两租户 cron 关联数据；purge acme 后断言 acme run log/queue 清空、other 保留、report.removed.cronRunLogs/cronDeliveryQueue=1。
- [x] **Step 2: 验证失败**：当前 purge 只删 cron_jobs，关联行残留。
- [x] **Step 3: 最小实现**：三个 store 方法 + tenantPurge 步骤与 report 字段。
- [x] **Step 4: 验证通过**：tenantPurge 测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- purge 后 acme run logs/queue/jobs 均清除，other 保留；
- report.removed.cronRunLogs/cronDeliveryQueue 计数准确；
- 关联表删除不支持空 jobIds 全表删；
- 前缀含 `_`/`%` 仍按精确匹配（复用 #525 口径）；
- cron 全量与 tenantPurge 测试通过。

## Review Focus

- 删除顺序 run logs → queue → jobs，确保失败可重跑；
- `IN` 分块避免 SQLite 变量上限；
- tenantPurge report 新字段初始化为 0，避免 undefined；
- 无 jobIds 时不打开/修改关联表；
- 其他租户/本地 job 关联行不受影响。
