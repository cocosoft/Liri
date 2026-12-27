# SubAgentManager 注册工厂接线修复方案

- Issue: [#1155](https://github.com/cocosoft/Liri/issues/1155) `[bug][agent] SubAgentManager.registerSubAgentType 注册的工厂从未被 createSubAgent 使用（死扩展点）`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/subagent/src/subagent/SubAgentManager.ts`
  - `app/tests/tools/subAgentManagerFactoryRegistry.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `registerSubAgentType` 注册的工厂在创建子代理时无效 | `createSubAgent` 未查询 `subAgentFactories`，始终走 `this.factory` 的 switch 分支 |

**成功标准**：`createSubAgent` 优先按 `config.type` 查询已注册工厂并调用其 `createSubAgent(config)`；未注册时保持既有 switch 行为；start-before-register 流程不变；注销后回退默认工厂。

## 2. 实施原则

- 注册工厂返回的实例仍走既有 `await subAgent.start()` 成功后入 Map 的流程。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增注册工厂用例

`app/tests/tools/subAgentManagerFactoryRegistry.test.ts`：
- 构造 `SubAgentManager(new SubAgentFactory())`；注册 `MarkerFactory`（继承 `SubAgentFactory` 重写 `createSubAgent`，返回带 start 计数的 marker 实例）到 `SubAgentType.CUSTOM`；
- `createSubAgent({type: CUSTOM})` ⇒ 返回 marker 实例且 `createSubAgent` 被调用（当前返回默认 InProcessSubAgent，必失败）；
- `unregisterSubAgentType(CUSTOM)` 后再创建 ⇒ 回退默认工厂实例（非 marker）。

### Task 2（GREEN）：createSubAgent 消费注册表

- `SubAgentManager.ts` `createSubAgent`：
  ```ts
  const registeredFactory = this.subAgentFactories.get(config.type);
  let subAgent: SubAgent;
  if (registeredFactory) {
    subAgent = registeredFactory.createSubAgent(config);
  } else {
    switch (config.type) { ...原分支... }
  }
  await subAgent.start();
  this.subAgents.set(config.id, subAgent);
  ```

### Task 3：验证

- RED → GREEN：新用例 + `teammateManagerSpawnConcurrency` + `teammateBackendStartLifecycle` + `teammateBackendRestartCleanup` + `teammateBackendKillCleanup`；
- 改动文件 ESLint；
- 提交修复（`Fixes #1155`），关闭 issue，回填结果。

## 4. 验收标准

- 注册工厂实际参与创建；注销后回退默认；既有内建/自定义创建与 start 失败清理行为不变。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 注册标准 SubAgentFactory 后递归 | 只在 manager 层调用一次 `registered.createSubAgent`；标准工厂内部不再经过 manager，无递归 |
| 注册工厂返回实例 start 抛错 | 仍由既有流程在 set Map 前抛出，不残留条目 |

## 6. 明确不做

- 不改 SubAgentFactory 内建创建实现；
- 不改 SubAgentManager 生命周期 API（start/stop/pause/resume）；
- 不新增类型字符串校验。

## 7. 实施结果

（待回填）
