# kernel ConnectionRegistry docRef 更新修复方案

- Issue: [#1011](https://github.com/cocosoft/Liri/issues/1011) `[bug][kernel] ConnectionRegistry.register 更新已有连接时遗漏 docRef，旧文档引用残留`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/connections/ConnectionRegistry.ts`
  - `packages/kernel/tests/ConnectionRegistry.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 重新注册已有连接变更 `docRef` 不生效，文档引用陈旧 | `register()` 更新分支逐项赋值 from/to/type/status/heartbeatCheck，遗漏 `existing.docRef = conn.docRef` |
| 重新注册不传 docRef 无法清除旧值 | 同上 |
| 更新语义与其它字段不一致 | 同上 |

**成功标准**：已存在 id 重新 register 时 `docRef` 与其它字段一致更新（含 `undefined` 清除）；`getAll()` 返回该连接新值；原有 from/to/type/status/heartbeatCheck 更新与 registeredAt 保留语义不变。

## 2. 实施原则

- 在 `register()` 更新分支补充 `existing.docRef = conn.docRef;`；
- 不改 `getAll`/`getByType`/`verifyAll` 结构；
- TDD：先写失败回归测试确认 RED。

## 3. 任务分解

### Task 1（RED）：新增 docRef 更新回归测试

新增 `packages/kernel/tests/ConnectionRegistry.test.ts`：

- 用唯一 id 注册连接（docRef:'old.md'），再次注册同 id 更新 from/to/type/status/heartbeatCheck/docRef:'new.md'；
- 断言 `getAll().find(id)` 中 docRef 为 'new.md' 且其它字段为更新值；
- 第三次注册同 id 不传 docRef，断言 docRef 为 `undefined`。

先运行 `cd packages/kernel && bun test tests/ConnectionRegistry.test.ts` 确认 RED。

### Task 2（GREEN）：更新分支补充 docRef 赋值

修改 `ConnectionRegistry.ts` 更新分支。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #1011`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 docRef 变更与清除；
- 既有模块内置 4 条连接注册不受影响；
- 不改变 `deprecate`、`verifyAll` 行为与日志。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方重注册未传 docRef 但期望保留旧文档链接 | 更新语义为「以最新注册定义为准」，与 from/to/status 等字段一致；需保留则显式传入 |
| 全局单例测试污染 | 测试使用独立唯一 id `docref-update-case`，不影响内置连接 id |

## 6. 明确不做

- 不重构 ConnectionRegistry 的全局单例/防御性拷贝；
- 不改 `verifyAll` 的返回结构。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/connections/ConnectionRegistry.ts`：更新分支补充 `existing.docRef = conn.docRef;`。
- 回归测试（`packages/kernel/tests/ConnectionRegistry.test.ts`）新增 1 例，覆盖 docRef 变更/清除与其它字段更新。
- 修复前 RED：更新后 docRef 仍为 'old.md'。
- 修复后验证：
  - `cd packages/kernel && bun test`：208 pass / 0 fail（30 files）
  - `cd packages/kernel && bun run typecheck`：通过
