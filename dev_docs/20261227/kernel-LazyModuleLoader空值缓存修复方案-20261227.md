# kernel LazyModuleLoader 空值缓存修复方案

- Issue: [#945](https://github.com/cocosoft/Liri/issues/945) `[bug][kernel] LazyModuleLoader 以 instance !== null 判定已加载，factory 返回 null/undefined 时永不缓存且 isLoaded/getSync 失真`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/utils/LazyModuleLoader.ts`
  - `packages/kernel/tests/LazyModuleLoader.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| factory 返回 null/undefined 时每次 get 都重新执行 factory | 用 `instance !== null` 判定已加载，合法 null/undefined 结果与「未加载」状态混淆 |
| `isLoaded()` 恒 false、`getSync()` 抛未加载 | 同上 |
| `loadSync()` 不缓存 null/undefined 结果 | 同上 |

**成功标准**：factory 正常 resolve 为 `null`/`undefined` 也算已加载并缓存（同代际、validator 通过）：后续 `get()` 复用缓存不再调用 factory、`isLoaded()===true`、`getSync()` 返回该值、`loadSync()` 同理；未加载/validator 失效/reset 语义不变。

## 2. 实施原则

- 新增 `private hasInstance = false;` 独立记录加载完成状态；`instance: T | null` 仅作存储槽（读取时 `as T`）；
- 保留 #558 的 `generation` 在途加载失效逻辑；
- `get()` validator 失效时置 `hasInstance=false; instance=null` 再重新加载；
- `reset()` 同步清 `hasInstance=false`。

## 3. 任务分解

### Task 1（RED）：新增空值缓存回归测试

在 `packages/kernel/tests/LazyModuleLoader.test.ts` 新增用例：

- `new LazyModuleLoader<null>(() => { calls++; return null; })`；
- 首次 `get()` 返回 null，断言 `isLoaded()===true`、`getSync()===null`、第二次 `get()` 返回 null 且 `calls===1`；
- `new LazyModuleLoader<undefined>(() => undefined).loadSync()` 返回 undefined 后 `isLoaded()===true`、`getSync()===undefined`。

先运行 `cd packages/kernel && bun test tests/LazyModuleLoader.test.ts` 确认 RED。

### Task 2（GREEN）：独立 hasInstance 标记

修改 `LazyModuleLoader` 各方法按实施原则使用 `hasInstance` 判定/设置。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #945`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 async get null 缓存与 sync loadSync undefined 缓存；
- 既有并发单飞、reset 代际失效、validator 与 loadSync 异步检测用例不回归；
- 不改构造函数/公开方法签名。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| validator 对 null 实例返回 false | 按既有逻辑置空并重新 factory；需要缓存 null 的调用方不应配置 invalid validator |
| 类型断言 `as T` 在 hasInstance=true 时安全 | 仅成功加载（经 factory/loadSync 且代际校验）后置 true，null 值正是 T 的合法值 |
| reset 在途加载 | generation 校验仍阻止旧结果写回（包括 hasInstance） |

## 6. 明确不做

- 不改变 validator 签名与调用时机；
- 不新增错误码或加载统计。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/utils/LazyModuleLoader.ts`：新增 `hasInstance` 标记替代 `instance !== null` 判定，async/sync 加载均正确缓存 null/undefined。
- 回归测试（`packages/kernel/tests/LazyModuleLoader.test.ts`）新增 1 例，覆盖 null/undefined 缓存、isLoaded、getSync 与不重复 factory。
- 修复前 RED：get(null) 后 `isLoaded()` 返回 false、第二次 get 重复调用 factory。
- 修复后验证：
  - `cd packages/kernel && bun test`：200 pass / 0 fail（27 files）
  - `cd packages/kernel && bun run typecheck`：通过
