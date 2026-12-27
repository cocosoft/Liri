# kernel SystemGraph 根因候选同距离路径选择修复方案

- Issue: [#540](https://github.com/cocosoft/Liri/issues/540) `[bug][kernel] SystemGraph.findRootCauseCandidates 同距离剪枝丢弃更高因果权重路径，平行边/多路径下评分与证据链被弱边抢占`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/systemgraph/SystemGraph.ts`
  - `packages/kernel/tests/systemgraph.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 平行边场景选到弱因果边（`assignedTo` 0.2 而非 `dependsOn` 1.0） | `visited` 仅记录首次最短距离，`seenAt === depth` 直接 `continue`，后续同距离更强路径被丢弃 |
| 同距离多路径场景得分/证据链被先遍历的弱路径固定 | 候选与 frontier 路径在首次到达时写入，后续同距离更优路径既不替换候选也不更新 frontier 的 `path` |
| 结果依赖边注册顺序/字典序 | 同上，首次到达即胜出 |

**成功标准**：最短距离优先不变；同一节点在相同最小距离存在多条路径时选取 `score` 更高者，候选 `path`/`pathEvidenceRefs`/`score` 均为最优路径，且更深层节点继承该更优路径；每个节点仍只产出一条候选。

## 2. 实施原则

- 在 `findRootCauseCandidates()` 内引入 `candidateByNode` 映射管理当前最优候选；不改公开签名、权重常量与排序规则。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增回归测试

在 `packages/kernel/tests/systemgraph.test.ts` 新增测试组：

1. **平行边**：`a -[assignedTo, weak]-> failed` 与 `a -[dependsOn, strong]-> failed` 同时存在，`inEdges` 按 `kind` 字母序先遍历 `assignedTo`；断言候选仅 1 条、`score=1.0`、`pathEvidenceRefs=['strong']`、路径边 kind 为 `dependsOn`；
2. **同距离双路径**：`failed <- p1/p2 (assignedTo)`；`p1 <- z (assignedTo, weak-path)`、`p2 <- z (dependsOn, strong-path)`；断言 z 仅 1 条候选、`distance=2`、`score=0.5`、`pathEvidenceRefs=['strong-path']`；
3. 既有距离优先（经 b 的 2 跳与直达 1 跳共存时保留 1 跳）、证据去重、排序、limit 用例不回归。

先运行 `cd packages/kernel && bun test tests/systemgraph.test.ts` 确认 RED。

### Task 2（GREEN）：同距离比较得分并替换最优路径

修改 `SystemGraph.findRootCauseCandidates()`：

- 增加 `candidateByNode: Map<string, RootCauseCandidate>`；
- 遍历 `inEdges(id)` 时：
  - `seenAt < depth` ⇒ 跳过（更短距离已占优）；
  - `seenAt === depth` ⇒ 计算 `newScore`，若 `newScore > existing.score`，更新 `candidateByNode` 并把当前 `next` frontier 中该节点的 `path` 替换为 `nextPath`；
  - 未访问 ⇒ `visited.set(edge.from, depth)`、写入候选并加入 `next`；
- 最终 `candidates = [...candidateByNode.values()]` 后按既有排序规则与 `limit` 截断。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #540`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖平行边、同距离多路径与最优路径继承；
- 既有拓扑序、快照防御性拷贝、根因距离/证据/limit 测试不回归；
- 每个节点仍只返回一条候选，排序/截断逻辑不变。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 同距离得分相同时选择不稳定 | 仅当 `newScore > existing.score` 才替换，相等保留首次（遍历顺序由 `inEdges` 确定性排序保证） |
| frontier 中同一节点多条同距离路径 | 每个节点仅在 `next` 中保留/更新一条记录，替换 `path` 不重复 push |
| 性能 | `candidateByNode` 与 `visited` 同规模，整体仍为有界 BFS |

## 6. 明确不做

- 不改变 `scoreOf = max(边权重) / distance` 公式与 `EDGE_CAUSAL_WEIGHT`；
- 不处理非最短距离上的更强路径（保持「距离优先」既有语义）。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/systemgraph/SystemGraph.ts`：引入 `candidateByNode` 与同距离得分比较，更优路径替换候选并更新 frontier `path`；更短距离仍优先。
- 回归测试（`packages/kernel/tests/systemgraph.test.ts`）新增 2 例：平行边选最强边、同距离双路径选更高权重路径。
- 修复前 RED：平行边候选 score=0.2/evidence=['weak']；双路径 z 得分 0.1/evidence=['weak-path']。
- 修复后验证：
  - `cd packages/kernel && bun test`：165 pass / 0 fail（20 files）
  - `cd packages/kernel && bun run typecheck`：通过
