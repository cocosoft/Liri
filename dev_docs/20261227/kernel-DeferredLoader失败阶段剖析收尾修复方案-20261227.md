# kernel DeferredLoader 失败阶段剖析收尾修复方案

- Issue: [#591](https://github.com/cocosoft/Liri/issues/591) `[bug][kernel] DeferredLoader.loadModule 初始化失败路径未调用 profilePhaseEnd，阶段剖析残留未闭合 start 标记`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/LazyModuleStrategy.ts`
  - `packages/kernel/tests/deferredLoader.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 初始化失败时 profile phase 未闭合 | `loadModule()` 仅在 try 成功路径调用 `profilePhaseEnd(tracePhase)`，catch 分支遗漏 |
| StartupProfiler 残留未配对 start mark / 无失败阶段耗时 | 失败时 `profilePhaseStart` 已打点但无 end/measure，`phaseTimes` 缺失；详细模式内存快照不成对 |

**成功标准**：无论 `initializeFn` 成功或抛错，`profilePhaseStart('deferred:<id>')` 与 `profilePhaseEnd('deferred:<id>')` 均成对调用且 end 在 finally 收尾；状态/计数/日志语义不变。

## 2. 实施原则

- 将 `profilePhaseEnd(tracePhase)` 移入 `finally`，统一保证成功/失败都闭合阶段。
- 不改调度、状态与错误处理逻辑。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增失败路径 profile 回归测试

在 `packages/kernel/tests/deferredLoader.test.ts` 新增用例：

- 使用记录型假 profiler 通过 `registerStartupProfilerSpi(new DIContainer(), fake)` 注入；
- 调度必失败模块 `bad-profile`，等待 `errorCount === 1`；
- 断言记录事件为 `['start:deferred:bad-profile', 'end:deferred:bad-profile']`。

先运行 `cd packages/kernel && bun test tests/deferredLoader.test.ts` 确认 RED。

### Task 2（GREEN）：finally 收尾 profile phase

修改 `DeferredLoader.loadModule()`：删除 try 成功分支中的 `profilePhaseEnd(tracePhase)`，新增 `finally { profilePhaseEnd(tracePhase); }`。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #591`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖失败路径 start/end 配对；
- 既有 loading/error/空列表 isAllLoaded 用例与成功加载路径不回归；
- 不修改公开 API 与 StartupProfiler SPI。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 成功路径 profile 时长包含 catch/finally 额外开销 | finally 仅做 `profilePhaseEnd`（一次 mark/measure）与既有成功路径同样调用，开销可忽略；失败路径获得完整收尾 |
| 注入的假 profiler 影响同进程其他测试 | 仅 kernel 包测试进程；假 profiler 为无副作用记录桩，其他测试只调用不消费其结果，且放在文件末尾 |

## 6. 明确不做

- 不改 `DeferredLoader.schedule` 的 batchSize 参数校验与重试策略；
- 不修改 StartupProfiler 实现。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/LazyModuleStrategy.ts`：`loadModule()` 将 `profilePhaseEnd(tracePhase)` 移入 `finally`，失败路径也闭合阶段。
- 回归测试（`packages/kernel/tests/deferredLoader.test.ts`）新增 1 例，覆盖初始化失败路径 profile start/end 配对。
- 修复前 RED：失败路径仅记录 `start:deferred:bad-profile`，缺少 end（数组长度 1 vs 2）。
- 修复后验证：
  - `cd packages/kernel && bun test`：177 pass / 0 fail（22 files）
  - `cd packages/kernel && bun run typecheck`：通过
