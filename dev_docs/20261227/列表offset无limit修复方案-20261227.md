# 列表 offset 无 limit 修复方案

- Issue: [#1339](https://github.com/cocosoft/Liri/issues/1339) `[bug][notes] 列表接口 offset 在未传 limit 时被忽略`
- 日期：2026-12-27
- 状态：已完成
- 关联文件：
  - `app/src/infrastructure/http/handlers/notebook-handlers.ts`
  - `app/tests/http/notebookListOffset.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `GET /v1/notebooks?offset=2` 返回全部条目 | handleListNotebooks 仅在 limit 存在时应用 offset |

**成功标准**：未传 limit 且 offset > 0 时从 offset 开始返回剩余条目；total 仍为过滤后总数；无 offset 行为不变。

## 2. 实施原则

- `notebooks = options.limit !== undefined ? scoped.slice(options.offset, options.offset + options.limit) : options.offset > 0 ? scoped.slice(options.offset) : scoped`；
- 其它 scope/tag 过滤与排序不变；
- TDD：先写失败测试。

## 3. 任务分解

### Task 1（RED）：新增 `notebookListOffset.test.ts`

- 5 条笔记：`offset=2` 返回 3 条 total 5；`offset=2&limit=2` 返回 2 条；`offset=10` 返回 0 条 total 5。

### Task 2（GREEN）：应用 offset

修改 `notebook-handlers.ts` `handleListNotebooks`。

### Task 3：验证

- `cd app && bun test tests/http/notebookListOffset.test.ts tests/http/notebookHandlers.security.test.ts tests/http/notebookQueryValidation.test.ts`
- 目标文件 typecheck / ESLint
- 提交修复（`Fixes #1339`），关闭 Issue，回填「实施结果」。

## 4. 质量保证

- 覆盖仅 offset、offset+limit、越界 offset；
- 现有分页/查询校验测试通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 改变无 offset 请求行为 | 仅 offset > 0 时 slice，默认路径完全不变 |

## 6. 明确不做

- 不为 limit 设置默认值；
- 不改搜索接口分页（已在 #1330 支持）。

## 7. 实施结果

- 方案提交：`7ae7c1453 docs(notes): add round-fifteen fix plans for issues 1339-1341`
- 修复提交：`f24a18658 fix(notes): apply list offset without limit and clean snapshots on trash purge`（`Fixes #1339`，同提交含 #1340）
- 变更文件：
  - `app/src/infrastructure/http/handlers/notebook-handlers.ts`：handleListNotebooks 未传 limit 且 offset>0 时 scoped.slice(options.offset)；
  - `app/tests/http/notebookListOffset.test.ts`：新增 1 个回归测试（offset 无 limit、offset+limit、越界 offset）。
- 测试（先 RED 后 GREEN）：RED 1 fail（5 条 vs 3 条）；GREEN 1 pass；全量笔记相关 app 测试 44 文件 158 pass / 0 fail。
- 验证：目标文件 ESLint 0 error；app typecheck 改动文件无错误。
- Issue 已关闭。
