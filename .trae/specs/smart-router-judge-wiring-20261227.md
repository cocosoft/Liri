# 智能路由 Judge Provider 注入与 model/timeout 修复方案

- Issue: [#643](https://github.com/cocosoft/Liri/issues/643) `[bug] SmartRouter 未注入云端 Judge Provider 且 JudgeService 忽略 judge.model/timeoutMs，智能分级恒回退默认档`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/router/SmartRouter.ts`
  - `app/src/ai/router/JudgeService.ts`
  - `app/tests/ai/smartRouterJudgeWiring.test.ts`（新增）

## 1. 目标与根因

1. 生产启动 `smartRouterStep`/`BootPipelineIntegrator` 构造 `SmartRouter` 时只传 `config.judge`，未注入 `cloudJudgeProvider`；全仓无 `classifyLocal` 注入；JudgeService 的云端分支要求 `cloudJudge && cloudProvider`，因此恒回退 `defaultTier`（medium），动态分级不可用。
2. `JudgeService.classifyCloud` 未传 `options.model = cloudJudge.model`，且未使用 `judge.timeoutMs`（ChatOptions 已支持 `model`/`signal`），导致将来注入 Provider 也用错模型/可能挂起。

**成功标准**：
- `SmartRouter` 在未显式注入 `cloudJudgeProvider` 时，按 `config.judge` 从 `ProviderRegistry` 解析（`getByModel(judge.model)` → `getByType(judge.provider)` → 裸 UUID 尝试 `db:<id>`），构造时与 `decide()` 前懒解析（覆盖启动后 Provider 才同步的场景）；`updateConfig` 时重新解析并保留显式注入优先。
- `JudgeService.classifyCloud` 使用 `judge.model` 调用 `chat`，以 `judge.timeoutMs` 建立 AbortController 并在 finally 清理 timer；超时/异常回退 medium。
- 既有 tests（#588/#607/#626）不回归。

## 2. 实施原则

- 不修改 `smartRouterStep`/`BootPipelineIntegrator` 调用面（在 SmartRouter 内部解析，自动覆盖所有构造点）。
- 不新增配置字段/不改变 `models.router.judge` 结构。
- `classifyLocal` 显式注入仍优先于云端；显式 `cloudJudgeProvider` 优先于 registry 解析。
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/smartRouterJudgeWiring.test.ts`：
  - helper `makeFakeJudgeProvider` 实现 AIProvider 最小面，`chat` 记录 options 并返回 `{content: '{"tier":"complex","confidence":0.9}', model:'judge-model'}`；
  - 用例 1：`ProviderRegistry` 注册 fake provider（id `judge-provider`），config.judge `{provider:'judge-provider', model:'judge-model', timeoutMs:1000}`，构造 SmartRouter（不传 cloudJudgeProvider）⇒ `decide('复杂架构设计')` 返回 `tier==='complex'`、`model==='m-complex'`；捕获 `chat` options 断言 `model==='judge-model'` 且 `signal instanceof AbortSignal`（当前恒 medium，RED）；
  - 用例 2（懒解析）：构造时 registry 为空，随后 `register(fakeProvider)`，再 `decide()` ⇒ complex（当前无法命中，RED）；
  - 用例 3：JudgeService timeout：fake provider 的 `chat` 返回只在 `options.signal` abort 时 reject 的 Promise；`JudgeService(null, {provider:'p',model:'m',timeoutMs:10}, fakeProvider).classify('x')`；与 300ms 哨兵 race，Assert 结果非哨兵且 `tier==='medium'`（当前挂起到哨兵，RED）。
- 先运行确认失败（RED）。

### Task 2：实现

- `SmartRouter.ts`：
  - 新增私有字段 `classifyLocal`、`explicitCloudJudgeProvider`、`cloudJudgeProvider`；
  - 构造顺序：先 `this.providerRegistry`、`this.classifyLocal`、`explicit`，再 `this.cloudJudgeProvider = explicit ?? this.resolveCloudJudgeProvider(config.judge)`，再建 JudgeService；
  - `resolveCloudJudgeProvider(judge?: JudgeCloudConfig)`：按上述 3 步解析，不抛错；
  - `ensureJudgeProvider()`：`config.judge && !cloudJudgeProvider` 时重试解析并重建 JudgeService；
  - `decide()` 的 Judge 分支前调用 `ensureJudgeProvider()`；
  - `updateConfig(merged)`：重新解析 `cloudJudgeProvider = explicit ?? resolve(merged.judge)`，重建 JudgeService（`this.classifyLocal` 保留），替换原私有字段提取逻辑。
- `JudgeService.ts` `classifyCloud`：
  ```ts
  const timeoutMs = this.cloudJudge?.timeoutMs;
  const controller = new AbortController();
  const timer =
    timeoutMs && timeoutMs > 0
      ? setTimeout(() => controller.abort(), timeoutMs)
      : undefined;
  try {
    const response = await this.cloudProvider!.chat(
      [{ role: 'user', content: prompt }],
      { model: this.cloudJudge?.model, signal: controller.signal }
    );
    trackUsage(...);
    const parsed = this.parseResponse(response.content);
    ...
    return { ...parsed, source: 'cloud' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  ```

### Task 3：验证与交付

- 运行新测试 + `smartRouterPhaseAndJudge`、`smartRouterUpdateConfig`、`sessionStickyRouting`、`tierResolverFallbackAndChain`、`resolveModelRoute`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #643`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试覆盖注入解析（构造时/懒解析）、judge.model/signal 传递、timeout abort 回退 medium；既有 SmartRouter/Judge 回归保持。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 启动时 ProviderRegistry 尚无 Provider | `ensureJudgeProvider()` 在 decide 前懒解析；无 Provider 时仍回退 medium（无行为破坏） |
| judge.provider 是裸 DB UUID | 额外尝试 `getByType('db:'+provider)` |
| Provider 不支持 options.model/ signal | ChatOptions 为既有契约，Provider 实现忽略不影响调用兼容 |
| 云端 Judge 慢请求 | timeoutMs AbortSignal 中止 + catch 回退 medium |
| updateConfig 丢 classifyLocal/显式 provider | 用字段保存而非提取旧 private；显式 provider 优先 |

## 6. 明确不做

- 不新增本地分类器实现（`classifyLocal` 仍由外部可选注入）。
- 不修改 `smartRouterStep` / `BootPipelineIntegrator` 构造参数（内部解析自动生效）。
- 不改用户配置结构或 UI；不改 `JudgeService.parseResponse` 逻辑（#588 已修）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #643）
- `SmartRouter.ts`：保存 `classifyLocal`/`explicitCloudJudgeProvider`；按 `config.judge` 从 ProviderRegistry 解析 provider（`getByModel(judge.model)` → `getByType(judge.provider)` → 裸 UUID 尝试 `db:<id>`）；构造时解析 + `decide()` Judge 分支前 `ensureJudgeProvider()` 懒解析；`updateConfig` 重新解析（显式注入优先）并重建 JudgeService。
- `JudgeService.ts`：`classifyCloud` 通过 `chat(messages, { model: cloudJudge.model, signal })` 使用配置模型与超时 AbortSignal，`finally` 清理 timer；超时/失败沿用 catch 回退 medium。
- 新增 `smartRouterJudgeWiring.test.ts`：ProviderRegistry 解析/懒解析命中 complex 并校验 model/signal；JudgeService 超时 abort 回退 medium。
- 验证：定向回归 **28 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`tests/tools/AgentTool/*.test.ts` 既有类型错误）阻断，本次改动文件无类型报错。
