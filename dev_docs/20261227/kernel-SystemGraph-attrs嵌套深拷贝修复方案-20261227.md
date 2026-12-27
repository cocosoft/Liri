# kernel SystemGraph attrs 嵌套深拷贝修复方案

- Issue: [#915](https://github.com/cocosoft/Liri/issues/915) `[bug][kernel] SystemGraph attrs 仅浅拷贝，嵌套数组/对象仍与内部共享，修改快照或输入仍污染图状态`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/systemgraph/SystemGraph.ts`
  - `packages/kernel/tests/systemgraph.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 修改快照/读取返回节点的 `attrs` 嵌套数组/对象会污染图内部 | `cloneNode()` 仅 `{ ...node.attrs }` 浅拷贝，嵌套引用共享（如 `projectAgentGraph` 的 `capabilities` / `expertise` 数组） |
| 修改 `addNode` 传入的原始 attrs 嵌套值反向污染内部节点 | `addNode` 存储 `cloneNode(node)` 时 attrs 仅浅拷贝 |
| #526 防御性拷贝契约在嵌套属性上失效 | 未提供 attrs 递归克隆 helper |

**成功标准**：`addNode` 写入与所有读取/快照接口对 `attrs` 做到嵌套数组/普通对象隔离（支持循环引用不爆栈、保留非普通对象原样）；既有浅层 attrs 隔离、拓扑排序、根因候选算法不变。

## 2. 实施原则

- 新增 `cloneValue(value, seen)` 递归克隆：
  - 数组逐项递归克隆；
  - 普通对象（proto 为 `Object.prototype` 或 `null`）逐键递归克隆；
  - 其他对象（Date/Map/类实例/函数等）原样保留；
  - `WeakMap` 缓存已克隆对象处理循环引用；
- `cloneNode()` 对 `attrs` 调用 `cloneValue(node.attrs)`；
- 不改 `SystemNode`/`SystemEdge` 类型与图算法。

## 3. 任务分解

### Task 1（RED）：新增嵌套 attrs 隔离回归测试

在 `packages/kernel/tests/systemgraph.test.ts` 新增 describe：

1. `projectAgentGraph` 生成节点，修改 `snapshot()` 与 `getNode()` 返回值中的 `attrs.capabilities` / `attrs.expertise` 数组，断言图内 attrs 仍为原值；
2. 直接 `addNode` 传入含 `{ nested: { k:'v' }, list: ['a'] }` 的 attrs，修改原对象嵌套值，断言图内 attrs 不变。

先运行 `cd packages/kernel && bun test tests/systemgraph.test.ts` 确认 RED。

### Task 2（GREEN）：递归克隆 attrs

在 `SystemGraph.ts` 实现 `cloneValue` 并让 `cloneNode` 使用 `cloneValue` 复制 `attrs`。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #915`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖读取/快照与写入输入两条嵌套 attrs 污染路径；
- 既有 #526 浅层隔离、拓扑/结构校验、根因候选测试不回归；
- 非普通对象与循环引用处理不抛栈溢出。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| attrs 含循环引用 | `WeakMap` 记录原对象→克隆对象，返回已克隆引用 |
| attrs 含 Date/类实例/函数 | proto 非 plain object 原样返回，避免破坏语义 |
| 性能 | attrs 通常小型扁平/数组；仅在节点读写克隆，图规模小 |

## 6. 明确不做

- 不引入外部深拷贝库/`structuredClone`（后者对函数/类实例会抛错且不保留原型）；
- 不改 `SystemEdge` 克隆逻辑与算法。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/systemgraph/SystemGraph.ts`：新增 `cloneValue` 递归克隆 attrs（数组/普通对象/WeakMap 循环保护），`cloneNode` 改用它。
- 回归测试（`packages/kernel/tests/systemgraph.test.ts`）新增 2 例，覆盖快照/读取嵌套数组隔离与 addNode 输入嵌套污染隔离。
- 修复前 RED：修改 snapshot 的 `attrs.capabilities` 后内部 attrs 出现 `'hacked'`；修改输入 attrs 后内部出现 `list:['a','b']`。
- 修复后验证：
  - `cd packages/kernel && bun test`：195 pass / 0 fail（26 files）
  - `cd packages/kernel && bun run typecheck`：通过
