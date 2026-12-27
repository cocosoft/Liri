# project 模块搜索 limit 归一化修复方案

- Issue:
  - [#1457](https://github.com/cocosoft/Liri/issues/1457) `[bug][project] ProjectItemStore.search 未校验 limit，NaN/小数抛 SQLiteError，0/-1 行为异常`
- 日期：2026-12-27
- 关联文件：
  - `app/src/workspace/ProjectItemStore.ts`
  - `app/tests/project/projectItemStoreSearchLimit.test.ts`

## 1. 目标与根因

`ProjectItemStore.search(query, limit=20)` 直接绑定 limit 到 SQLite `LIMIT ?`：NaN/1.5/Infinity 触发 SQLiteError datatype mismatch（FTS catch 后 LIKE 仍抛）；0 返回 0 条；-1 被 SQLite 视为无上限返回全部（数据放大/DoS）。

**成功标准**：新增 normalizeSearchLimit：仅正整数有效并上限 100，其余（NaN/非整数/<=0/Infinity）回退默认 20；FTS 与 LIKE 两分支统一使用归一化 limit；补测试覆盖非法 limit 与正整数截断、LIKE 降级分支。

## 2. 实施原则

- 在 search 入口计算一次 safeLimit，替换两处 SQL 参数；
- 非法输入不抛错，回退默认 20；超大整数上限 100（与仓库其他分页入口一致）；
- 保持 search 既有 FTS 优先/LIKE 降级语义。

## 3. 任务分解

### Task 1（RED）：新增测试

`projectItemStoreSearchLimit.test.ts`：3 条含 alpha 条目；limit NaN/1.5/0/-1/Infinity 均返回 3；limit 2 返回 2；LIKE 降级查询（notfound-query）配合 NaN/-1 返回 [] 不抛错。

先运行 `cd app && bun test tests/project/projectItemStoreSearchLimit.test.ts` 确认 RED（SQLiteError datatype mismatch）。

### Task 2（GREEN）：实现归一化

- 新增 normalizeSearchLimit；search 用 safeLimit 绑定 FTS/LIKE LIMIT。

### Task 3：验证与收尾

- project + handler 相关测试（96 examples）
- 修改文件 ESLint（ProjectItemStore 仅既有 complexity warning 44）
- app `tsc --noEmit` 过滤本次相关文件无类型错误
- 回填「实施结果」，提交修复并关闭 Issue。

## 4. 质量保证

- 新增用例 RED→GREEN，同时覆盖 FTS 与 LIKE 分支；连同既有 33 文件 96 测试通过；
- 既有 search/deleteAll/迁移用例保持通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 合法 limit 行为变化 | 正整数保留原值（上限 100，远超常规 20 默认） |
| 负数 LIMIT 放大 | <=0 回退默认 20 |
| FTS 未命中时仍抛错 | LIKE 分支同样绑定 safeLimit，测试覆盖 |

## 6. 明确不做

- 不改变 FTS5 查询/转义与大写 LIKE 语义；
- 不调整 search 默认值 20（仅参数校验）；
- 不新增搜索 API 端点。

## 实施结果（2026-12-27）

- `ProjectItemStore.ts`：新增 normalizeSearchLimit（正整数上限 100，否则 20）；search 的 FTS/LIKE 两处 LIMIT 参数统一使用 safeLimit。
- 新增 `projectItemStoreSearchLimit.test.ts`。
- 修复前 RED：NaN 抛 SQLiteError datatype mismatch；修复后 GREEN：非法 limit 回退默认、正整数 2 正常截断、LIKE 分支不抛错。
- 验证：
  - project + handler 相关测试：96 pass / 0 fail（33 files）
  - 修改文件 ESLint：0 errors（ProjectItemStore 仅既有 complexity warning 44）
  - app `tsc --noEmit` 过滤本次相关文件无类型错误
