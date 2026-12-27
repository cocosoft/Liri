# kernel KnowledgeService SPI options 转发修复方案

- Issue: [#512](https://github.com/cocosoft/Liri/issues/512) `[bug][kernel] KnowledgeService SPI 转发代理 runCompile 丢弃 options 参数，force/model/domain 全部失效`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/spi/KnowledgeService.ts`
  - `packages/kernel/tests/KnowledgeService.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 通过 SPI 调用 `runCompile({ force: false })` 时实现收到 `undefined` | `_proxy.runCompile` 写成 `() => _service?.runCompile()`，未声明/转发 `options` 形参 |
| `model` / `domain` 等 `KnowledgeCompileOptionsDto` 字段全部失效 | 同上，参数在代理边界被丢弃 |
| 生产维护任务行为偏离调用意图 | `knowledgeMaintenance.ts` 与 `AutoDream.ts` 均传 `{ force: false }`，被代理吞掉后实现按缺省行为处理 |

**成功标准**：`resolveKnowledge().runCompile(options)` 将 `options` 原样转发给已注册实现；未注册时仍返回空编译结果 `{ compiled: 0, skipped: 0, errors: [] }`。

## 2. 实施原则

- 只修正 `KnowledgeService.ts` 中 `runCompile` 代理的参数转发，不改端口契约与装配守卫。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增回归测试

新增 `packages/kernel/tests/KnowledgeService.test.ts`：

1. 未注册时调用 `resolveKnowledge().runCompile({ force: true })` 返回空编译结果（既有降级语义）；
2. 通过 `markSpiRegistered('aiAccess')` 满足 `knowledge` 装配顺序守卫后，调用 `registerKnowledgeSpi(container, fakeImpl)` 注册捕获入参的假实现；
3. 调用 `resolveKnowledge().runCompile({ force: false, model: 'm1', domain: 'd1' })`，断言假实现收到的 options 与传入对象深等（修复前为 `undefined`）；
4. 断言返回值来自已注册实现。

先运行 `cd packages/kernel && bun test tests/KnowledgeService.test.ts` 确认 RED。

### Task 2（GREEN）：转发 options

修改 `packages/kernel/src/core/spi/KnowledgeService.ts`：

```ts
runCompile: (options) =>
  _service?.runCompile(options) ?? Promise.resolve(EMPTY_COMPILE),
```

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #512`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 options 转发与未注册降级；
- 内核既有 154 条测试不回归（含 SPI 装配顺序守卫测试）；
- 不改动 `knowledge` 与 `aiAccess` 的依赖声明。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 已注册实现依赖 options 缺省（旧行为恒 undefined） | 端口契约本就声明 `options?: KnowledgeCompileOptionsDto`，实现应自行处理 undefined；现有调用方均显式传 `{ force: false }`，转发后恢复调用方意图 |
| 测试写入模块级 `_service` 影响同进程后续测试 | 内核其他测试不消费 `resolveKnowledge()`；用例在 `afterEach` 重置 SPI 装配登记，假实现仅在测试内注册 |

## 6. 明确不做

- 不修改 `packages/infra` 调用方（`knowledgeMaintenance.ts` / `AutoDream.ts`）；
- 不重构其他 SPI 代理（仅修复本次 `runCompile` 参数丢失）。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/spi/KnowledgeService.ts`：`runCompile` 代理改为 `(options) => _service?.runCompile(options) ?? Promise.resolve(EMPTY_COMPILE)`。
- 回归测试（`packages/kernel/tests/KnowledgeService.test.ts`）新增 1 例，覆盖未注册降级 + 注册后 options 原样转发与返回值透传。
- 修复前 RED：注册假实现后收到 `options === undefined`（期望 `{ force: false, model: 'm1', domain: 'd1' }`）。
- 修复后验证：
  - `cd packages/kernel && bun test`：155 pass / 0 fail（18 files）
  - `cd packages/kernel && bun run typecheck`：通过
