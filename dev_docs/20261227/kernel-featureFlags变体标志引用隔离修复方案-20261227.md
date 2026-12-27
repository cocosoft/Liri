# kernel featureFlags 变体标志引用隔离修复方案

- Issue: [#718](https://github.com/cocosoft/Liri/issues/718) `[bug][kernel] setBuildVariantFlags/getBuildVariantFlags 直接持有并返回可变标志对象，外部修改绕过注入导致功能开关漂移`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/featureFlags.ts`
  - `packages/kernel/src/kernel.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 注入后修改原 `flags` 对象会改变生效变体层 | `setBuildVariantFlags` 直接 `variantFlags = flags` 保存调用方引用 |
| 修改 `getBuildVariantFlags()` 返回对象会改写全局变体层 | getter 直接返回内部 `variantFlags` 引用 |
| 变体能力裁剪/门控在运行时漂移 | `Readonly` 仅编译期约束，运行时未克隆/冻结 |

**成功标准**：注入时克隆并冻结内部变体层，调用方原对象后续修改不影响 `feature()`；`getBuildVariantFlags()` 返回独立快照副本，修改快照不影响内部状态；`feature()` 三级优先级、时序守卫、重复覆盖与 reset 语义不变。

## 2. 实施原则

- `setBuildVariantFlags(flags)`：`variantFlags = Object.freeze({ ...flags });`；
- `getBuildVariantFlags()`：`return variantFlags ? { ...variantFlags } : null;`；
- 不改 `feature()`、`isBuildVariantFlagsInitialized()`、`resetBuildVariantFlags()` 逻辑。

## 3. 任务分解

### Task 1（RED）：新增变体标志引用隔离测试

在 `packages/kernel/src/kernel.test.ts` 的 featureFlags describe 新增：

- 注入 `const flags = { UNATTENDED_MODE: true }`；`setBuildVariantFlags(flags)`；随后 `flags.UNATTENDED_MODE = false`；断言 `feature('UNATTENDED_MODE') === true`；
- `const snapshot = getBuildVariantFlags()!; (snapshot as Record<string, boolean>).UNATTENDED_MODE = false;` 断言 `feature('UNATTENDED_MODE') === true`。

先运行 `cd packages/kernel && bun test src/kernel.test.ts` 确认 RED。

### Task 2（GREEN）：冻结内部存储 + 返回副本

修改 `featureFlags.ts` 的 `setBuildVariantFlags` / `getBuildVariantFlags` 如实施原则所示。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #718`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖注入对象后续修改与快照修改两条污染路径；
- 既有变体层优先/环境变量覆盖/未注入时序守卫/重复覆盖/reset 用例不回归；
- 不改 `FEATURE_FLAGS` 静态表、`BuildVariant` 常量与 `getBuildVariantFlags` 返回类型。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方依赖 `getBuildVariantFlags() === variantFlags` 引用相等 | 文档定位为诊断/自证快照，调用方仅做 `toEqual`/读取；返回副本符合只读快照语义 |
| 冻结内部对象 | 仅 `feature()` 读取，无内部写入；`setBuildVariantFlags` 重复调用整体替换新冻结对象，覆盖语义不变 |
| 空对象注入 | `Object.freeze({})` 正常，`getBuildVariantFlags()` 返回 `{}` 副本（非 null） |

## 6. 明确不做

- 不修改 `isFeatureEnabled()`（静态默认查询）语义；
- 不改宿主 `initVariantFlags.ts` / 变体生成脚本。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/featureFlags.ts`：`setBuildVariantFlags` 冻结克隆存储，`getBuildVariantFlags` 返回副本。
- 回归测试（`packages/kernel/src/kernel.test.ts`）新增 1 例，覆盖注入对象与快照外部修改隔离。
- 修复前 RED：修改注入对象后 `feature('UNATTENDED_MODE')` 变为 false。
- 修复后验证：
  - `cd packages/kernel && bun test`：188 pass / 0 fail（25 files）
  - `cd packages/kernel && bun run typecheck`：通过
