# kernel SystemGraph 防御性拷贝修复方案

- Issue: [#526](https://github.com/cocosoft/Liri/issues/526) `[bug][kernel] SystemGraph 快照/读取接口泄漏内部对象引用，外部修改污染图状态且 inEdges 与 listEdges 数据分叉`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/systemgraph/SystemGraph.ts`
  - `packages/kernel/tests/systemgraph.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 修改 `snapshot()` / `getNode()` / `listNodes()` / `topologicalOrder()` 返回值会污染图内部节点状态 | 读取接口直接返回 `this.nodes` 内对象引用，`addNode` 仅浅拷贝顶层且 `attrs` 仍共享 |
| 修改 `listEdges()` / `outEdges()` / `inEdges()` / `snapshot()` 返回值会污染图内部边状态 | 读取接口直接返回 `this.edges` / `this.inIndex` 内对象引用 |
| `inEdges` 与 `listEdges` 数据分叉、根因评分/证据可被输入对象篡改 | `addEdge` 向 `edges` 推入 `{ ...edge }` 克隆，却向 `inIndex` 推入原始 `edge` 引用；调用方事后修改原对象只影响 `inEdges` |

**成功标准**：所有读取/快照方法返回防御性副本（节点含 `attrs` 浅拷贝，边为副本），外部修改任意返回值或 `addNode`/`addEdge` 传入的原始对象均不影响图内部状态；`inEdges` 与 `listEdges` / `snapshot` 始终一致；拓扑序、根因候选评分与证据链语义不变。

## 2. 实施原则

- 根因修复在 `SystemGraph` 内部：统一克隆 helper，写入时克隆、读取/快照时克隆；不改公开 API 与图算法。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增防御性拷贝回归测试

在 `packages/kernel/tests/systemgraph.test.ts` 新增测试组：

1. 修改 `snapshot().nodes[0]`（含 `attrs` 字段）、`getNode()` 返回值、`listNodes()` 返回值后，内部节点 label/attrs 仍为原值；修改 `snapshot().edges[0]` 后内部边不变；
2. `addEdge(edge)` 后修改原 `edge` 的 `kind` / `evidenceRef`，`listEdges()` 与 `inEdges()` 仍返回原值、二者一致；修改 `inEdges()` 返回的边不污染后续 `inEdges()`；`findRootCauseCandidates` 评分仍按 `dependsOn` 权重且证据链为原 evidenceRef；
3. 修改 `topologicalOrder()` 返回节点不影响内部节点。

先运行 `cd packages/kernel && bun test tests/systemgraph.test.ts` 确认 RED。

### Task 2（GREEN）：统一克隆写入与读取

修改 `SystemGraph.ts`：

- 新增克隆 helper：`cloneNode`（复制顶层并浅拷贝 `attrs`）、`cloneEdge`（复制边）；
- `addNode` 存入 `cloneNode(node)`；`addEdge` 创建单个 `storedEdge = cloneEdge(edge)` 同时写入 `edges` 与 `inIndex`；
- `getNode` / `listNodes` / `topologicalOrder` 返回 `cloneNode`；
- `listEdges` / `outEdges` / `inEdges` / `snapshot` 返回 `cloneEdge`。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #526`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖快照/读取接口隔离、输入边事后修改、`inEdges` 与 `listEdges` 一致性、根因评分与证据链；
- 既有拓扑序、结构校验、根因检索、投影测试不回归；
- 不改动 `systemgraph/types.ts` 类型与公开方法签名。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方依赖对象引用相等（`getNode(id) === getNode(id)`） | SystemGraph 文档定位为「纯内存、只读投影」，本期无生产调用点；返回副本符合快照/只读语义 |
| `attrs` 为深层嵌套对象时浅拷贝仍共享嵌套引用 | 节点 attrs 为领域附加载体（如字符串数组，projectAgentGraph 已复制数组）；本次按顶层 + attrs 浅拷贝修复现有直接污染路径，不引入安全深拷贝的循环引用复杂度 |
| 性能开销 | 图规模小（任务/智能体数量级）；克隆成本远低于错误状态污染风险 |

## 6. 明确不做

- 不改用不可变数据结构或引入外部依赖；
- 不修改 `SystemGraph` 的排序/根因评分算法。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/systemgraph/SystemGraph.ts`：新增 `cloneNode` / `cloneEdge`，写入与读取/快照均返回克隆；`addEdge` 向 `edges` 与 `inIndex` 写入同一个克隆 `storedEdge`。
- 回归测试（`packages/kernel/tests/systemgraph.test.ts`）新增 3 例：快照/读取接口隔离、原 edge 事后修改与 `inEdges`/`listEdges` 一致性及根因评分/证据、拓扑序返回节点隔离。
- 修复前 RED：新增用例失败（snapshot 修改后 `getNode` 变 `mutated`；`inEdges` evidenceRef 变 `hacked`）。
- 修复后验证：
  - `cd packages/kernel && bun test`：159 pass / 0 fail（19 files）
  - `cd packages/kernel && bun run typecheck`：通过
