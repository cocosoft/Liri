# kernel lazySingleton Proxy 写入转发修复方案

- Issue: [#475](https://github.com/cocosoft/Liri/issues/475) `[bug][kernel] lazySingleton Proxy set trap 将写入落到空代理目标，读取属性抛 TypeError 且实例状态未更新`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/lazySingleton.ts`
  - `packages/kernel/src/kernel.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 经 Proxy 赋值后真实实例未更新 | `set` trap 用 `Reflect.set(instance, prop, value, receiver)`，`receiver` 为 Proxy；按规范属性被定义到 Proxy 的空目标 `{}` 上而不是 `instance` |
| 赋值后读取同名属性抛 `TypeError` | `Proxy` 目标上留下不可配置/不可写属性，`get` trap 返回 `instance` 上的旧值，违反 Proxy 不变量 |
| getter / 私有字段读取失败 | `get` trap 用 `Reflect.get(instance, prop, receiver)`，访问器 `this` 指向 Proxy |
| `delete proxy.foo` 不生效 | 未声明 `deleteProperty` trap（`Object.defineProperty` 同理），操作落在空目标上 |

**成功标准**：通过 `lazySingleton` 代理执行的属性读取、赋值、`defineProperty`、`delete` 均作用于 factory 产出的真实实例；访问器 `this` 指向真实实例；延迟实例化与单次实例化语义不变。

## 2. 实施原则

- 只修复 `lazySingleton` 的 Proxy 转发语义，不改公开签名与求值时机。
- `get`/`set`/`deleteProperty`/`defineProperty` 一律使用真实 `instance`（访问器 receiver 亦为 `instance`）。
- TDD：先写失败回归测试确认 RED，再改最小实现。

## 3. 任务分解

### Task 1（RED）：新增回归测试

在 `packages/kernel/src/kernel.test.ts` 的 `lazySingleton` 测试组补充：

1. 通过 Proxy 设置属性后读回新值，直接读取 factory 返回的真实实例也看到新值；
2. `delete` 与 `Object.defineProperty` 经 Proxy 转发到真实实例；
3. 访问器 getter（含 `#private` 字段）经 Proxy 读取时 `this` 指向真实实例；
4. 原有延迟实例化、单次实例化、方法 `this` 绑定用例保持通过。

先运行测试确认新增用例 RED。

### Task 2（GREEN）：修正 Proxy traps

修改 `packages/kernel/src/core/lazySingleton.ts`：

- `get`：`Reflect.get(instance, prop, instance)`；
- `set`：`Reflect.set(instance, prop, value, instance)`；
- 新增 `deleteProperty`：`Reflect.deleteProperty(instance, prop)`；
- 新增 `defineProperty`：`Reflect.defineProperty(instance, prop, descriptor)`（必要时先实例化）。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`
- `cd packages/kernel && bun run typecheck`
- `cd app && bun test tests/utils/common.test.ts`
- 回填本方案「实施结果」，提交修复（`Fixes #475`），关闭 Issue。

## 4. 质量保证

- 回归用例覆盖赋值回读、实例可见性、删除/定义属性转发、访问器 `this`；
- 原有 `lazySingleton` 延迟/单例/方法调用测试不回归；
- 代理仍然只在首次访问时触发 factory。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 访问器 receiver 改为实例后与旧行为不同 | 旧行为是缺陷（`this` 指向 Proxy），改为实例为正确语义 |
| 新增 trap 影响 `Object.keys` / `in` / descriptor 读取 | 这些 trap 已转发到 `instance`，目标对象保持空壳但可扩展，不变量满足 |
| 其他调用方依赖向 Proxy 目标写属性 | 无此合法用例；系统内 `coordinator` 等导出对象期望写入真实实例 |

## 6. 明确不做

- 不重构 `lazySingleton` 为其他实现（如 class wrapper），保持纯 HOF 与零依赖；
- 不改动 `packages/service/src/runtime/coordinator.ts` 等消费方。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/lazySingleton.ts`：`get` / `set` / `deleteProperty` / `defineProperty` 均以真实实例为 target/receiver 转发；`has` / `ownKeys` / `getOwnPropertyDescriptor` 同样统一经 `getInstance()`。
- 回归测试（`packages/kernel/src/kernel.test.ts`）新增 3 例：
  1. 经 Proxy 赋值后读回新值且真实实例同步更新；
  2. 读取含 `#private` 字段的 getter 时 `this` 指向真实实例；
  3. `defineProperty` 与 `delete` 转发到真实实例。
- 修复前 RED：新增 3 例均失败（Proxy 不变量 `TypeError` / 私有字段访问 `TypeError` / `defineProperty` 未落到真实实例）。
- 修复后验证：
  - `cd packages/kernel && bun test`：145 pass / 0 fail（15 files）
  - `cd packages/kernel && bun run typecheck`：通过
  - `cd app && bun test tests/utils/common.test.ts`：48 pass / 0 fail

