# ModelRegistry 重载清理 discoveredModels 与窗口缓存修复方案

- Issue: [#146](https://github.com/cocosoft/Liri/issues/146) `[bug] ModelRegistry 重载不清 discoveredModels 与窗口缓存：编辑被初始值遮蔽、删除模型运行期残留`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/models/ModelRegistry.ts`
  - `app/tests/ai/modelRegistryDiscoverStale.test.ts`（新增）

## 1. 目标与根因

`ModelRegistry.loadModelsFromDb()` 只替换 `builtinModels`，不清理 `discoveredModels` 与 `ContextWindowResolver` 的 owner 窗口缓存；且 DB 为空时直接返回。`getModel()` 把 `discoveredModels` 排在 `builtinModels` 之前，`getAllModelsAsRecord()` 会把残留 discovered 模型补回，`_pushWindowsToCache()` 又会推入残留窗口 ⇒ 编辑被 discover 初始值遮蔽、删除模型运行期残留。

**成功标准**：每次从 DB 重载（含空库）后，当前 owner 运行时模型定义/别名/窗口缓存与 DB 严格一致；不存在的模型不再被 `getModel`/`ALL_MODEL_CONFIGS`/`resolveContextWindow` 命中。

## 2. 实施原则

- 只改 `ModelRegistry.loadModelsFromDb()` 的重载清理语义；不改 API、DB 结构、其它 owner 分桶。
- 多租户隔离：清理只针对 `getRequestPrincipalKey()` 当前 owner。
- TDD：先写临时库 + principal 隔离的失败测试。

## 3. 任务分解

### Task 1（TDD）：写失败测试

- 新增 `app/tests/ai/modelRegistryDiscoverStale.test.ts`：
  - 临时 `LIRI_DATA_DIR` + `runWithPrincipal` 独立租户，避免污染本地/其它用例；
  - `upsertPricing({ contextWindow: 64000, maxOutputTokens: 2048 })` → `discoverModel({ contextWindow: 4096, maxOutputTokens: 1024 })` → `refreshDbPricing()` ⇒ `getModel().contextWindow === 64000`；
  - 删除 DB 行 → `refreshDbPricing()` ⇒ `getModel` undefined、`getAllModelsAsRecord()[id]` undefined、`getModelWindow(id)` undefined；
  - 清空当前 owner 所有模型后 `refreshDbPricing()` ⇒ 缓存为空/窗口未命中。
- 先运行确认失败（RED）。

### Task 2：实现重载清理

- `ModelRegistry.loadModelsFromDb()`：
  - `all.length === 0`：清空当前 owner `builtinModels` / `discoveredModels` / `modelAliasIndex`、清理 owner 窗口缓存、重新推送剩余 userModels 窗口，返回 false；
  - 非空：清理 owner 窗口缓存；替换 `builtinModels`；`discoveredModels = new Map()`；重建 `modelAliasIndex`；登记 UUID 别名；`_pushWindowsToCache()`。
- 运行新测试确认 GREEN，并跑既有 `modelRegistryOwnerScope` / `modelPricingOwnerScope` / `ownerScopeReclaim` 回归。

### Task 3：验证与交付

- `app` typecheck、改动文件 ESLint、定向测试；提交修复（`Fixes #146`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试覆盖「discover 遮蔽」「删除残留」「最后一条清空」「多租户 owner 分桶」四个失败模式。
- 既有 ownerScope 测试锁定不能误清其他 owner 的缓存/窗口。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 清窗口缓存影响其它用户 | 只调用 `clearModelWindowsForOwner(getRequestPrincipalKey())`，按 owner 前缀删除 |
| 每次刷新清空重推有短暂空窗 | 清理与重推在同一同步段完成（`loadModelsFromDb` 内无 await 间隔） |
| 启动期 DB 为空行为变化 | 仍返回 false，调用方继续回退 `loadDefaultModels()`；仅多清空内存缓存 |

## 6. 明确不做

- 不删除 `discoverModel()` API（创建/导入后仍需立即发现）；仅保证 DB 重载后清空。
- 不改 `ModelConfigs.ALL_MODEL_CONFIGS` / `ContextWindowResolver` 公共接口。
- 不改其它模型缓存或定价缓存结构。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #146）
- `ModelRegistry.loadModelsFromDb()`：
  - 非空：清理当前 owner 窗口缓存 → 替换 `builtinModels` → 清空 `discoveredModels` → 重建 `modelAliasIndex` → 重登记 UUID 窗口别名 → `_pushWindowsToCache()`；
  - 空库：清空当前 owner `builtinModels` / `discoveredModels` / `modelAliasIndex` 与窗口缓存后重推 userModels 窗口，仍返回 false 供启动期回退默认模型。
- 新增 `app/tests/ai/modelRegistryDiscoverStale.test.ts` 覆盖 discover 遮蔽 DB 值、删除残留、最后一条清空；既有 ownerScope/window 回归全通过。
- 验证：后端定向测试 **58 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 当前被并行改动中的 `tests/agent/coordinatorAgentTask.test.ts` 5 处无关类型错误阻断。
