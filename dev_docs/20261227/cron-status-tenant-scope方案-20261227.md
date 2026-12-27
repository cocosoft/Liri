# cron status 多租户统计隔离方案

- Issue: [#550](https://github.com/cocosoft/Liri/issues/550) `[bug] GET /v1/cron/status 已认证身份泄露全局任务计数与 nextWakeAt`
- 日期：2026-12-27
- 关联文件：`app/src/infrastructure/http/handlers/cron-handlers.ts`、`app/tests/http/cronHandlers.test.ts`

## 目标

已认证身份请求 `GET /v1/cron/status` 时，仅统计自己可访问的任务（`canAccessCronJob`）；不返回全局 `deliveryQueue`、`catchUpSkipped`、`tickDeferred` 等无法归属的聚合数据；本地身份行为保持原样。

## 方案

### Task 1（TDD）：认证身份按归属任务重算状态

**Files:**
- Modify: `app/src/infrastructure/http/handlers/cron-handlers.ts`
- Test: `app/tests/http/cronHandlers.test.ts`

**行为：**
- `currentCronOwnerKey() !== undefined` 时：
  - 通过 `withCronJobStore` 读取当前库 jobs 并按 `canAccessCronJob` 过滤；
  - 计算 `totalJobs`（过滤后数量）、`pausedJobs`/`completedJobs`/`failedJobs`（按 state 计数）、`activeJobs`（enabled 且 running）、`nextWakeAt`（过滤后最早未来 scheduled）；
  - 运行时字段 `running/lastTickAt/uptimeMs/tick/deliveryLimits` 沿用调度器状态（无则默认 running=false/uptimeMs=process.uptime()*1000/DEFAULT_CRON_DELIVERY_LIMITS）；
  - 返回 `queuedJobs: 0` 且不返回 `deliveryQueue`/`catchUpSkipped`/`tickDeferred`。
- 本地身份保持既有逻辑与响应字段（含 deliveryQueue 与 stats 口径）。

**Steps:**
- [x] **Step 1: 写失败测试**：alice 1 个 scheduled + bob 1 scheduled + 1 paused；以 bob 身份请求 status，断言 totalJobs=2、pausedJobs=1、nextWakeAt 为 bob 任务时间、deliveryQueue 不返回。
- [x] **Step 2: 验证失败**：当前返回 totalJobs=3、nextWakeAt 取 alice 更早任务、含全局 deliveryQueue。
- [x] **Step 3: 最小实现**：认证分支按过滤 jobs 计算并响应。
- [x] **Step 4: 验证通过**：handler 测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 已认证用户 counts/nextWakeAt 仅包含自己的任务；
- deliveryQueue 全局聚合不返回给已认证身份；
- 本地身份原有 fallback 响应不回归；
- 调度器运行时状态字段对已认证身份仍可用；
- cron 全量测试通过。

## Review Focus

- paused/completed/failed 按 `CRON_JOB_STATE` 常量判断；
- running 任务需同时满足 enabled !== false；
- `nextWakeAt` 只取过滤后未来 scheduled；
- 本地身份仍走原逻辑，包含 deliveryQueue；
- `tick`/`deliveryLimits` 仅在可用时正确带出。
