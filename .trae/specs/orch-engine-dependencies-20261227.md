# OrchEngine 依赖结果注入与 hard/soft 语义修复方案

- Issue: [#699](https://github.com/cocosoft/Liri/issues/699) `[bug] OrchEngine 依赖子任务未注入前驱结果且忽略 hard/soft 依赖语义`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/router/OrchEngine.ts`
  - `app/tests/ai/orchEngineDependencies.test.ts`（新增）

## 1. 目标与根因

1. `executeSingleTask` 只用原始消息 + 子任务描述，未读取 `task.dependsOn` 前驱的 `SubTaskResult.response`，下游依赖任务无法使用前驱产物。
2. `executeSubTasks` 只用 `scheduleTopoBatches` 分批，未调用共享 `computeTopoSkips`，也未处理 `dependsOnMode`：hard 前驱失败后后继仍执行，soft 后继无 `[DEPENDENCY_DEGRADED]` 标注。

**成功标准**：
- 成功前驱的结果注入下游 `contextMessage`（`[前驱子任务 <id> 结果]\n<response>`）；
- hard 前驱失败/跳过时后继不执行，生成 `success:false`、error/reason 含跳过原因的结果，并把 `skipped` 状态传递给更下游；
- soft 前驱失败时后继继续执行，context 注入 `[DEPENDENCY_DEGRADED]` 标注；
- 无依赖/正常拓扑执行行为保持。

## 2. 实施原则

- 复用 `tasks/topoBatches.ts` 的 `computeTopoSkips`（CS01，不重复实现 hard/soft 规则）；
- 不改 `scheduleTopoBatches`、TaskDecomposer、SmartRouter、SubTask 类型；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/orchEngineDependencies.test.ts`：
  - helper 构造 fake TaskDecomposer（`decompose` 返回固定 subtasks）、固定 `RouteDecision` 的 decideFn、记录/按描述抛错的 executeFn；
  - 用例 1（成功依赖注入）：step-1 description `first`，step-2 description `second` dependsOn `['step-1']`；executeFn 对 first 返回 `STEP1_OUTPUT` ⇒ step-2 收到的 message 必须包含 `STEP1_OUTPUT`（当前不包含，RED）；
  - 用例 2（hard 失败跳过）：step-1 description `fail-first` 抛错；step-2 dependsOn `['step-1']`（默认 hard）⇒ step-2 的 executeFn 不被调用、`subTaskResults` 中 step-2 `success:false`、error/reason 含 `step-1`（当前 step-2 仍执行，RED）；
  - 用例 3（soft 降级）：step-2 `dependsOnMode:'soft'`，step-1 抛错 ⇒ step-2 仍执行且 message 含 `[DEPENDENCY_DEGRADED]`（当前无标注，RED）。
- 先运行确认失败（RED）。

### Task 2：实现

- `OrchEngine.ts`：
  - import `computeTopoSkips` 与 `type TopoTaskStatus` from `@modules/tasks`；
  - `executeSubTasks`：
    ```ts
    const results = new Map<string, SubTaskResult>();
    const statusById = new Map<string, TopoTaskStatus>();
    for (const batch of batches) {
      const skips = computeTopoSkips(subTasks, statusById);
      const batchResults = await Promise.all(
        batch.map(async (task) => {
          const skipReason = skips.get(task.id);
          if (skipReason) {
            return {
              subTaskId: task.id,
              decision: {
                provider: '',
                model: '',
                tier: 'medium' as const,
                reason: `依赖未满足，跳过: ${skipReason}`,
              },
              response: '',
              success: false,
              durationMs: 0,
              error: `依赖未满足: ${skipReason}`,
            };
          }
          return this.executeSingleTask(message, task, results);
        })
      );
      for (const result of batchResults) {
        results.set(result.subTaskId, result);
        statusById.set(
          result.subTaskId,
          skips.has(result.subTaskId)
            ? 'skipped'
            : result.success
              ? 'ok'
              : 'failed'
        );
      }
    }
    ```
  - `executeSingleTask(message, task, priorResults?: ReadonlyMap<string, SubTaskResult>)`：
    - 按 `task.dependsOn` 收集前驱信息：成功 ⇒ `[前驱子任务 ${depId} 结果]\n${dep.response}`；失败/跳过且 `dependsOnMode === 'soft'` ⇒ `[DEPENDENCY_DEGRADED] 前驱子任务 ${depId} 未成功（${dep.error ?? '无产出'}），继续执行`；
    - `contextMessage = [baseContext, ...dependencySections].join('\n\n')`。

### Task 3：验证与交付

- 运行新测试 + `taskDecomposerJsonParsing` + `decompositionSchema` + `smartRouter*` + `sessionStickyRouting`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #699`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试覆盖成功前驱结果注入、hard 跳过、soft 降级标注三类核心依赖语义。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| hard/soft 判定与 PDL 不一致 | 复用 `computeTopoSkips` 同一共享实现 |
| 跳过任务状态传递 | 写入 statusById='skipped' 供后续批次 computeTopoSkips 传播 |
| 同一批内并发状态读写 | 批内任务互不依赖；批结束后统一写 results/statusById |
| 无依赖/缺前驱 | 不追加额外上下文/不注入空标注 |

## 6. 明确不做

- 不改 `synthesizeResponse` 合成策略、不改 `scheduleTopoBatches` 拓扑算法。
- 不改 TaskDecomposer/SmartRouter 接口。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #699）
- `OrchEngine.ts`：`executeSubTasks` 维护 `statusById`，每批执行前用共享 `computeTopoSkips` 计算跳过的任务（hard 前驱失败/跳过 ⇒ 后继生成 `success:false` 结果且不调用 `executeFn`，状态写 `skipped` 供传递）；`executeSingleTask(message, task, priorResults)` 按 `dependsOn` 注入前驱结果 `[前驱子任务 <id> 结果]`，soft 前驱失败注入 `[DEPENDENCY_DEGRADED]` 标注。
- 新增 `orchEngineDependencies.test.ts`：成功前驱结果注入、hard 跳过、soft 降级标注三用例。
- 验证：定向回归 **42 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`tests/knowledge`、`tests/mcp`、`tests/tools/**`、`packages/knowledge` 既有类型错误）阻断，本次改动文件无类型报错。
