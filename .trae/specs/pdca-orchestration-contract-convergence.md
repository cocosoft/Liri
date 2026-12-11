# PDCA 编排契约收口修复方案（触发幂等 / 回合归属 / 状态可重建）

> 立项依据：2026-12-11 真机会话 `session_mxhtsz9ea02caf5fca`（导出 `chat-export-1796967736262-full.md`）。
> 结论前置：**缺陷早于拆包**（拆包 U-22/S1 为 2026-10-17，三条缺口分别成形于 2026-09-05 / 09-25），
> 拆包只降低了缺陷的可发现性。本方案不重做拆包，只补三条从未被登记的契约。
>
> 状态：**S0 已登记（`389d8f966`）；S1 已实施（统一门）；S3 已实施（终态回执带结构化终态）**；S2 待实施。
> 历史：S1 的请求幂等第一步由 `0cc7f7983` 先行落地，本方案在其上收敛为唯一门。

---

## §0 现场取证（可复查）

| 事实 | 证据位置 |
|---|---|
| 同一提问被自动接管 4 次，同一 `planId` 写入 4 份不同步骤清单（4/5/4/4 项） | `pdca_checkpoints` 于 05:36/05:40/05:42/05:45 四份记录 |
| 接管输出写在回合之外 | 会话 `events.jsonl`：`turn/end`(seq 2076, turn=10) 之后为 `assistant/text`(seq 2079)，其间**无** `turn/start` |
| 运行状态不可重建 | 该会话 `events.jsonl` 中 `pdca:*` 事件数为 **0**；`PdcaLiveEvents.ts` 头注明确「phase/tool 心跳不落盘」 |
| 浮动栏与落盘结论矛盾 | 消息流有「✅ PDCA 执行完成：5/5 步」，浮动栏停在「PDCA 编排进行中 · 进度 1/5」 |
| 每轮均被强制收敛 | 10 条 `turn/end` 全为 `terminationReason=exploration_fatigue`（**本方案不改**，见 §5） |

---

## §1 三条缺口 → 目标不变量（复用既有条目，不新建规则）

| # | 缺口（现状） | 归到哪条既有不变量 | 目标状态（可判定） |
|---|---|---|---|
| G1 | 长任务升级无幂等键：同一请求可被接管 N 次 | `INV-EC-C1`（同一会话同一时刻只有一个活动执行者） | 同一 `(sessionId, 请求 id)` 至多一次**自动**接管；新请求不继承旧幂等状态 |
| G2 | 接管产物无回合归属：`turn/end` 后继续写 `assistant` 消息 | `INV-EC-O1`（模型可见 ⇔ 已落盘，且归属可重建） | 接管的每一条用户可见输出都落在 `turn/start … turn/end` 之内 |
| G3 | 终态只经 SSE，内存丢失即不可重建 | `INV-EC-O4`（用户可见状态与后端同源） | 任一「进行中/已结束」判定都能指向一条**已落盘**证据；不存在仅凭内存事件的终态推断 |

> 不新增 `INV-*` 编号：`execution-contract.md` §4.1 第二条要求「现有规则已覆盖 ⇒ 扩展，不新建」。

---

## §2 分期实施（每期独立提交 + 独立可回滚）

### S0 登记与基线（最小、无行为变更，先做）

**目标**：让 G1/G2/G3 从"没人拥有的缺口"变成"有判据、有测试、有回读数的契约"。

1. `.trae/architecture/invariant-registry.json`
   - `INV-EC-C1`：`sources` 增加 `app/src/chat/manager/pdcaLaunch.ts`、`app/src/chat/longTaskEscalation.ts`；
     `tests` 增加 `app/tests/chat/pdcaLaunchTurnDedupe.test.ts`；`reopenWhen` 补「修改自动接管触发条件/幂等键时」。
   - `INV-EC-O1`：`sources` 增加 `app/src/chat/launchers/PdcaLauncher.ts`；`tests` 增加 S2 的回合归属测试。
   - `INV-EC-O4`：`sources` 增加 `app/src/tasks/PdcaLiveEvents.ts`、`client/src/components/ChatArea/PdcaActivityStrip.tsx`；
     `tests` 增加 `client/src/components/ChatArea/__tests__/pdcaEntry.test.ts`。
   - **只补现有字段**（`sources/tests/reopenWhen/specs`）；字段集合以 `bun run lint:invariants` 的实际校验为准，不臆造 `check`。
2. `.trae/specs/pdca-orchestration-contract-convergence.md`（本文件）登记进 `INV-EC-*` 的 `specs`。

**验收**：`cd app; bun run lint:invariants` + `bun run ci` 全绿；无生产代码改动。

**回滚**：单文件配置回滚，零运行影响。

---

### S1 单一幂等门（G1）

**现状（S1 实施前）**：幂等只做在 `onLongTaskSignal` 一处（`0cc7f7983`），`maybeLaunch` / `resumePlan` 各自一套锁：

| 入口 | 原有锁 | 问题 |
|---|---|---|
| `onLongTaskSignal` → `escalateViaBareSession` → `maybeLaunch` | `_escalatedUserTurns` + `launchingSessions` | 只有自动升级路径有请求幂等 |
| `resumePlan`（系统续跑） | `launchingSessions` | 与自动升级共用会话锁，但请求归属不可见 |
| `commands/builtin/goal/Goal.ts`（`/goal start`） | 命令层自行判定 | 走经典阶段链，不经 `PdcaLauncher`（见下方订正表） |

**目标**：一个 `_acquireLaunch(sessionId, kind, key)` 判定点，`PdcaLauncher` 的三条入口共用。

1. 在 `app/src/chat/manager/pdcaLaunch.ts` 内把幂等键收敛为唯一门（**不新建模块**）：
   ```ts
   export type LaunchRequestKind = 'auto' | 'explicit' | 'resume';
   private _acquireLaunch(sessionId: string, kind: LaunchRequestKind, key?: string): boolean
   private _hasLaunched(sessionId: string, kind: LaunchRequestKind, key?: string): boolean // 只读早退
   private _releaseLaunch(sessionId: string): void
   ```
   - 内部同时承担：`launchingSessions`（并发锁）+ `_launchedRequests`（请求幂等，键 `<sessionId>|<kind>|<key>`）；
   - 语义分流：`auto`（一次） / `explicit`（同一指令消息一次，新消息可再来） / `resume`（**不记账**）。
2. `escalateViaBareSession` / `maybeLaunch` / `resumePlan` 统一经该门；删除 `onLongTaskSignal` 里的散装 `_escalatedUserTurns` 判定（改为只读早退）。
3. `lastUserMessageId` 是 `auto` 请求键的唯一来源（缺 id ⇒ 只受并发锁约束）。

**已实施的两处口径订正（相对本方案初稿）**：

| 初稿 | 实际 | 原因 |
|---|---|---|
| `/goal start` 也改调该门 | **不纳入** | `/goal` 走经典阶段链（`commands/builtin/goal/Goal.ts` → `getOrCreateOrchestrator`），不经 `PdcaLauncher`；纳入需先做跨引擎统一，属独立议题 |
| `resume` 按 `planId` 去重 | **不记账，只受并发锁** | 审批后 / 崩溃恢复本来就会对同一计划多次续跑；按 planId 记账会把第二次续跑拦死（真机审批续跑依赖此路径） |

**判据（测试，均已落地）**：
- `app/tests/chat/pdcaLaunchTurnDedupe.test.ts`：同一用户消息重复信号只接管一次；新消息可再接管。
- `app/tests/chat/pdcaLaunchIdempotentGate.test.ts`：`maybeLaunch` 同请求第二次被拦；新消息放行；在途时并发锁生效；`resumePlan` 同 planId 连续两次都放行。

**验收**：`app/tests/chat/*pdca*` 定向 + `bun run ci`。

**回滚**：`revert` 单个提交；幂等门内部保留 `launchingSessions` 旧语义，回滚即回到现状。

---

### S3 状态可重建（G3）——先于 S2，风险更低

**现状**：终态判定依赖内存事件；`0cc7f7983` 之后的 `955f37fd8` 已让「`pdca-final` 回执」参与收口。
**剩余问题**：① 回执是**聊天消息**，若前端未加载到该消息（分页/旧会话被裁剪）仍不可判定；② `pdca_workflow` 快照只写 `status: 'started'`，从不写终态。

**目标**：终态证据 = **已落盘的结构化终态**（不是只活在内存事件里）。

1. **实施口径订正（相对初稿）**：不再额外写一条 `assistant/pdca_workflow` 终态快照。
   原因：该事件会被 `deriveConversationBlocks` 回放成**一张可见卡片** ⇒ 同一会合出现
   "第二张任务卡"，正是本次要消除的现象。改为把结构化终态写在**已存在的终态回执消息**上：
   - `PdcaLauncher._persistTerminalNotice(..., terminal?: PdcaTerminalSnapshot)`；
   - 落盘字段：`metadata.pdcaTerminal = { status, stepCount?, completedSteps?, failedSteps? }`；
   - 状态映射唯一入口 `buildPdcaTerminalSnapshot()`（用户中止 ⇒ `cancelled`；预算耗尽 /
     有未达成或阻断步骤 ⇒ `failed`；等审批 ⇒ `paused`**非终态**；其余 ⇒ `completed`）。
2. 前端把「终态证据」收敛为一个来源函数（CS01）：
   ```ts
   /** client/src/components/ChatArea/PdcaActivityStrip.tsx */
   export function latestPdcaTerminalAt(messages): number | undefined
   // 认 metadata.taskType === 'pdca-final'；
   // 有 metadata.pdcaTerminal 时以 status ∈ {completed, failed, cancelled} 为准（paused 不算）；
   // 存量回执无 pdcaTerminal ⇒ 按终态处理（向后兼容）
   ```
3. `resolvePdcaEntry` 继续用「较晚者胜」比较实时事件时间与终态证据时间（无需改判定逻辑）。

**判据（测试，已落地）**：
- `app/tests/chat/pdcaTerminalSnapshot.test.ts`：paused / cancelled / failed / completed 四档映射。
- `client/.../__tests__/pdcaEntry.test.ts`：`paused` 回执不算终态、`completed` 算；终态晚于心跳收口。
- 既有：终态回执早于新事件时不压掉新一轮。

**验收**：`client` 定向 vitest + `bun run ci` + `bun run contract:golden`（读数只许不变差）。

**回滚**：后端删除终态快照写入即回到「只有回执」；前端 `latestPdcaTerminalAt` 保留 `pdca-final` 分支即可。

---

### S2 回合归属（G2）——改动最大，放最后

**现状**：`PdcaLauncher.launch()` 由 `maybeLaunch` fire-and-forget 调起，用户可见消息（模式提示 / 进度 / 终态回执）在注册回合 `turn/end` 之后写入，事件日志里没有 `turn/start` 承接。
**复用点（CS01）**：`app/src/chat/services/turnRuntime.ts` 的 `beginTurn` / `endTurn` 已是四条执行路径共用的回合边界实现（2026-12-06 P1），**不再手写 turn 事件**。

**目标**：接管的每条用户可见输出都归属自己的 turn。

1. `PdcaLauncherDeps` 新增两个端口（由装配层用 `TurnRuntime` 实现，不把 ChatManager 搬进 launcher）：
   ```ts
   beginTurn?: (sessionId: string) => Promise<{ turn: number; started: boolean }>;
   endTurn?: (
     sessionId: string,
     handle: { turn: number; started: boolean },
     info: { finishReason: 'stop' | 'tool_use' | 'error'; terminationReason?: string }
   ) => Promise<void>;
   ```
2. `launch()` 内：
   - 进入即 `beginTurn`（编号 = 事件日志最大 turn + 1，天然晚于注册回合）；
   - 退出（含 `catch` / 暂停等审批 / 中止 / 预算耗尽）一律 `endTurn`：
     - 暂停等审批 ⇒ `finishReason='tool_use'` + `terminationReason='awaiting_approval'`；
     - 失败 ⇒ `'error'` + 原因码；其余 ⇒ `'stop'`；
     - 复用 `resolveTurnFinishReason` 收敛口径（禁止在本处新写映射）。
3. 未注入端口（测试替身 / 无 UI 场景）⇒ 不写 turn，行为与现在一致（fail-open，避免把纯单测拖进事件日志）。

**判据（测试）**：
- `launch()` 正常完成 ⇒ 事件序列含成对 `turn/start … turn/end`，且 `turn` 大于注册回合；
- 模式提示 / 进度 / 终态回执三类消息的 `assistant/text` 事件均落在该 turn 区间内；
- 暂停等审批 ⇒ `finishReason='tool_use'`；中止 ⇒ `'stop'`（收敛）或 `'error'`（失败），与 `loopFacets` 同源；
- 未注入端口 ⇒ 无 turn 事件（旧行为）。

**风险与缓解**：
- 并发写入 turn 编号可能撞号 ⇒ 与 `streamResume` 同法（取最大 + 1，`EventLog.append` 原子分配 seq）；新增用例覆盖"注册回合刚结束即启动接管"的时序。
- 长任务跨小时运行 ⇒ 期间该会话新增的 `turn` 编号会被接管轮占用，前端轮次导航需按 `turn` 排序而非连续编号（在 S2 中一并核对 `RoundNavigator`，只读核对、不改逻辑）。

**回滚**：`revert` 单个提交；端口为可选，回滚后 launcher 立即回到"无 turn"旧行为。

---

## §3 实施顺序与提交切分

```
S0 登记（配置 + 本文件）            → chore(invariants): …
S1 幂等门（pdcaLaunch + 测试）      → fix(pdca): …（0cc7f7983 为其第 1 步）
S3 状态可重建（快照终态 + 前端来源） → fix(pdca): …
S2 回合归属（launcher + 端口 + 测试）→ fix(pdca): …
```

先低风险后高风险：S0 零行为变更、S3 只增不改判定、S2 才触碰执行时序。

---

## §4 验收口径（每期都必须跑）

```bash
cd app && bun run ci          # typecheck + 全部 lint 棘轮 + 全量测试
bun run contract:golden       # 四标本六读数，只许不变差
cd client && bunx vitest run  # 前端全量
```

定向：

```bash
cd app && bun test tests/chat/pdcaLaunchTurnDedupe.test.ts tests/chat/longTaskRoutingHint.test.ts
cd client && bunx vitest run src/components/ChatArea/__tests__/pdcaEntry.test.ts
```

---

## §5 明确**不做**的事（边界）

1. **不改探索疲劳阈值**（`explorationGuard`）：10 轮全 `exploration_fatigue` 是独立议题，属产品口径，不混进本方案。
2. **不把产物缺失判成完成**：`unverified` / `blocked` 的如实呈现是本仓既有正确行为（`formatPdcaTerminalNotice`）。
3. **不新增会话事件类型**：终态快照复用 `assistant/pdca_workflow`，避免 `knownEventTypes` / `eventPayloads` / 前端 `events.ts` 三处契约扩散。
4. **不重做拆包**：不做"把编排再合回一个大文件"之类的反向重构。
5. **不改 `/goal start` 的用户显式语义**：显式请求允许重复启动，只禁止同一消息 id 重复放行。

---

## §6 未决问题（实施前需裁定）

| # | 问题 | 选项 |
|---|---|---|
| Q1 | 自动接管的幂等键生命周期：跨重启是否继续生效？ | A. 仅内存（现状） B. 落 `session.metadata`（跨重启仍幂等，需登记 metadata 字段） |
| Q2 | S2 中"接管 turn"是否占用会话的轮次编号（影响轮次导航显示）？ | A. 占用（现状实现方式，编号连续） B. 使用独立命名空间（改 `turn` 语义，代价大） |
| Q3 | 终态快照是否需要包含步骤明细（供抽屉离线读取）？ | A. 只写计数（现状字段） B. 扩展载荷（需同步前端 `events.ts`） |
