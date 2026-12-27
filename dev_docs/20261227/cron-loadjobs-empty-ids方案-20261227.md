# CronJobStore 空 ids 过滤语义方案

- Issue: [#1019](https://github.com/cocosoft/Liri/issues/1019) `[bug] CronJobStore.loadJobs 传入空 ids 数组时忽略过滤返回全量任务`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronJobStore.ts`、`app/tests/tasks/cron/cronLoadJobsEmptyIds.test.ts`

## 目标

`loadJobs({ ids: [] })` 返回空数组，不再忽略过滤执行全表查询；`ids` 未提供时保持返回全量；非空 ids 保持 IN 查询。

## 方案

### Task 1（TDD）：空 ids 提前返回空

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronJobStore.ts`
- Test: 新建 `app/tests/tasks/cron/cronLoadJobsEmptyIds.test.ts`

**行为：**
- `loadJobs(filter)` 开头（或 ids 分支前）：
```ts
if (filter?.ids !== undefined && filter.ids.length === 0) {
  return [];
}
```
- 非空 `filter.ids` 仍拼接 `id IN (...)`；
- 其他过滤（enabled/state/ownerKey/sessionKey）不变。

**Steps:**
- [x] **Step 1: 写失败测试**：真实 store 写入 job-a/job-b；`loadJobs({ids: []})` 断言 []；`loadJobs({ids:['job-a']})` 仅 job-a；`loadJobs()` 返回 2 条。
- [x] **Step 2: 验证失败**：当前空 ids 返回 2 条。
- [x] **Step 3: 最小实现**：空 ids 提前返回 []。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- ids=[] 返回 [];
- ids=[id] 只返回匹配任务；
- ids 未提供/undefined 仍返回全量；
- 其他 filter 组合（ownerKey/enabled/state）不回归；
- getJob 使用 ids:[jobId] 不受影响；
- cron 全量测试通过。

## Review Focus

- 只在 filter.ids 显式定义且长度为 0 时返回 []，不要误伤 undefined；
- 提前返回发生在 ensureDb 前 or 后均可（不触发 SQL）；
- 不改 IN 非空分支/其他条件；
- 保持异步 Promise 语义（async 方法直接 return []）；
- 测试用真实 SQLite 验证。
