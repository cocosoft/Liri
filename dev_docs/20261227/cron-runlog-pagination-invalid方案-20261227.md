# 运行日志分页参数非法值归一化方案

- Issue: [#928](https://github.com/cocosoft/Liri/issues/928) `[bug] cron runs/history 非法 limit/offset(NaN) 触发 SQLite datatype mismatch 返回 500`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronRunLog.ts`、`app/tests/tasks/cron/cronRunLogPaginationInvalid.test.ts`

## 目标

`CronRunLog.queryPage` 对 `limit`/`offset` 的非法数值（NaN/Infinity/小数/负值）做确定性归一化：非法 limit 回退默认 50，非法 offset 回退 0；合法 limit clamp 到 1..500、offset clamp ≥0 并截断取整；不再把 NaN 绑定到 SQLite。

## 方案

### Task 1（TDD）：queryPage 参数归一化

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronRunLog.ts`
- Test: 新建 `app/tests/tasks/cron/cronRunLogPaginationInvalid.test.ts`

**行为：**
```ts
const limit =
  opts.limit !== undefined && Number.isFinite(opts.limit)
    ? Math.max(1, Math.min(500, Math.trunc(opts.limit)))
    : 50;
const offset =
  opts.offset !== undefined && Number.isFinite(opts.offset)
    ? Math.max(0, Math.trunc(opts.offset))
    : 0;
```
- HTTP handler 的 parseInt NaN 透传后由 queryPage 安全回退；
- 返回 page.limit/offset 为归一化后的真实值。

**Steps:**
- [x] **Step 1: 写失败测试**：写入 2 条日志，`queryPage({limit: NaN, offset: NaN})` 断言 limit=50、offset=0、entries=2、hasMore=false（当前抛 datatype mismatch）。
- [x] **Step 2: 验证失败**：测试抛 SQLite datatype mismatch。
- [x] **Step 3: 最小实现**：queryPage 归一化。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- NaN/Infinity limit/offset 回退默认值不抛错；
- 合法 limit 仍 clamp 1..500、offset ≥0；小数截断；
- 返回的 entries/total/hasMore 与归一化分页一致；
- handler 无需改动即可 200 返回；
- cron 全量测试通过。

## Review Focus

- 使用 Number.isFinite 判断，避免 Math.min/max 传播 NaN；
- 不把 undefined 与 NaN 混为一谈：undefined 也回退默认；
- negative/0 limit clamp 为 1（与既有语义一致）；
- 截断取整防止浮点 LIMIT/OFFSET；
- 只改 queryPage 前两行，不影响 SQL/过滤逻辑。
