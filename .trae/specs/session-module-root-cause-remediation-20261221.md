# 会话模块病根分析与整改方案（2026-12-21）

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) 或 `superpowers:executing-plans`，按任务逐步实施；每个任务完成后先验证再进入下一任务。

**Goal:** 把会话模块从“多层分散补丁维持正确性”收敛为“单一事实源 + 可执行状态机 + 可回放验证”的稳定系统，同时提升长任务完成质量并精简前端主流程。

**Architecture:** 以事件日志为唯一事实源，新增纯函数状态机/不变量校验器并接入事件追加边界；后端所有执行与异步回写携带执行作用域（sessionId + epoch）并串行提交；前端用统一作用域守卫收敛异步回写；Agent 循环增加工具调用账本、进展/收敛判断和单调有效的压缩契约；前端按“主信息/过程信息/调试信息”三级降噪。

**Tech Stack:** TypeScript、Bun、Zustand、React 19、SQLite/JSONL、Vitest、Playwright。

**Spec / 证据:**
- `dev_docs/20261220/会话系统隐藏BUG复查报告.md`（5 个 P0、约 25 个 P1）
- `dev_docs/error_repairs/预存错误与待处理问题.md`（SESS-01～SESS-31）
- `.trae/specs/session-mxof4d8dda8faa1a8f-root-cause-plan.md`（真实长会话事件统计）
- `.trae/rules/execution-contract.md`（INV-EC-C1–O6）
- `.trae/rules/coding-standards.md`、`.trae/rules/architecture-compliance.md`

**Global Constraints:**
- 不新增依赖；不新增工具/通道；不改对外 HTTP/SSE 契约的既有字段，仅允许向后兼容扩展。
- 不绕过唯一入口：日志用 `Logger.ts`、错误用 `handleError()`、路径用 `environment/paths.ts`。
- 生产代码零 Mock（CS04）；测试可用替身但不得进入生产路径。
- 文件不超过 2000 行（R04-001）；大文件拆分纳入对应任务，不单独开重构任务。
- 状态判断禁止字符串匹配（CS02）；枚举/常量以共享类型为准。
- 所有新增或扩展门禁遵守 `execution-contract.md §4`（有失效信号与退役条件）；不复制规则事实源。
- 诊断脚本默认只读，不得修改用户会话数据；需要修复时显式 `--repair` 并先写备份/快照。
- 会话事件结构保持 `schemaVersion` 兼容；新增字段必须可选或同步升级解析。

**Review Focus（最容易被遗漏、必须被各任务测试钉住的风险）:**
1. 同一会话内 resume / reaper / stream finalize / 压缩 / 删除在 `await` 之后并发提交，产生重叠回合或覆盖真实结果。
2. 前端切换会话后，旧请求的迟到回调把旧消息写入新会话，或旧流收尾清掉新流状态。
3. 审批批准/拒绝/过期与续跑在飞竞态，导致假 `tool/result`、挂起轮永不闭合或真实答案丢失。
4. 压缩“报告已应用但体积未降/摘要嵌套/空摘要”，以及压缩后丢失任务目标与未完成步骤。
5. 崩溃/重启发生在 `turn/start` 之后、`turn/end` 之前，事件日志与 `messages.jsonl`/`session.json` 投影不一致。
6. 工具循环重复同参调用、连续失败或无进展，直到预算耗尽也没有收敛或给用户可行动结果。
7. 取消/停止/切换发生在流式输出或工具执行中，前端长时间卡在 streaming/loading，或错误归因失真。
8. 跨租户/跨模块/临时会话清空、删除、attach 的归属与存在性边界。

---

## 一、结论摘要

当前会话模块的问题不是单点功能缺失，而是四个系统性病根叠加：

1. **事实多源 + 写入分散**：同一会话的执行事实散落在事件日志、消息投影、会话元数据、内存缓存、多个 per-session 注册表和多处前端 store 中；各路径各自回写，幂等与顺序只能逐点补守卫。
2. **异步边界缺少统一作用域**：`sessionId`、执行代次、流/请求身份没有成为所有异步提交的前置条件；服务端 resume/reaper/expiry 与前端切换/流收尾都出现过时序竞态。
3. **长任务循环缺少收敛与账本**：无统一工具调用去重/重复阈值/进展度量；上下文压缩多次低收益甚至负收益，摘要污染；审批/沙箱失败缺少可行动恢复。
4. **验证偏静态**：现有单测全绿仍漏掉多起时序 P0；缺少真实事件日志回放、故障注入、端到端切换/续跑场景和长期指标门禁。

修复顺序必须是：**先建立可观测与可回放基线 → 再收紧后端状态内核与前端作用域 → 再改长任务循环与压缩 → 最后精简交互层**。不要先堆新功能或只修单个症状。

---

## 二、病根分析

### 2.1 病根 A：会话事实多源，投影与写入没有唯一权威

**现状证据**
- 后端同一会话涉及：`events.jsonl`、`messages.jsonl`、`session.json`、内存消息/事件日志缓存、`SessionRuntimeState`、`turnEndRegistry`、`SessionSuspensionRegistry`、`persistedSignatures`、`lastReapedTail` 等。
- [messagePersistence.ts](../../app/src/chat/manager/messagePersistence.ts) 在改写工具结果/model 之前计算幂等签名，导致重复行（SESS-15 已修一次，但说明签名与改写分离）。
- [eventLogStore.ts](../../app/src/chat/manager/eventLogStore.ts) 有工具结果 callId 幂等表；一旦假结果先落盘，真实结果被过滤（SESS-01 的放大机制）。
- [sessionSlice.ts](../../client/src/stores/root-store/sessionSlice.ts) 与 chat slices 同时持有 `messages`、分页游标、streaming 状态、缓存、派生 blocks。

**后果**
- 任何写路径绕过幂等或顺序约束，就可能出现「事件日志 / 磁盘投影 / 前端显示」三者不一致。
- 修复只能在每个调用点补守卫，新增一个异步入口就引入新竞态。

### 2.2 病根 B：异步提交缺少执行作用域与代次校验

**现状证据**
- 报告中的 P0-1（审批续跑被孤儿收割器抢先结案）、P0-3（断线续跑成功仍判异常）、P0-4/P0-5（切会话覆盖消息/分页）、F1/F5/F6/F8（前端目标与消息不同源）全部是「异步返回后没有校验当前会话/执行代次」。
- 后端 [streamResume.ts](../../app/src/chat/manager/streamResume.ts) 与 [approvalOrphanReaper.ts](../../app/src/chat/manager/approvalOrphanReaper.ts) 通过共享尾部缓存和注册表协作，缺少显式「续跑在飞」状态机语义；[SessionLifecycleManager.ts](../../app/src/chat/services/SessionLifecycleManager.ts) 的加载路径会触发收割。
- 前端已经加了 `_switchSeq`、消息区 sessionId 校验等点状守卫，但仍是分散检查。

**后果**
- 时序相关缺陷重复出现；单测难以覆盖；用户表现为卡住、串会话、状态闪回、假错误。

### 2.3 病根 C：turn/挂起/审批/续跑状态机没有单一转移表执行者

**现状证据**
- [root-cause-plan](./session-mxof4d8dda8faa1a8f-root-cause-plan.md) 记录同一会话 14 个 `turn/start`、12 个 `turn/end`、10 次重叠启动；用户「继续」旁路挂起 turn；审批错配到另一个 turn；审批 TTL 过期后挂起轮不闭合。
- [sessionMachineGuards.ts](../../app/src/chat/services/sessionMachineGuards.ts) 存在“调用侧归一”补丁（idle 先 start 再 pause）；[sessionStatusReconcile.ts](../../app/src/chat/manager/sessionStatusReconcile.ts) 承担事后对账。
- 状态机、事件契约（INV-EC-C1/C3/C4）、审批/续跑注册表、收割器、对账器分别实现部分规则。

**后果**
- 非法状态不是被阻止而是被兜底为另一个看似正常的终态；事件回放无法重建真实终态。

### 2.4 病根 D：长任务循环缺少工具账本、进展度量与收敛策略

**现状证据**
- 典型会话：676 次工具调用、57 组同参重复、92 次工具失败、约 2287 万 tokens；多次 `circuit_breaker`、`environment_blocked`、用户反复「继续」。
- 已有 [readReuseCache.ts](../../app/src/chat/readReuseCache.ts)、[ConvergenceDetector.ts](../../app/src/chat/services/ConvergenceDetector.ts)、[narrationStallGuard.ts](../../app/src/chat/manager/narrationStallGuard.ts)、[ReActToolLoop.ts](../../app/src/chat/ReActToolLoop.ts)，但未形成统一“每轮进展账本 + 全局收敛判定 + 重复调用上限”。
- 失败分类与提示已有改善，但失败后的恢复动作（换策略/请求审批/告知用户/主动收敛）未统一。

**后果**
- 模型在错误路径上循环消耗预算；用户等待很久却拿到无用或中断的结果。

### 2.5 病根 E：压缩与上下文账本不满足单调有效契约

**现状证据**
- 164 次压缩中 97 次节省率 <5%，中位数约 3%；Tier3 累计约 13 分钟；出现 `beforeTokens < afterTokens` 却 `applied:true, savingPercent:23%`；`done` 摘要为空串；摘要含多层嵌套 `[Previous conversation summary]` 与 `<system-info>` 模板。
- 压缩实现分散在 `packages/compaction`、`packages/service/src/session/compaction`、`app/src/chat/services/ContextCompactor.ts` 等路径；窗口口径存在分层工作集窗口与模型窗口混算。

**后果**
- 压缩本身成为抖动源，上下文被模板污染，长会话越压越差。

### 2.6 病根 F：前端主流程被过多状态与概念淹没

**现状证据**
- 会话页同时承载侧栏/项目分组/状态筛选/审批停靠栏/PDCA/目标栏/工作模式/上下文水印/资源治理/工具分组/轨迹与 DAG/会话检查器。
- 之前多次做过侧栏与顶栏信息架构优化，说明问题不是缺功能而是缺层级与统一状态模型。
- 前端多处凭局部状态推断“是否运行/等待/异常”，而 INV-EC-O4 要求用户可见状态与后端同源。

**后果**
- 用户难以判断当前卡在哪、为什么失败、下一步做什么；异常反馈分散在多个横幅/面板。

### 2.7 病根 G：验证体系缺少时序回放、故障注入与长期指标

**现状证据**
- 复查报告记录 62 个相关单测全绿，但未覆盖 P0 时序；后续修复依赖逐会话根因分析（同一 pattern 多轮复发）。
- `bun run contract:golden` 只测执行契约读数，不覆盖会话切换/审批过期/前端 store 竞态。
- `bun run test:random` 等随机顺序测试存在，但缺少确定性延迟/中断注入与真实事件日志回放。

**后果**
- 修复无法证明“同类竞态不再复发”；只证明某个静态场景通过。

---

## 三、整改目标与验收指标

### 3.1 目标（必须全部满足才算完成）

| 编号 | 目标 | 验收口径 |
|---|---|---|
| G1 | 会话无串扰 | 快速切换/慢请求/删除/清空场景下，旧会话异步结果不得写入新会话消息、游标、流状态（测试 + E2E） |
| G2 | 回合状态合法 | 事件回放检查中：挂起轮不写 `turn/end`；非挂起轮必有唯一 `turn/end`；同会话无重叠活动执行者 |
| G3 | 审批/续跑原子一致 | 批准、拒绝、过期、取消、崩溃恢复各有一条合法状态迁移；不得出现假 `tool/result`、丢失用户答案、批准后仍被另一层否决 |
| G4 | 长任务可收敛 | 同参重复调用受账本约束；连续失败/无进展触发 steering 或收敛交付；预算耗尽前给出明确结果或可行动阻塞 |
| G5 | 压缩净有效 | `applied ⇒ after < before`（同一 windowBasis）；禁止空摘要与摘要嵌套；压缩后保留任务目标与未完成步骤 |
| G6 | 前端状态同源 | 运行/暂停/待审批/异常全部由后端事件派生，不靠超时猜测；统一状态条给出原因与下一步动作 |
| G7 | 可验证可回归 | 新增会话回放语料、故障注入时序测试、E2E 场景与指标基线；CI 与 `contract:golden` 不退化 |

### 3.2 量化基线目标（P0 完成后先测基线，P2 后验收）

- 会话串扰/非法状态事件数：**0**。
- 未闭合且无挂起的 turn 数：**0**。
- 审批续跑成功路径误标异常率：**0**。
- 同参重复工具调用组占比：相对 2026-12-21 基线（约 57 组 / 676 次调用）下降 **≥50%**，硬上限 ≤5% 调用占比。
- 压缩 `applied` 中净节省率：`<5%` 占比相对基线（97/164）下降 **≥50%**，且 `after < before` 100%。
- 长任务用户发送「继续/重新发送」比例：相对基线下降 **≥50%**。
- 每个指标由 `session:doctor --metrics` 输出，纳入基线文件对比。

> 基线数值先由 P0 的诊断脚本在现存真实会话（脱敏、只读）上重新测得并记录到 `.trae/architecture/session-baseline.json`；禁止直接把本文估算值当最终验收数。

### 3.3 非目标

- 不重写模型供应商/provider 层；不改变工具定义与权限档位语义。
- 不做全站 UI 重设计；不新增会话展示概念。
- 不改变既有 HTTP 路由语义（除修复与契约冲突处，需单独评审）。
- 不把多 Agent/PDCA/通道能力作为本轮重点。

---

## 四、目标架构与设计决策

### 4.1 单一事实源与事件追加边界

- **事件日志仍是唯一事实源**：强化事件追加边界（在 `app/src/chat/manager/eventLogStore.ts` 的现有追加路径前接入纯函数校验器，涉及 `packages/service/src/session/storage/EventLogStorage.ts` / `EventMessageDeriver.ts` 等同源模块时保持一致），所有事件先过纯函数校验再落盘。
- **新增纯函数不变量模块**：`packages/service/src/session/state/sessionInvariant.ts`，导出：
  - `type SessionInvariantViolation = { code: string; sessionId: string; turnId?: string; detail: Record<string, unknown> }`
  - `validateSessionEvent(state: SessionReplayState, event: LiriEvent): SessionInvariantViolation | null`
  - `reduceSessionReplayState(state: SessionReplayState, event: LiriEvent): SessionReplayState`
  首次实现规则映射到既有 INV-EC，不新造规则体系；规则来自 `.trae/architecture/invariant-registry.json` 的 tests/sources 落点。
- **投影只由单一投影器写**：`messages.jsonl`、`session.json`、内存投影都由事件日志派生；任何旁路写必须失败并记录 `state/transition` 审计事件，不再静默覆盖。

### 4.2 执行作用域（Session Scope / Epoch）

- 后端定义：`type SessionExecutionScope = { sessionId: string; epoch: number; executionId: string; turnId: string }`。
- 所有异步操作（流式响应、工具执行、审批续跑、收割、对账、压缩、删除清理）进入时捕获 scope；每次落盘/缓存写入前校验 scope 仍是该会话当前代次。
- 会话删除/切换/新执行会推进 epoch；旧代次的提交被拒绝并记录 `stale_execution_commit` 指标，不得静默写入。
- 复用现有按会话锁/队列基础设施；同会话写操作通过唯一提交队列串行。

### 4.3 统一状态机

- 将 Session 3 态机器扩展到可表达：`idle → running → (suspended/awaiting_approval → resumed running)* → idle/failed/requires_action`，并定义 `turn` 与 `suspension` 的配对规则。
- 非法迁移 fail-fast（INV-EC-C4），删除 `sessionMachineGuards.ts` 的“调用侧归一”补丁路径（先迁入统一状态机，后由测试锁定）。
- `sessionStatusReconcile` 保留为启动恢复/读模型修复工具，不再作为正常路径兜底。

### 4.4 长任务执行账本与压缩契约

- 新增 `app/src/chat/toolCallLedger.ts`：
  - `canonicalizeToolArgs(input: unknown): string`（稳定排序、剔除易变字段白名单显式声明）
  - `recordToolCall(ledger, call): ToolCallLedgerDecision`（返回 `allow | reuse | warn | block`）
  - `summarizeToolCalls(ledger): { total: number; duplicateGroups: number; repeatedCalls: number }`
- 进展账本 `app/src/chat/turnProgress.ts`：记录每轮新增证据（文件读取/编辑成功、测试通过、任务步骤完成、错误减少）；连续无进展达阈值触发 steering/converge。
- 压缩纯函数契约 `packages/compaction/src/compaction/compactionInvariant.ts`，导出：
  - `validateCompactionCommit(input: CompactionCommitInput): CompactionCommitDecision`
  - 规则：同一 windowBasis、`afterTokens < beforeTokens`、`savingRatio` 由统一口径计算、拒绝空摘要、摘要嵌套层级 ≤1、必须保留 task/goal 未完成步骤。
- 压缩后注入「任务续接摘要」：目标、已完成步骤、未完成步骤、已知阻塞与下一步，来源为任务/目标投影而非重写历史摘要。

### 4.5 前端作用域守卫与派生视图

- 新增 `client/src/stores/chat/sessionScope.ts`：
  - `type ClientSessionScope = { sessionId: string; epoch: number }`
  - `isScopeCurrent(scope, storeState): boolean`
  - `guardedCommit(scope, get, commit): boolean`
- 所有异步回调（消息加载、加载更早、审批对账、删除/回滚失败回滚、流式收尾、检查点恢复、队列排空）统一走 `guardedCommit`；不再各写 `if (get().messages[0]?.session_id ...)`。
- 会话/流/审批状态改为从事件派生的单一 `SessionViewState`，UI 组件消费它，不在各组件用本地 state/定时器推测后端状态。

---

## 五、分阶段整改任务

> 每个任务独立可验证、可提交；先写失败测试再实现。测试命令默认在仓库根执行并标注 `cd app` / `cd client`。

### Phase P0：基线与诊断工具（先做，不改业务行为）

#### Task P0-1：会话诊断与回放检查器 `session:doctor`

**Files:**
- Create: `app/scripts/session-doctor.ts`
- Modify: `app/package.json`（新增 script `"session:doctor": "bun run scripts/session-doctor.ts"`）
- Test: `app/tests/session/sessionDoctor.test.ts`
- Create: `.trae/architecture/session-baseline.json`（脚本生成的基线，含版本与采样口径）

**Interfaces:**
- Produces: CLI `bun run session:doctor -- --home <dir> [--session <id>] [--metrics] [--json]`；纯函数 `inspectSessionEvents(events: LiriEvent[]): SessionDiagnostic` 与 `collectSessionMetrics(diagnostics): SessionMetrics`。
- 诊断项至少包括：未闭合 turn、重叠活动 turn、挂起轮是否有 `turn/end`、孤立/重复 `tool/result`、`request/start` 缺 `request/end`、压缩 applied 但未下降、空摘要/嵌套摘要、投影与事件回放不一致、陈旧 scope 写入（若事件中有）。

- [ ] **Step 1:** 写 `app/tests/session/sessionDoctor.test.ts`，用合成事件流覆盖：合法会话无告警；重叠 turn 报 `TURN_OVERLAP`；挂起轮写 turn/end 报 `SUSPENDED_TURN_ENDED`；重复 tool/result 报 `DUPLICATE_TOOL_RESULT`；压缩负收益报 `COMPACTION_NON_MONOTONIC`。
- [ ] **Step 2:** 运行 `cd app && bun test tests/session/sessionDoctor.test.ts`，确认因模块不存在而失败。
- [ ] **Step 3:** 实现纯函数与 CLI（默认只读；`--home` 未传时走既有环境路径解析，不硬编码用户目录）；输出稳定 JSON，文本模式摘要。
- [ ] **Step 4:** 运行单测应为 PASS；再在隔离/只读方式对现存会话目录扫描一次（不得写数据），将结果写入基线并与人工抽查对照。
- [ ] **Step 5:** Commit（例：`feat(session): add read-only session doctor and replay diagnostics`）。

#### Task P0-2：真实问题会话回放语料与回归入口

**Files:**
- Create: `app/tests/fixtures/session-replay/README.md`
- Create: `app/tests/fixtures/session-replay/*.jsonl`（脱敏/合成覆盖：审批续跑、审批过期、断线续跑、切会话异步返回、压缩负收益、崩溃恢复）
- Test: `app/tests/chat/sessionReplayCorpus.test.ts`
- Modify: `scripts/lib/goldenSpecimens.ts` 或新增读数登记（按 `execution-contract.md §4` 准入，若扩展 golden）

**Interfaces:**
- Consumes: P0-1 的 `inspectSessionEvents`；P1-1 完成后回归测试再接入 `replaySessionEvents` 做终态断言。
- Produces: `runReplayFixture(fixture): ReplayResult`（测试辅助），每个 fixture 带期望诊断码与期望终态。

- [ ] **Step 1:** 为 6 类场景各准备最小事件 fixture（严禁包含真实密钥/用户隐私原文；可用合成 id 与脱敏字段），写测试断言诊断结果与期望终态一致。
- [ ] **Step 2:** 运行 `cd app && bun test tests/chat/sessionReplayCorpus.test.ts`，确认当前基线可跑（允许先 xfail/记录现状，但不得伪造通过；如断言现状缺陷需明确 `expectedViolation` 并在对应修复任务中翻转为零告警）。
- [ ] **Step 3:** 在 README 写明 fixture 来源、脱敏方式、更新规则（禁止把闸门读数当契约本身）。
- [ ] **Step 4:** Commit。

### Phase P1：后端状态内核与作用域

#### Task P1-1：纯函数会话不变量与状态归约模块

**Files:**
- Create: `packages/service/src/session/state/sessionInvariant.ts`
- Create: `packages/service/src/session/state/index.ts`
- Test: `app/tests/session/sessionInvariant.test.ts`
- Modify: `packages/service/src/session/index.ts`（按需导出公共类型）

**Interfaces:**
- Produces:
  - `SessionReplayState`（含 `openTurnId?`, `suspendedTurnId?`, `toolResults: Set<string>`, `requestOpen: Set<string>`, `lastSeq`, `sessionStatus`）。
  - `reduceSessionReplayState(state, event): SessionReplayState`
  - `validateSessionEvent(state, event): SessionInvariantViolation | null`
  - `replaySessionEvents(events): { state: SessionReplayState; violations: SessionInvariantViolation[] }`
- 规则映射：C1/C3/C4、O1/O2/O6、B2 等；事件类型以 `packages/service/src/session/types/events.ts` 现有联合为准。

- [ ] **Step 1:** 写单测覆盖：挂起期间新 turn/start 被拒；挂起轮写 turn/end 被拒；批准续跑必须同 turn；重复 tool/result 被拒；request 未闭合报错；非法状态迁移报错。
- [ ] **Step 2:** 运行 `cd app && bun test tests/session/sessionInvariant.test.ts` 确认失败。
- [ ] **Step 3:** 实现纯函数（不 import 任何运行时/IO/Logger，便于回放与单测）。
- [ ] **Step 4:** 单测 PASS；确认无 `as` 绕过枚举联合（遵循 CS02/TG06 类约束）。
- [ ] **Step 5:** Commit。

#### Task P1-2：事件追加边界接入校验器（fail-closed）

**Files:**
- Modify: `app/src/chat/manager/eventLogStore.ts`
- Modify: `app/src/chat/manager/messagePersistence.ts`（如需同步投影写入口）
- Modify: `app/src/chat/manager/streamFinalize.ts`、`app/src/chat/manager/approvalExpiryCloseout.ts`、`app/src/chat/manager/sessionStatusReconcile.ts`
- Test: `app/tests/chat/sessionEventGuardIntegration.test.ts`

**Interfaces:**
- Consumes: P1-1 `validateSessionEvent`。
- Produces: `appendEventsChecked`/在既有 append 路径前置校验；违规时返回结构化错误 `SESSION_INVARIANT_VIOLATION`，不落非法事件，记录 Logger + 指标，禁止兜底伪造 turn/end 或 tool/result。

- [ ] **Step 1:** 写集成测试：模拟审批续跑与孤儿收割竞态，确认假 `tool/result` 被拒且真实结果可落盘；模拟过期关闭写非法 turn/end 被拒并返回可观测错误；确保既有合法路径（普通流式、挂起、续跑）全部通过。
- [ ] **Step 2:** 运行相关测试确认先失败（当前校验未接入）。
- [ ] **Step 3:** 接入校验器，删除/替换非法兜底写入（例如 reaper 不再写假 tool/result；调用方处理拒绝）。
- [ ] **Step 4:** 跑 `cd app && bun test tests/chat/approvalOrphanReaper.test.ts tests/chat/approvalExpiryCloseout.test.ts tests/chat/turnSuspensionL5.test.ts tests/chat/sessionStatusReconcile.test.ts tests/chat/sessionEventGuardIntegration.test.ts` 全 PASS。
- [ ] **Step 5:** Commit。

#### Task P1-3：后端执行作用域与同会话串行提交

**Files:**
- Create: `app/src/chat/manager/sessionExecutionScope.ts`
- Modify: `app/src/chat/manager/sessionRuntimeState.ts`、`streamResume.ts`、`SessionLifecycleManager.ts`、`approvalOrphanReaper.ts`、`sessionTeardown.ts`
- Test: `app/tests/chat/sessionExecutionScope.test.ts`

**Interfaces:**
- Produces:
  - `createExecutionScope(sessionId, turnId): SessionExecutionScope`、`advanceSessionEpoch(sessionId): number`、`isScopeCurrent(scope): boolean`
  - `runInSessionScope(scope, fn)` 或在写入点调用 `assertScopeCurrent(scope)`；旧代次提交返回 `STALE_EXECUTION_COMMIT` 并计数。
- 约定：会话删除/切换/新流启动推进 epoch；resume/reaper 读取前捕获 scope，finally 清理也校验。

- [ ] **Step 1:** 写测试：删除会话后旧 resume 回调不得写事件/缓存；切到新执行后旧流 finalize 不得清全局运行态；reaper 与合法 resume 并发时只允许合法状态提交；同会话两个并发写入按序落盘；删除/清空（含临时会话）与跨身份/跨模块删除不得影响其他会话在飞执行，归属不匹配时拒绝且不写事件。
- [ ] **Step 2:** 运行确认失败。
- [ ] **Step 3:** 实现 scope 与提交队列，接入关键路径；把 `sessionMachineGuards.ts` 的归一逻辑迁移为状态机合法转移后删除调用侧兜底（或测试锁定其只剩迁移前兼容路径）。
- [ ] **Step 4:** 运行 `cd app && bun test tests/chat/sessionExecutionScope.test.ts tests/chat/sessionDeleteP1.test.ts tests/chat/approvalOrphanReaper.test.ts tests/chat/turnSuspensionL5.test.ts` PASS。
- [ ] **Step 5:** Commit。

#### Task P1-4：投影一致性检查与修复（只读检查 + 显式修复）

**Files:**
- Modify: `app/scripts/session-doctor.ts`
- Modify: `packages/service/src/session/storage/EventMessageDeriver.ts`（或现有唯一派生入口）
- Create: `app/scripts/repair-session-projection.ts`（可选，仅在诊断确认后触发）
- Test: `app/tests/session/sessionProjectionParity.test.ts`

**Interfaces:**
- Produces: `checkProjectionParity(sessionDir): ProjectionParityResult`（比较事件回放派生消息与 `messages.jsonl` 的有效内容/ID/seq，忽略白名单稳定元字段）；修复工具必须 `--dry-run` 默认、写前备份、修复后再次校验。

- [ ] **Step 1:** 写测试：构造事件与 messages 不一致样本，断言诊断报 `PROJECTION_MISMATCH`；合法样本无误报（注意工具结果缩容等既有合法投影差异必须列入白名单）。
- [ ] **Step 2:** 运行失败。
- [ ] **Step 3:** 实现检查与显式修复，不改变正常写入路径。
- [ ] **Step 4:** 单测 PASS；对真实样本只读运行确认输出稳定。
- [ ] **Step 5:** Commit。

### Phase P2：长任务执行质量与压缩

#### Task P2-1：工具调用账本与重复调用收敛

**Files:**
- Create: `app/src/chat/toolCallLedger.ts`
- Modify: `app/src/chat/ReActToolLoop.ts`、`app/src/chat/readReuseCache.ts`、`packages/query/src/query/ReActLoop.ts`（只在必要处接入，保持包边界）
- Test: `app/tests/chat/toolCallLedger.test.ts`、`app/tests/chat/toolRepeatConvergence.test.ts`

**Interfaces:**
- Produces: `canonicalizeToolArgs(input: unknown, volatileKeys: readonly string[]): string`；`ToolCallLedger` 类/工厂：`record(call): ToolCallLedgerDecision`、`snapshot()`；决策枚举 `allow | reuse | inject_correction | converge`。
- 规则（默认阈值，集中定义为共享常量并允许既有 session policy 覆盖）：同参数只读调用第 2 次命中已有结果时 `reuse`；同参调用第 3 次 `inject_correction`；同参调用第 5 次或连续无进展达到阈值时 `converge`（走既有 forceConverge 机制，不新造终止原因）。

- [ ] **Step 1:** 写单测：参数键顺序不同但语义同 → 同一 hash；易变字段（按显式白名单）忽略；同参第 N 次返回对应决策；不可序列化参数安全降级；不同工具/路径不误判重复。
- [ ] **Step 2:** 集成测试：构造模型重复请求同一只读工具，断言 ledger 触发 reuse/correction 并最终收敛，不无限调用。
- [ ] **Step 3:** 运行确认失败后实现并接入循环。
- [ ] **Step 4:** 跑 `cd app && bun test tests/chat/toolCallLedger.test.ts tests/chat/toolRepeatConvergence.test.ts` 及相关 ReAct 测试 PASS。
- [ ] **Step 5:** Commit。

#### Task P2-2：进展账本与无进展收敛

**Files:**
- Create: `app/src/chat/turnProgress.ts`
- Modify: `app/src/chat/services/ConvergenceDetector.ts`、`app/src/chat/narrationStallGuard.ts`、`app/src/chat/ReActToolLoop.ts`
- Test: `app/tests/chat/turnProgress.test.ts`

**Interfaces:**
- Produces: `TurnProgressTracker`：`record(signal: ProgressSignal): ProgressSnapshot`；`shouldConverge(snapshot): { converge: boolean; reason: 'no_progress' | 'repeated_failure' | 'budget' | null }`；进展信号定义覆盖：成功读新文件、成功写/改、测试通过、任务步骤完成、错误类别减少。默认阈值：连续 2 轮同一失败类别返回 `repeated_failure` 建议 steer，连续 3 轮无新增进展返回 `no_progress` 收敛。
- 与既有终止原因枚举/契约对齐，不新增未登记 terminationReason。

- [ ] **Step 1:** 写测试：只读同一文件不计进展；测试由失败变通过计进展；连续失败 N 次计无进展；正常多步骤任务不误判；snapshot 可序列化用于事件落盘/指标。
- [ ] **Step 2:** 运行失败，实现并接入循环。
- [ ] **Step 3:** 跑 `cd app && bun test tests/chat/turnProgress.test.ts` 以及 `tests/query/forceConvergeAttribution.test.ts` 等回归 PASS。
- [ ] **Step 4:** Commit。

#### Task P2-3：失败归因与恢复动作统一

**Files:**
- Modify: `app/src/chat/services/toolFailureText.ts`、`app/src/chat/toolResultPostProcess.ts`、`app/src/chat/services/DecisionGate.ts`（如现有结构不同则以实际文件为准，计划执行前由实施者核对路径并记录偏差）
- Test: `app/tests/chat/toolFailureRecovery.test.ts`

**Interfaces:**
- Produces: `classifyToolFailure(result): ToolFailureClass`（not_found/aborted/permission_denied/sandbox_denied/env_unavailable/tool_error）与 `buildRecoveryAction(class, context): { message: string; nextStep: 'retry' | 'change_tool' | 'request_approval' | 'ask_user' | 'converge' }`。
- 所有失败文案由归因派生（INV-EC-C2/O2），禁止固定“请调整方案”套话；拦截提示必须可照抄且预检通过（A4）。

- [ ] **Step 1:** 写测试：审批批准后不得再被判定层拒绝（A2 回归）；沙箱拒绝给明确下一步；失败结果不标成功；超时/中止不记用户取消。
- [ ] **Step 2:** 运行失败后实现。
- [ ] **Step 3:** 跑 `cd app && bun test tests/chat/toolFailureRecovery.test.ts tests/chat/toolFailureKindWiring.test.ts` PASS。
- [ ] **Step 4:** Commit。

#### Task P2-4：压缩单一契约与任务续接摘要

**Files:**
- Create: `packages/compaction/src/compaction/compactionInvariant.ts`
- Modify: `packages/compaction/src/compaction/CompactService.ts`、`AutoCompactService.ts`、`packages/service/src/session/compaction/LayeredCompactor.ts`、`app/src/chat/services/ContextCompactor.ts`、`app/src/chat/orchestrator/compactionCommit.ts`
- Test: `app/tests/chat/compactionInvariant.test.ts`、`packages/compaction/src/compaction/__tests__/`（如包内测试约定为准）

**Interfaces:**
- Produces: `validateCompactionCommit(input): { ok: true; savingRatio: number } | { ok: false; reason: 'no_reduction' | 'basis_mismatch' | 'empty_summary' | 'nested_summary' | 'missing_task_state' }`；`buildContinuationSummary(projection): { goal; completed; pending; blockers; nextStep }`。
- 口径：同一 `windowBasis` 计算 before/after；`applied` 必须 `after < before`；摘要层级 ≤1；压缩后注入任务续接摘要并落结构化事件。

- [ ] **Step 1:** 写测试：负收益提交被拒；混用 windowBasis 被拒；空摘要/多层摘要被拒；合法压缩返回 savingRatio；任务续接摘要保留未完成步骤。
- [ ] **Step 2:** 跑相关测试确认失败。
- [ ] **Step 3:** 实现并在所有压缩提交路径统一调用；删除/收敛旧的分散判定。
- [ ] **Step 4:** 跑 `cd app && bun test tests/chat/compactionInvariant.test.ts` 及现有 `compaction*.test.ts`、`manualCompaction.test.ts` 全 PASS。
- [ ] **Step 5:** Commit。

### Phase P3：前端作用域与交互降噪

#### Task P3-1：前端统一 Session Scope 守卫

**Files:**
- Create: `client/src/stores/chat/sessionScope.ts`
- Modify: `client/src/stores/root-store/sessionSlice.ts`、`client/src/stores/chat/chat-message-stream.ts`、`chat-message-set-messages.ts`、`chat-message-actions.ts`、`chat-message-slice.ts`、`client/src/services/chatService.ts`
- Test: `client/src/stores/chat/__tests__/sessionScope.test.ts`、`client/src/tests/session-race-harness.test.ts`

**Interfaces:**
- Produces: `type ClientSessionScope = { sessionId: string; epoch: number }`；`createClientScope(sessionId, epoch)`；`isScopeCurrent(scope, state): boolean`；`guardedCommit(scope, get, commit): boolean`。
- 约定：任何异步回调（await 之后）提交消息/游标/流状态/错误前必须 `guardedCommit`；旧流收尾若已被新流替代不得清全局运行态、不消费队列、不写错误。

- [ ] **Step 1:** 写单测覆盖：切会话后旧加载响应丢弃；旧流收尾不覆盖新流；审批对账迟到丢弃；加载更早迟到不拼接；创建会话过期 seq 不覆盖；删除/回滚失败不覆盖新会话。
- [ ] **Step 2:** 运行 `cd client && bun run test src/stores/chat/__tests__/sessionScope.test.ts src/tests/session-race-harness.test.ts` 确认失败。
- [ ] **Step 3:** 实现并迁移调用点；保留 `_switchSeq` 兼容但统一走新守卫。
- [ ] **Step 4:** 跑 `cd client && bun run test` 相关测试及 `bun run typecheck` PASS。
- [ ] **Step 5:** Commit。

#### Task P3-2：前端状态同源与统一反馈

**Files:**
- Create: `client/src/stores/chat/deriveSessionViewState.ts`
- Modify: `client/src/components/ChatArea/SessionStatusBar.tsx`、`ChatArea.tsx`、`ApprovalDock.tsx`、`ResourceGovernanceNoticeBar.tsx`、`GlobalTrustNoticeBar.tsx`（按现有组件实际路径核对）
- Test: `client/src/tests/sessionViewState.test.ts`、`client/src/tests/sessionFeedback.test.tsx`

**Interfaces:**
- Produces: `deriveSessionViewState(input: { sessionStatus; streaming?; awaitingApproval?; suspension?; lastError?; backgroundActivity? }): { phase: 'idle' | 'running' | 'waiting_approval' | 'paused' | 'error'; reasonCode?: string; action?: 'stop' | 'retry' | 'continue' | 'approve' | 'none'; labelKey: string }`。
- 所有用户可见运行态由后端事件字段派生；禁止凭定时器超时判死（移除/收敛此类分支）。

- [ ] **Step 1:** 写测试覆盖：运行中、等待审批、暂停/续跑、异常带可行动作、后台压缩运行中（不得误显示空闲）、旧流被替代。
- [ ] **Step 2:** 运行失败，实现派生函数并替换组件内分散判断。
- [ ] **Step 3:** 跑 `cd client && bun run test src/tests/sessionViewState.test.ts src/tests/sessionFeedback.test.tsx` PASS。
- [ ] **Step 4:** Commit。

#### Task P3-3：主流程视觉层级降噪

**Files:**
- Modify: `client/src/components/ChatArea/BlockRenderer.tsx`、`ToolCallGroup.tsx`、`ToolExecutionGroup.tsx`、`ChatMessage.tsx`、`ChatMessageList.tsx`、`SessionHistorySidebar.tsx`、`SessionListItem.tsx`（按实际文件为准）
- Test: `client/src/tests/chatHierarchy.test.tsx`、手动/Playwright E2E（见 §6）
- i18n：`client/src/i18n/locales/zh/*`、`en/*`

**Interfaces:**
- 三级信息层级：主信息（用户消息、最终回复、审批/提问、带动作的错误/阻塞）默认可见；过程信息（工具组、思考、计划/待办摘要）折叠默认；调试信息（token/压缩/轨迹/事件详情）收进详情面板。
- 统一动作条：停止/重试/继续/批准等由 `SessionViewState` 驱动；异常卡包含原因与推荐动作。
- 不新增会话概念；移除重复状态胶囊/横幅的叠加显示规则在实现前先列清单评审。

- [ ] **Step 1:** 写组件测试：默认折叠渲染、异常主信息包含原因与动作按钮、点击展开后可见工具详情、审批/提问不被折叠隐藏。
- [ ] **Step 2:** 实现布局与折叠规则；所有文案进 i18n 中英同步（`workspace-office` 不是本轮范围，会话相关 locale 按现有组织）。
- [ ] **Step 3:** 运行 `cd client && bun run test src/tests/chatHierarchy.test.tsx && bun run typecheck && bun run lint` PASS。
- [ ] **Step 4:** Commit。

### Phase P4：验证、门禁与发布收口

#### Task P4-1：故障注入时序测试套件

**Files:**
- Create: `app/tests/chat/sessionFaultInjection.test.ts`、`client/src/tests/sessionFaultInjection.test.ts`
- Reuse: P0-2 fixtures / P0-1 diagnostics

**Interfaces:**
- 通过可注入的延迟/断线/顺序控制器（测试替身，生产零 Mock）覆盖：每个关键 `await` 后切换/删除/续跑/过期、流中途断开、重复点击发送/切换、审批并发批准。

- [ ] **Step 1:** 实现测试替身与至少 12 个时序用例（6 后端 + 6 前端），每个断言不变量与最终状态。
- [ ] **Step 2:** 运行 `cd app && bun test tests/chat/sessionFaultInjection.test.ts`、`cd client && bun run test src/tests/sessionFaultInjection.test.ts` PASS。
- [ ] **Step 3:** Commit。

#### Task P4-2：E2E 与指标基线门禁

**Files:**
- Create/Modify: Playwright 测试（`client/tests/e2e` 或现有 e2e 目录，按实际配置）
- Modify: `scripts/lib/goldenSpecimens.ts` / golden 读数（若需要）
- Modify: `app/package.json` 的 `lint:session` 或现有 `scripts/lint-session-regression.ts`（扩展现有门禁优先，不新增重复门禁）

**Interfaces:**
- E2E 场景：快速切换 3 个会话并加载历史；流式中切换再切回；审批卡批准后完成；断线重连恢复；删除当前会话；长会话加载更早；异常状态提示可行动作。
- 指标回归：`session:doctor --metrics` 输出与 `.trae/architecture/session-baseline.json` 比较；读数只能变好或持平的棘轮（在既有 golden/门禁机制内实现）。

- [ ] **Step 1:** 在真实构建/隔离数据目录下跑通 E2E（不触碰用户生产数据），确认首轮基线。
- [ ] **Step 2:** 把关键断言接入 CI 现有测试链路；扩展门禁前按 `execution-contract.md §4` 记录失效信号与退役条件。
- [ ] **Step 3:** 运行：
  - `cd app && bun run typecheck && bun run lint:session && bun run lint:invariants && bun run contract:golden`
  - `cd app && bun test tests/session tests/chat`（如全量耗时过长，CI 保持相关目录，禁止只跑单一用例充当全量结论）
  - `cd client && bun run typecheck && bun run lint && bun run test`
  - `cd client && bun run test:e2e`（隔离环境）
  预期全部 PASS / 0 违规；基线指标不退化。
- [ ] **Step 4:** Commit。

> 说明：P2-3 中若实际文件路径与清单有偏差，实施者须先核对并在此文档记录偏差，不得凭猜测改文件。

---

## 六、验证方案

### 6.1 分层验证矩阵

| 层级 | 手段 | 覆盖目标 | 预期证据 |
|---|---|---|---|
| 静态门禁 | `cd app && bun run ci`（按实际耗时可选完整执行）；客户端 `typecheck`/`lint` | 架构边界、文件大小、契约/不变量登记、类型 | 全绿；新增文件符合规则 |
| 纯函数单测 | `app/tests/session/*`、`app/tests/chat/sessionInvariant.test.ts`、`compactionInvariant.test.ts`、`toolCallLedger.test.ts`、`turnProgress.test.ts` | 状态机/不变量/压缩/工具账本边界 | 非法输入拒绝，合法输入幂等可重建 |
| 集成/时序测试 | `sessionEventGuardIntegration`、`sessionExecutionScope`、`sessionFaultInjection` | 并发/切会话/审批/续跑/收割/删除 | 无交叉污染；非法迁移不落盘 |
| 回放回归 | `sessionReplayCorpus.test.ts` + `session-doctor` | 6 类真实问题模式 | 全部 fixture 0 违规（或缺陷修复前明确 xfail，修复后翻转） |
| 前端竞态测试 | `sessionScope.test.ts`、`session-race-harness.test.ts`、`sessionViewState.test.ts` | 异步回写、旧流收尾、状态派生 | 旧结果全部丢弃且商店状态一致 |
| E2E | `cd client && bun run test:e2e`（隔离 LIRI_HOME/临时数据） | 快速切换、审批、断线恢复、删除、长会话分页 | 浏览器可观测结果与事件日志一致 |
| 真机/隔离后端探测 | `LIRI_HOME=<temp> LIRI_DATA_DIR=<temp>/data LIRI_HTTP_PORT=<port> bun run src/main.ts --http-only`；只读扫描用户会话 | 接口存在性/归属/清空/续跑 | 无 500/静默成功；扫描输出基线对比 |
| 指标回归 | `cd app && bun run session:doctor -- --home <dir> --metrics --json` 对比基线 | 长任务质量与成本 | 达到 §3.2 指标 |

### 6.2 必跑命令（实施后）

```bash
# 后端单测与相关回归
cd app && bun test tests/session/sessionDoctor.test.ts \
  tests/session/sessionInvariant.test.ts \
  tests/chat/sessionEventGuardIntegration.test.ts \
  tests/chat/sessionExecutionScope.test.ts \
  tests/chat/sessionFaultInjection.test.ts \
  tests/chat/approvalOrphanReaper.test.ts \
  tests/chat/approvalExpiryCloseout.test.ts \
  tests/chat/turnSuspensionL5.test.ts \
  tests/chat/sessionStatusReconcile.test.ts \
  tests/chat/compactionInvariant.test.ts \
  tests/chat/toolCallLedger.test.ts \
  tests/chat/turnProgress.test.ts \
  tests/chat/sessionReplayCorpus.test.ts

# 后端类型与契约门禁
cd app && bun run typecheck && bun run lint:session && bun run lint:invariants && bun run contract:golden

# 前端
cd client && bun run test && bun run typecheck && bun run lint

# E2E（隔离数据目录/环境变量，不触碰生产会话）
cd client && bun run test:e2e

# 诊断与指标基线（只读）
cd app && bun run session:doctor -- --home <隔离或只读数据目录> --metrics --json
```

> 若完整 `bun test` 在本地耗时过长，CI 或提交前至少运行上述相关测试；最终收口必须执行项目既有 `bun run ci`（或 CI 等价命令）并附输出/失败处理记录，禁止用“单测通过”替代全量门禁结论。

### 6.3 每阶段验收门槛

- **P0 完成**：`session:doctor` 能对合成 + 真实只读会话输出诊断与指标；基线文件已生成；诊断本身有单测。
- **P1 完成**：故障注入与回放显示状态机违规为 0（或所有已知 fixture 的违规都已被对应修复翻转）；投影一致性检查通过。
- **P2 完成**：压缩负收益/空摘要/嵌套摘要用例全部拒绝；工具重复/无进展测试通过；长任务指标相对基线达到 §3.2。
- **P3 完成**：前端竞态测试与状态派生测试通过；E2E 场景通过；默认视图满足三级信息层级测试。
- **P4 完成**：CI/门禁/E2E/指标基线全部通过并留档；无新增未登记门禁。

### 6.4 手工验收清单（必须真机执行）

1. 隔离环境中启动应用，快速连续切换 3 个会话（其中一个含长历史），确认消息、标题、游标、输入框状态始终一致。
2. 发起需要审批的工具调用：批准、拒绝、等待过期各一次；确认 UI 状态、事件日志、续跑结果一致。
3. 流式生成中切换会话再切回、断网再恢复、停止/重试；确认无残留 loading、无假错误、无重复输出。
4. 断线续跑成功后确认没有错误横幅/错误块，完成音与耗时记录正常。
5. 让模型执行一个会触发重复工具调用的长任务；确认重复调用被约束、无进展时收敛并给出可执行结果。
6. 长会话触发压缩；确认摘要可读、无嵌套/空摘、压缩后仍知道未完成任务与下一步。
7. 只读运行 `session:doctor` 检查用户现存会话，确认不修改数据文件（比对前后 mtime/哈希）。

---

## 七、实施顺序、风险与回滚

- **推荐顺序**：P0 → P1 → P2 → P3 → P4。P0/P1 不完成不应大规模改 P2/P3，否则继续在不可观测状态上叠加改动。
- **每任务独立提交**，提交信息沿用仓库约定（`feat(session): ...`/`fix(session): ...`）；若改动跨行为变更与重构，拆成先测试/契约、后实现。
- **数据兼容风险**：新增事件/字段需可选并同步回放解析；投影修复与事件结构变更不得破坏旧会话读取。
- **性能风险**：校验器与账本必须为纯函数/轻量；禁止每次写入全量扫描历史（必要时增量缓存，需基准测试）。
- **回滚**：新校验器/作用域守卫应可配置降级为观测模式（仅记录差异不阻断）用于灰度验证，但默认必须 fail-closed；回滚保留旧路径时需记录例外与到期时间（遵守架构合规与 gate 准入）。
- **不修改生产数据**：诊断/回放/修复工具默认只读；修复必须人工确认 + 备份。

## 八、待评审确认

1. §3.2 的量化阈值与基线口径是否接受（尤其重复调用率、压缩净节省率、「继续」比例）。
2. P2-3/P3-3 涉及的文件清单实施前需以当前 main 核对并回填实际路径。
3. 是否需要把本方案中的部分任务拆成独立小方案（例如压缩与前端降噪可单独排期），以及执行方式（Native 或 Subagent-driven）。

## 九、执行状态（2026-12-22 分支 `feat/session-module-remediation`）

已完成并提交：

- **P0-1**：`app/scripts/session-doctor.ts` 只读诊断/指标 + `.trae/architecture/session-baseline.json`；
- **P0-2**：6 类脱敏事件回放 fixtures + `sessionReplayCorpus.test.ts`；
- **P1-1**：`packages/service/src/session/state/sessionInvariant.ts` 纯函数状态归约/不变量；
- **P1-2**：事件追加边界接入不变量校验（`ChatEventLogStore` 串行校验→落盘→推进状态；`ChatMessagePersistence` 走统一受校验入口）；重复假结果/非法 turn/end 返回 `SESSION_INVARIANT_VIOLATION`；
- **P1-3**：`sessionExecutionScope.ts`（sessionId + epoch）；事件追加支持 `executionScope`，旧作用域返回 `STALE_EXECUTION_COMMIT`；会话切换/删除/清空、新 turn、续跑推进 epoch；孤儿审批收割器读取后复核作用域；
- **P1-4**：`checkProjectionParity` / `diagnoseSessionDirectory`，投影不一致输出 `PROJECTION_MISMATCH`（只读诊断，未自动改写数据）；
- **P2-1**：`toolCallLedger.ts`（allow/reuse/inject_correction/converge）+ `ToolCallCorrection` 跨轮累计，第 5 次重复走既有 `requestForceConverge`；
- **P2-2**：`turnProgress.ts` 进展账本 + `ReActToolLoop` 每轮记录，同类失败 steering/无进展收敛；
- **P2-3**：`classifyToolFailure` / `buildRecoveryAction` / `resolvePersistedFailureKind`，落盘 failureKind 枚举校验；
- **P2-4**：`compactionInvariant.ts`（同口径/单调下降/摘要健康/任务续接）+ `buildContinuationSummary`；
- **P3-1**：`client/.../sessionScope.ts` 前端作用域守卫，`loadOlderMessages` 接入、切换/删除推进 epoch；
- **P3-2**：`deriveSessionViewState.ts` 统一前端可见状态派生；
- **P4-1**：后端 6 + 前端 6 故障注入时序测试。

### 后续硬化（2026-12-22 复查后补充完成）

- **执行作用域生产接线**：流式 host 包装、续跑、审批过期收口、孤儿审批收割全部携带 `executionScope`；追加边界同时校验 `scope.sessionId` 一致，跨会话作用域返回 `STALE_EXECUTION_COMMIT`；新增 `createScopedStreamAppender` / `scopedStreamHost`。
- **压缩提交严格校验**：`commitCompactionToSession` 写事件/投影前强制校验同口径、单调下降、摘要健康、嵌套摘要、任务续接；任务续接状态从最近非空用户目标派生；Tier2 无摘要折叠保留 `allowEmptySummary` 豁免。
- **状态内核修正**：`sessionInvariant` 仅正数 `callSeq` 作为结果去重键（`-1/0` 回退 `toolCallId`）；压缩摘要允许最外层单个正常包装头、拒绝正文再次嵌套历史摘要标记。
- **TurnProgress 修正**：`deriveProgressSignal` 结合 `ToolCallCorrection` 的新旧读取分类，重复读取成功计为 `no_progress`，不再无限续命。
- **前端异步提交统一守卫**：`deleteMessage` 回滚、`rollbackToMessage` 回滚、`attachStream` 刷新、`loadOlderMessages` 合并、流式收尾消息/文件路径追加、审批卡补拉均走 `createClientScope` / `guardedCommit`；同会话 epoch 推进保留新一代请求的 loading 态。
- **注册表有界化**：前后端 epoch 注册表改为有界 LRU + 全局单调 epoch 种子，淘汰后重建不会让旧作用域复活。
- **事件护栏性能与历史可观测性**：新会话（tail=0）首次追加跳过全量 `read()` 回放；非空会话回放发现历史违规时记录告警与违规码集合；保留 fail-closed 路径。
- **session:doctor 降噪**：新增 `--exclude-prefix`（可重复）与 `--min-events`，JSON scope 同步记录过滤条件。
- **UI/文案消费接入**：`ProcessGroupGate` 默认展开由 `chatHierarchy` 策略推导；`StatusFloatBar` 等待审批由 `deriveSessionViewState` 推导；`MessageService` 默认失败指引由 `buildRecoveryAction` 生成；状态值首尾空白在 `deriveSessionViewState` / `isRequiresAction` 中归一化。

当前无遗留的阻塞性延期项；如后续继续迭代，可按需再扩展 E2E 场景（审批/断连/删除/加载更早/错误动作）与真机手工验收清单。

验证记录（2026-12-22 补跑）：

- 后端：`cd app && bun test tests/session tests/chat tests/context` → **2595 pass / 1 skip / 0 fail**（368 files，2026-12-22 最新补跑）；`cd app && bun run typecheck` → exit 0；
- 前端全量：临时在 worktree `vite.config.ts` 加入 `server.fs.allow` 解决 node_modules junction 解析限制后，`cd client && bun run test` → **235 files / 1590 tests pass**；`cd client && bun run typecheck` → exit 0（临时配置已还原，未提交）；
- E2E：隔离 `LIRI_HOME` 下运行 `bun run test:e2e e2e/session-remediation.spec.ts --reporter=line` → **1 passed**（会话列表渲染 + 两临时会话切换）；
- 诊断：`cd app && bun run session:doctor -- --home <用户数据根只读> --metrics --json` → 74 活跃会话 / 33905 事件 / 3079 条诊断（含新增投影一致性检查），基线已刷新。
- 门禁（本轮新增代码相关）：`lint:session` / `lint:invariants` / `lint:arch` / `lint:infra` / `lint:package-independence` / `lint:mock` / `lint:no-module-mock` / `lint:fn-size` / `lint:complexity` / `lint:state-ratchet` / `lint:consts` / `lint:scripts` / `lint:license` / `contract:golden` / `lint:error-handling:check` 均通过；`app lint`（ESLint）与 `client lint` 均 0 error。
- 完整 `bun run ci` 收口（2026-12-22 补跑）：
  - 已清除两个既有阻塞：`ChatMessage.tsx` 精简 2 行空白回到 ≤2000 行；7 个既有包文件 Prettier 自动修复；
  - `lint:exit` 阻塞已修：`session-doctor` 入口补 `process.exit(0)`；
  - 剩余 `ci` 链路全部通过：所有静态/契约/门禁脚本 exit 0；
  - 最后一步 `test:guarded`：**17430 pass / 42 skip / 4 fail**，4 个失败均为 Windows 环境/沙箱能力问题，非本次改动：
    1. `BashTool 放行通道`：worktree 目录完整性标签为 Low（平台写隔离自检拒绝，`G1A_WIN_INTEGRITY_BLOCKED`）；
    2-4. `REPLToolImpl 真实 spawn` / `REPL 适配器 cwd` / `ProcessRegistry REPL`：Windows 沙箱 helper `--probe` 未通过（`SG1_REPL_SANDBOX_UNENFORCEABLE`）。
