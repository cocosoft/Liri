# 模型管理分页参数校验修复方案

- Issue: [#812](https://github.com/cocosoft/Liri/issues/812) `[bug] 模型管理分页接口 parseInt 未校验：非法参数产生 NaN/null 与错误分页`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/utils.ts`
  - `app/src/ai/api/ProviderAPI.ts`
  - `app/src/ai/api/PricingAPI.ts`
  - `app/tests/ai/apiPaginationParsing.test.ts`（新增）

## 1. 目标与根因

`ProviderAPI.handleProviderModels` 与 `PricingAPI.handleUsageLogs` 直接 `parseInt(page/pageSize)`，非法/0/负值产生 `NaN`（响应 JSON `null`）或错误分页 slice，200 返回脏分页结果。

**成功标准**：
- 共享 `parsePaginationParams(searchParams, defaults)` 仅接受正整数，缺失/非法回退默认值；
- Provider 模型拉取默认 page=1/pageSize=50，Usage logs 默认 page=1/pageSize=20；
- 两处 handler 改用 helper，不再直接 parseInt 分页参数；
- 单测 + 源码接线测试锁定行为。

## 2. 实施原则

- helper 放在既有共享 `ai/api/utils.ts`（CS01，不新建碎片文件）；
- 不改变合法分页参数行为/响应结构；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/apiPaginationParsing.test.ts`：
  - 导入 `parsePaginationParams`（当前不存在 ⇒ RED）；
  - 合法值 `page=3&pageSize=25` 透传；缺省回退默认 page=1、pageSize=传入默认；
  - 非法值 `abc`/`0`/`-2`/`1.5`/`12abc` 回退默认；
  - 源码接线：ProviderAPI `handleProviderModels` 含 `parsePaginationParams(url.searchParams, ... page:1, pageSize:50 ...)` 且不含 `parseInt(url.searchParams.get('page')`；PricingAPI `handleUsageLogs` 含 defaults page:1,pageSize:20 且不含直接 parseInt。
- 先运行确认失败（RED）。

### Task 2：实现

- `utils.ts`：
  ```ts
  export interface PaginationParams { page: number; pageSize: number; }
  export function parsePaginationParams(
    searchParams: URLSearchParams,
    defaults: { page?: number; pageSize?: number } = {}
  ): PaginationParams {
    const parsePositiveInt = (raw: string | null, fallback: number): number => {
      if (!raw) return fallback;
      const n = Number(raw);
      return Number.isInteger(n) && n > 0 ? n : fallback;
    };
    return {
      page: parsePositiveInt(searchParams.get('page'), defaults.page ?? 1),
      pageSize: parsePositiveInt(searchParams.get('pageSize'), defaults.pageSize ?? 50),
    };
  }
  ```
- `ProviderAPI.ts`：import helper，替换 page/pageSize 解析为 `const { page, pageSize } = parsePaginationParams(url.searchParams, { page: 1, pageSize: 50 });`
- `PricingAPI.ts`：import helper，`handleUsageLogs` 替换为 `parsePaginationParams(url.searchParams, { page: 1, pageSize: 20 })`。

### Task 3：验证与交付

- 运行新测试 + `modelListActiveProviderFilter`、`modelBulkImportPricing`、`modelDeleteCleanup`、`modelPricingUpsert`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #812`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 单测覆盖合法/缺省/5 类非法值；源码接线锁定两 handler 使用 helper。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 认为 `1.5` 可截断为 1 | 明确只接受正整数（与分页语义一致），非法回退默认 |
| 其它 API 调用 `parseInt` | 本次仅模型管理两个接口，不动 TranslateAPI 等其它域 |
| 合法浮点/带空格 query | 空格 `Number(' 2 ')` 仍为 2；小数拒绝 |
| 响应 page/pageSize 类型 | 始终正 number，不再出现 null/NaN |

## 6. 明确不做

- 不改 `ModelFetcher` 分页算法/响应结构。
- 不改 TranslateAPI/其它域分页。
- 不新增最大 pageSize 限制（保持既有调用方可传大 pageSize）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #812）
- `utils.ts` 新增 `PaginationParams` / `parsePaginationParams(searchParams, defaults)`：仅接受正整数（`Number.isInteger(n) && n > 0`），缺失/非法（abc/0/负数/小数/尾噪）回退默认值。
- `ProviderAPI.handleProviderModels` 使用默认 `{page:1, pageSize:50}`；`PricingAPI.handleUsageLogs` 使用默认 `{page:1, pageSize:20}`，移除直接 parseInt 分页参数。
- 新增 `apiPaginationParsing.test.ts`：helper 合法/缺省/非法值单测 + 两 handler 接线断言。
- 验证：定向回归 **17 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`tests/mcp`、`tests/memory`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
