# kernel DIContainer 覆盖注册单例缓存失效修复方案

- Issue: [#495](https://github.com/cocosoft/Liri/issues/495) `[bug][kernel] DIContainer 覆盖注册 singleton/registerInstance 时未失效旧单例缓存，resolve 仍返回旧实例`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/di/ContainerScope.ts`
  - `packages/kernel/src/core/di/DIContainer.ts`
  - `packages/kernel/tests/di.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 重新 `registerDescriptor` 后仍返回旧单例 | `ContainerScope.registerDescriptor()` 只替换 `descriptors` Map，未清理 `singletonInstances` 中被替换 id 的旧缓存 |
| `registerInstance` 传入的新实例被静默忽略 | `registerDescriptor` 后 `resolve` 命中旧 singleton 缓存，不会执行 `() => instance` |
| 覆盖注册后 `disposeAll()` 释放旧实例 | `disposeManager` 中旧 id 的 dispose 登记未失效，仍绑定旧 descriptor/instance |

**成功标准**：对同一 id 覆盖 `registerDescriptor` 或 `registerInstance` 后，下一次 `resolve` 必须使用新描述符/新实例；旧单例缓存与旧 dispose 登记被清理，不参与后续 `disposeAll()`。

## 2. 实施原则

- 根因修复放在 `ContainerScope.registerDescriptor()` 的覆盖注册路径（校验通过后、写入新描述符时），`DIContainer.registerInstance()` 沿用现有「注册 descriptor + resolve」流程即可生效。
- 不改变首次注册、transient/request 作用域、循环检测失败回滚等既有语义。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增回归测试

在 `packages/kernel/tests/di.test.ts` 新增测试组：

1. 已 `resolve` 的 singleton 重新 `registerDescriptor`（新 factory）后，`resolve` 返回新 factory 生成的实例；
2. 已 `resolve` 的服务 `registerInstance(name, replacement)` 后，`resolve` 返回 `replacement`（严格相等），不再返回旧实例；
3. 覆盖注册带 `onDispose` 的服务后，`resolve` 为新实例，`disposeAll()` 只调用新实例的 `onDispose`，不调用被替换旧实例的钩子。

先运行 `cd packages/kernel && bun test tests/di.test.ts` 确认 RED。

### Task 2（GREEN）：覆盖注册时失效旧缓存

修改 `ContainerScope.registerDescriptor()`：

- 完成作用域校验后，写入新描述符前清理该 id 的旧缓存：`this.singletonInstances.delete(descriptor.id)`；
- 同步清理旧 dispose 登记：`this.disposeManager.unregister(descriptor.id)`；
- 保留现有循环检测流程（新描述符成环时 `DIContainer` 仍调用 `remove(id)` 回滚）。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #495`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖重新注册、registerInstance、旧 dispose 不再误调用；
- 现有 DI #1–#8、生命周期钩子与 dispose 超时用例不回归；
- 不改动 `DIContainer`/`ContainerScope` 公开签名。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 覆盖注册后旧单例未执行 dispose 即被丢弃 | 契约上覆盖注册是开发期装配/替换行为；保留旧 dispose 会导致 `disposeAll` 释放非当前实例。后续如需要可显式先 `dispose(name)` 再覆盖 |
| 同一描述符重复注册（尚未解析） | 删除不存在的缓存是幂等空操作，不影响行为 |
| 请求作用域中的同 id 实例 | 本次仅失效容器级 singleton 缓存；请求作用域实例随请求结束释放，不跨请求复用 |

## 6. 明确不做

- 不改动 `ModuleRegistry` / `ModuleInitializer` 调用方；
- 不重构 `ContainerScope` 的 ALS 请求作用域与循环检测逻辑。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/di/ContainerScope.ts`：`registerDescriptor()` 覆盖注册时清理同 id 的 `singletonInstances` 缓存与 `disposeManager` 旧登记。
- 回归测试（`packages/kernel/tests/di.test.ts`）新增 3 例：重新注册使用新 factory、`registerInstance` 替换生效、覆盖后旧 `onDispose` 不再被调用。
- 修复前 RED：新增 3 例均失败（旧实例/旧 factory 命中缓存，旧 dispose 被调用）。
- 修复后验证：
  - `cd packages/kernel && bun test`：149 pass / 0 fail（15 files）
  - `cd packages/kernel && bun run typecheck`：通过
