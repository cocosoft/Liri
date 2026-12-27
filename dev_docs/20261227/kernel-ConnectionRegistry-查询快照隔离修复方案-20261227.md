# kernel ConnectionRegistry 查询快照隔离修复方案

- Issue: [#1018](https://github.com/cocosoft/Liri/issues/1018) `[bug][kernel] ConnectionRegistry.getAll/verifyAll 返回内部连接对象引用，外部修改污染注册表状态`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/connections/ConnectionRegistry.ts`
  - `packages/kernel/tests/ConnectionRegistry.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 修改 `getAll()` 返回值会改写注册表内部连接 | `getAll()` 返回 `Array.from(this.connections.values())`，元素为内部对象引用 |
| `getByType`/`getHeartbeatConnections`/`verifyAll().passed` 同样泄漏内部引用 | 均基于 `getAll()` 透传原对象 |
| 外部篡改 status/type/heartbeatCheck/docRef 影响验证与分类结果 | 同上，可变字段直接共享 |

**成功标准**：`getAll()` 返回每个连接的浅拷贝；`getByType`/`getHeartbeatConnections`/`verifyAll().passed` 均不泄漏内部对象；外部修改返回值不影响内部注册表与后续查询；`register`/`deprecate` 对内部对象更新语义不变。

## 2. 实施原则

- `getAll()` 改为 `Array.from(this.connections.values(), (c) => ({ ...c }))`；
- `getByType`/`getHeartbeatConnections`/`verifyAll` 继续复用 `getAll()`（自动获得快照）；不改内部 `connections` Map 与 `deprecate`/`register`；
- TDD：先写失败回归测试确认 RED。

## 3. 任务分解

### Task 1（RED）：新增查询快照隔离回归测试

在 `packages/kernel/tests/ConnectionRegistry.test.ts` 新增用例：

- 注册唯一 id 连接（status:'active'、heartbeatCheck:false、type:'api-route'、docRef:'docs.md'）；
- 拿到 `getAll()` 返回对象后修改 status/docRef/heartbeatCheck/type；
- 断言再次 `getAll()` 与 `verifyAll().passed` 中该连接仍为原值；
- 修改 `verifyAll().passed` 中对象字段后再次查询仍为原值。

先运行 `cd packages/kernel && bun test tests/ConnectionRegistry.test.ts` 确认 RED。

### Task 2（GREEN）：getAll 返回浅拷贝

修改 `ConnectionRegistry.getAll()` 按实施原则返回副本。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #1018`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 getAll 与 verifyAll 两条泄漏路径；
- 既有 docRef 更新用例不回归；
- 内置 4 条连接与 verifyAll 行为/日志不变。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方依赖对象引用相等来修改注册表 | 修改应走 `register`/`deprecate` API；查询接口定位为只读诊断 |
| 性能 | 连接数量少，浅拷贝开销可忽略 |

## 6. 明确不做

- 不增加 `unregister`/`clear` API；
- 不改变 `verifyAll` 返回结构与日志内容。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/connections/ConnectionRegistry.ts`：`getAll()` 返回连接对象浅拷贝。
- 回归测试（`packages/kernel/tests/ConnectionRegistry.test.ts`）新增 1 例，覆盖 getAll/verifyAll 返回值修改不污染内部。
- 修复前 RED：修改 getAll 返回对象后内部 status 变为 deprecated。
- 修复后验证：
  - `cd packages/kernel && bun test`：209 pass / 0 fail（30 files）
  - `cd packages/kernel && bun run typecheck`：通过
