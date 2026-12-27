# ModelFetcher 超时定时器清理修复方案

- Issue: [#1098](https://github.com/cocosoft/Liri/issues/1098) `[bug] ModelFetcher 云拉取超时定时器失败路径不清理且不覆盖响应体读取`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/providers/ModelFetcher.ts`
  - `app/tests/ai/modelFetcherTimeoutCleanup.test.ts`（新增）

## 1. 目标与根因

`fetchModels` 云供应商循环中 `clearTimeout(timeoutId)` 只在 `fetch` resolve 后执行：fetch 抛错路径泄漏 15s 定时器；且 `response.json()` 阶段定时器已清，响应体读取不受超时保护。

**成功标准**：
- `timeoutId` 在 try 外声明，`finally` 统一清理（fetch 抛错/404 继续/成功/异常均清理）；
- 定时器覆盖 fetch 与响应体读取（移除 fetch 后立即 clearTimeout）；
- 新测试锁定失败清理与清理晚于 json；既有 provider 测试回归。

## 2. 实施原则

- 最小改动循环；不改候选 URL/响应格式/搜索分页行为；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/modelFetcherTimeoutCleanup.test.ts`：
  - stub globalThis.setTimeout（返回假 timer id 不真正计时）、clearTimeout（记录）、fetch；
  - 用例 1 `fetch` 立即抛错 ⇒ `fetchModels('https://example.test','key',undefined,'openai')` 返回 error 且 clearTimeout 调用次数 > 0（当前 0，RED）；
  - 用例 2 `fetch` resolve 响应，`json()` 记录事件 ⇒ clearTimeout 事件在 json 之后（当前 clear 在 json 前，RED）；
  - finally 恢复全局引用。
- 先运行确认失败（RED）。

### Task 2：实现

- `ModelFetcher.ts` 循环：
  ```ts
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const controller = new AbortController();
    timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    const response = await fetch(...);
    // 移除此处 clearTimeout
    ...
  } catch (err) { ... }
  finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
  ```

### Task 3：验证与交付

- 运行新测试 + `providerCreateFields`、`providerExactModelMapping`、`apiPaginationParsing`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #1098`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 失败路径与成功路径清理均测试；事件顺序锁定定时器覆盖响应体解析。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 404/405 `continue` 跳过清理 | finally 必然执行 |
| abort 后 response.json 抛错 | catch 处理错误、finally 清理，返回 All candidates failed/Timeout |
| 假 timer id 在测试中 | stub clearTimeout 不调用真实实现，finally 恢复全局 |
| 性能 | 每候选一个 timer，finally 清理，无累积 |

## 6. 明确不做

- 不改本地供应商 `AbortSignal.timeout` 路径。
- 不改 ModelFetcher 搜索/分页/候选构建逻辑。
- 不改 ProviderAPI handler。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #1098）
- `ModelFetcher.ts`：云候选循环将 `timeoutId` 提升到 try 外，移除 fetch 后立即 `clearTimeout`，改为 `finally` 统一清理；超时定时器覆盖 fetch、状态判断、`response.text()/json()` 全流程。
- 新增 `modelFetcherTimeoutCleanup.test.ts`：stub 全局 timer/fetch，断言 fetch 抛错时清理、clearTimeout 在 json 之后。
- 验证：ModelFetcher/Provider 定向回归 **10 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`project-artifact-handlers.ts`、`tests/mcp`、`tests/memory`、`tests/project`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
