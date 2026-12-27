# cron HTTP handlers jobStore 生命周期统一方案

- Issue: [#468](https://github.com/cocosoft/Liri/issues/468) `[bug] cron HTTP handlers 异常路径未关闭 CronJobStore 连接`
- 日期：2026-12-27
- 关联文件：`app/src/infrastructure/http/handlers/cron-handlers.ts`、`app/tests/http/cronHandlers.test.ts`

## 目标

所有 cron HTTP handler 的 `CronJobStore` 生命周期统一为 `create → init → try/finally close`，异常路径也必关闭；成功响应语义不变。

## 方案

### Task 1（TDD）：`withCronJobStore` 与全部入口收敛

**Files:**
- Modify: `app/src/infrastructure/http/handlers/cron-handlers.ts`
- Test: `app/tests/http/cronHandlers.test.ts`

**Interfaces:**
- 新增 `withCronJobStore<T>(create: () => Promise<CronJobStorePort>, fn: (store: CronJobStorePort) => Promise<T>): Promise<T>`：
  - `const store = await create(); await store.init(); try { return await fn(store); } finally { await store.close(); }`。
- 以下入口的 store 打开/关闭统一改走该辅助（只包住需要 store 的操作，随后 service/runLog 各自 finally）：
  - handleListCron、handleGetCron、handleUpdateCron、handleDeleteCron、handleRunCron、handlePauseCron、handleResumeCron、handleCronStatus(fallback)、handleCronRuns(owner jobStore)、handleCronJobHistory、handleDeleteEndedCron。
- `handleCronRuns` 外层 runLog 的 finally 保持不变。

**Steps:**
- [x] **Step 1: 写失败测试**
  - setup 增加可选 `onJobStoreClose` 回调挂到 mock `close`；
  - 关闭底层 store 使 `getJob` 抛错，调用 `handleCronJobHistory`；
  - 断言 `onJobStoreClose` 被调用 1 次、响应 500。
- [x] **Step 2: 验证失败**：新测试当前失败（close 未被调用）。
- [x] **Step 3: 最小实现**：新增辅助并替换全部 `createCronJobStore` 入口；保持成功/错误响应。
- [x] **Step 4: 验证通过**：handler 测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 异常路径（init 之后、close 之前抛错）仍调用 close；
- 成功路径 close 次数仍为 1，不重复关闭；
- 多租户/权限/分页/响应字段不变；
- cron 全量测试通过。

## Review Focus

- `init()` 抛错时不应重复 close（与既有 `withCronJobStore` 结构一致）；
- 只包住 store 使用段，避免 service/runLog 长时间持锁；
- `handleCronRuns` 内层 owner jobStore 异常时外层 runLog 仍关闭；
- 多层 helper 嵌套不吞原错误；
- 成功响应与 `sendError` 路径保持原状态码。
