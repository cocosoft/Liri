# 运行历史已删除任务筛选回退方案

- Issue: [#1131](https://github.com/cocosoft/Liri/issues/1131) `[bug] 运行历史选中任务被删除后持续请求已删除任务 history 并卡在错误态`
- 日期：2026-12-27
- 关联文件：`client/src/components/Cron/CronExecutionHistory.tsx`、`client/src/tests/cronExecutionHistory.test.tsx`

## 目标

当 `selectedJobId` 指向的任务不再存在于 `tasks` 时，组件立即回退到 All tasks 请求 `/v1/cron/runs`，同步 reset selectedJobId/offset，不再调用已删除任务的 history 端点。

## 方案

### Task 1（TDD）：effectiveJobId 派生与状态同步

**Files:**
- Modify: `client/src/components/Cron/CronExecutionHistory.tsx`
- Test: `client/src/tests/cronExecutionHistory.test.tsx`

**行为：**
- 派生：
```ts
const selectedJobExists =
  selectedJobId === "all" || tasks.some((task) => task.id === selectedJobId);
const effectiveJobId = selectedJobExists ? selectedJobId : "all";
```
- effect（在请求 effect 之前）：
```ts
useEffect(() => {
  if (selectedJobId !== effectiveJobId) {
    setSelectedJobId("all");
    setOffset(0);
  }
}, [selectedJobId, effectiveJobId]);
```
- 请求 effect 使用 `effectiveJobId` 决定 getRuns/getJobHistory，并将依赖中的 selectedJobId 替换为 effectiveJobId；
- 下拉 value 使用 effectiveJobId（或同步后 state 已 all）。

**Steps:**
- [x] **Step 1: 写失败测试**：任务列表含 job-a，选择 job-a 触发 getJobHistory 1 次；rerender tasks=[] 后断言 getRuns 调用第 2 次、select value="all"、getJobHistory 仍只调用 1 次。
- [x] **Step 2: 验证失败**：当前 rerender 再次调用 getJobHistory(job-a)，getRuns 不增加。
- [x] **Step 3: 最小实现**：effectiveJobId + 同步 effect + 请求 effect 改用。
- [x] **Step 4: 验证通过**：CronExecutionHistory 测试 + 客户端 cron 测试。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 选中任务删除后自动回退 All tasks 并请求 runs；
- 不再请求已删除任务 history；
- 手动选择仍存在的任务行为不变；
- offset 重置 0；
- 现有历史加载/分页/重试测试通过。

## Review Focus

- 请求 effect 依赖 effectiveJobId，避免旧 selectedJobId 触发一次坏请求；
- 同步 effect 与请求 effect 顺序/幂等；
- selectedJobId="all" 永不回退；
- 只修改筛选状态派生，不改变数据映射/分页 UI；
- 测试使用 rerender 模拟任务删除。
