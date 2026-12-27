# Provider 写接口校验错误状态码修复方案

- Issue: [#886](https://github.com/cocosoft/Liri/issues/886) `[bug] Provider 添加/更新非法 API Key 返回 500 而非 400（校验错误映射缺失）`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/ProviderAPI.ts`
  - `app/tests/ai/providerErrorStatus.test.ts`（新增）

## 1. 目标与根因

`ProviderManager` 对非法 API Key 抛 `AppError(category=VALIDATION, code=INVALID_API_KEY)`；`ProviderAPI.handleAddProvider` 一律 500，`handleUpdateProvider` 仅特判 `PROVIDER_STALE_WRITE→409` 其余 500，校验错误状态码错误。

**成功标准**：
- 导出 `mapProviderWriteErrorStatus(err)`：`PROVIDER_STALE_WRITE`→409，`ErrorCategory.VALIDATION`→400，其余→500；
- `handleAddProvider` 使用该状态码返回错误（保留 handleError 记账）；
- `handleUpdateProvider` 使用该状态码（409 保留原 message、400 返回校验 message、其余 handleError+500）；
- 单测 + 源码接线测试锁定。

## 2. 实施原则

- 不改变 ProviderManager/错误定义，仅 HTTP 边界做错误类别→状态码映射；
- 既有 409 响应文案兼容（仍 `err.message`）；不误改其它状态码；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/providerErrorStatus.test.ts`：
  - 导入 `mapProviderWriteErrorStatus`（当前不存在 ⇒ RED）；
  - `new AppError('bad key', ErrorCategory.VALIDATION, ErrorSeverity.MEDIUM, 'INVALID_API_KEY')` ⇒ 400；
  - `new AppError('stale', ErrorCategory.EXECUTION, ErrorSeverity.MEDIUM, 'PROVIDER_STALE_WRITE')` ⇒ 409；
  - `new Error('boom')` / `'x'` ⇒ 500；
  - 源码接线：ProviderAPI 的 handleAddProvider 与 handleUpdateProvider 块均包含 `mapProviderWriteErrorStatus(`。
- 先运行确认失败（RED）。

### Task 2：实现

- `ProviderAPI.ts`：
  - import `ErrorCategory` from `@openliri/infra/error`；
  - 新增导出：
    ```ts
    export function mapProviderWriteErrorStatus(err: unknown): number {
      if (err instanceof AppError) {
        if (err.code === 'PROVIDER_STALE_WRITE') return 409;
        if (err.category === ErrorCategory.VALIDATION) return 400;
      }
      return 500;
    }
    ```
  - `handleAddProvider` catch：`const status = mapProviderWriteErrorStatus(err); await handleError(...); sendError(res, \`添加供应商失败: ${(err as Error).message}\`, status);`
  - `handleUpdateProvider` catch：`const status = mapProviderWriteErrorStatus(err);` 若 status===409 返回 `sendError(res, err.message, 409)`；若 status===400 返回 `sendError(res, err.message, 400)`；否则 `handleError` + 500。

### Task 3：验证与交付

- 运行新测试 + Provider 定向回归（`providerMutationAtomicity`、`providerCreateFields`、`providerSyncIdempotent`、`providerExactModelMapping`）；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #886`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 单测覆盖 400/409/500 三类映射；源码接线锁定两个写 handler。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 409 文案变化 | 409 分支保留 `sendError(res, err.message, 409)` |
| 其它 AppError 被误判 400 | 仅 `category === ErrorCategory.VALIDATION` 映射 400 |
| 校验错误未记账 | add 保留 handleError；update 校验错误作为客户端输入直接返回（与原 409 特判一致） |
| 非 Error catch | `(err as Error).message` 既有写法；helper 对 unknown 返回 500 |

## 6. 明确不做

- 不改 ProviderManager 校验规则/错误定义。
- 不改其它 Provider API（删除/切换/测试等无 VALIDATION 抛出路径）。
- 不新增响应错误码字段。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #886）
- `ProviderAPI.ts`：导出 `mapProviderWriteErrorStatus`（`PROVIDER_STALE_WRITE`→409、`ErrorCategory.VALIDATION`→400、其它→500）；`handleAddProvider` 按映射状态码返回（保留 handleError）；`handleUpdateProvider` 按映射返回（409 保留原 message、400 返回校验 message、其它 handleError+500）。
- 新增 `providerErrorStatus.test.ts`：400/409/500 映射单测 + 两 handler 源码接线。
- 验证：Provider 定向回归 **17 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`tests/mcp`、`tests/memory`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
