# kernel DIContainer 循环校验事务性修复方案

- Issue: [#730](https://github.com/cocosoft/Liri/issues/730) `[bug][kernel] DIContainer 覆盖注册触发循环依赖校验失败时破坏原有服务注册与单例实例（非事务性）`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/di/DIContainer.ts`
  - `packages/kernel/src/core/di/ContainerScope.ts`
  - `packages/kernel/tests/di.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 覆盖注册成环失败后旧服务消失 | `DIContainer.registerDescriptor()` 先调用 `scopeManager.registerDescriptor()` 覆盖旧描述符/清理旧单例与 dispose 登记，再做循环检测，失败直接 `remove(id)` |
| 旧单例实例/`onDispose` 被破坏 | 同上，容器状态已被修改后才校验，回滚只删除不恢复 |
| 破坏「注册失败不残留脏状态」 | 新 id 成环能保证无残留；已存在 id 失败却破坏旧合法状态 |

**成功标准**：循环依赖校验在任何状态修改前完成；成环失败只抛 `DI_CYCLE_DETECTED`（含闭环 `context.cycle`），旧描述符、旧单例缓存、旧 dispose 登记完全保留；新 id 成环仍不写入状态；校验通过后覆盖注册仍按 #495 语义失效旧缓存。

## 2. 实施原则

- 在 `ContainerScope` 新增 `detectCyclesWithDescriptor(descriptor)`：构造 `descriptors` 副本并写入候选描述符，调用 `CycleDetector.detectFrom(candidate, descriptor.id)`，不改当前容器状态；
- `DIContainer.registerDescriptor()` 先做候选校验：成环则记日志并抛 AppError（不修改 scope）；通过后再调用 `scopeManager.registerDescriptor(descriptor)`；
- 保留 `onDispose` 作用域运行时校验（在 `scopeManager.registerDescriptor` 内，仍先于写入前抛错，不破坏旧状态）。

## 3. 任务分解

### Task 1（RED）：新增覆盖注册失败回归测试

在 `packages/kernel/tests/di.test.ts` 新增用例：

1. 注册 singleton `svc`（带 `onDispose`）并解析得到 `original`（factory 调用 1 次）；
2. 尝试覆盖注册同 id 且 `dependencies: ['svc']` 的描述符 → 捕获 `AppError`，断言 `code==='DI_CYCLE_DETECTED'`、`context.cycle` 为 `['svc','svc']`；
3. 断言 `container.has('svc')===true`、`container.resolve('svc')===original`、factory 调用次数仍为 1；
4. `disposeAll()` 仍释放旧实例（`onDispose` 被调用）。

先运行 `cd packages/kernel && bun test tests/di.test.ts` 确认 RED。

### Task 2（GREEN）：预校验候选描述符

修改 `ContainerScope.ts` / `DIContainer.ts`：

```ts
// ContainerScope
detectCyclesWithDescriptor(descriptor: ServiceDescriptor): CycleDetectionResult {
  const candidate = new Map(this.descriptors);
  candidate.set(descriptor.id, descriptor);
  return this.cycleDetector.detectFrom(candidate, descriptor.id);
}
```

```ts
// DIContainer.registerDescriptor
if (this.config.detectCycles) {
  const result = this.scopeManager.detectCyclesWithDescriptor(descriptor);
  if (result.hasCycle) {
    logger.error('循环依赖检测失败', { serviceId: descriptor.id, cycle: result.cycle });
    throw new AppError(..., { cycle: result.cycle });
  }
}
this.scopeManager.registerDescriptor(descriptor);
```

删除原注册后 detect + remove 回滚逻辑。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #730`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖覆盖注册成环失败后旧描述符/单例/dispose 均保留；
- 既有 DI #1（新 id 成环后 has=false 且无脏环）、#2（闭环上下文）、#3–#8、覆盖注册成功用例不回归；
- 不改变 `CycleDetector` 算法与 `DI_CYCLE_DETECTED` 错误结构。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| `detectCycles=false` 配置 | 跳过候选校验，直接 `registerDescriptor`（与既有行为一致） |
| 候选校验与真实注册之间状态变化 | JS 单线程同步执行，无 await，校验与写入连续完成 |
| onDispose 作用域非法 | 候选校验通过后 `scopeManager.registerDescriptor` 仍先做非法 onDispose 校验并抛错，旧状态不被删除/清理 |
| 错误日志重复 | 仅失败时记一次，成功路径不记 |

## 6. 明确不做

- 不改变重复注册成功时的缓存失效语义（#495 已修）；
- 不为 `ContainerScope` 引入完整事务日志/快照机制。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/di/ContainerScope.ts` / `DIContainer.ts`：新增 `detectCyclesWithDescriptor` 候选校验，循环检测前移到任何状态修改之前，失败不再调用 remove 回滚。
- 回归测试（`packages/kernel/tests/di.test.ts`）新增 1 例，覆盖覆盖注册成环失败后旧服务/单例/dispose 保留。
- 修复前 RED：失败后 `container.has('svc')` 为 false（旧服务被删除）。
- 修复后验证：
  - `cd packages/kernel && bun test`：191 pass / 0 fail（26 files）
  - `cd packages/kernel && bun run typecheck`：通过
