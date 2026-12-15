# 方案：`session_mxof4d8dda8faa1a8f` 第三轮复核与下一批修复方案

> 日期：2026-12-15 19:33
> 对象：最近活跃真实会话 `session_mxof4d8dda8faa1a8f`（全库最近修改仍为该会话 18:44:19，之后无新事件）。
> 前置：
> - 第一轮根因方案：`.trae/specs/session-mxof4d8dda8faa1a8f-root-cause-plan.md`
> - 第二轮剩余方案：`.trae/specs/session-mxof4d8dda8faa1a8f-remaining-plan-20261215.md`
> 最新代码基线：`08fc5dc58`（P0-1/B15 回合所有权）+ `69ab6918f`（P0-4/B14 历史孤儿收割）+
> `e46bfd3a4`（P0-6 审批过期收口）+ `19275bc87` / `442f58796`。
> 本轮仅只读复核；未改动会话数据。

---

## 0. 第三轮结论

1. **会话事件仍止于 seq 4337（18:44:19）**，没有新事件、没有新会话；以下问题都是既有事件的**存量未修项**。
2. **B14（历史孤儿收割）与 B15（回合所有权守卫）都只在单测 fixture 验证过，尚未在真实会话上运行**
   （需重启/加载新代码后的首次读取或下一次用户输入才会落事件）。
3. 第二轮列出的 P0 中，**B16（P0-4 审批—回合—调用绑定根因）仍是下一个必须修的 P0**：
   B14 只回收历史 4 条孤儿，B15 只阻止新轮叠在旧轮上，两者都没有修正
   「审批卡 ↔ 挂起轮 ↔ 被拦调用」的绑定关系 —— 再次发生审批交错时仍会错配/丢结果。
4. 当前会话**直接可复核的未决问题**（未因 B14/B15 自动消失）：
   - `turn/start` 16 / `turn/end` 14，未闭合 `{4,16}`（B14 收割器待运行）；
   - 4 条仅有 `awaiting_approval` 占位的调用（callSeq 491/1386/3452/4326；3 replied + 1 expired）；
   - `request/start` 507（chat 400 / compaction 107）vs `request/end` 400；
   - `assistant/question` 0 条、`assistant/status.statusType` 236 条全部为 `None`（提问/结算事件缺口）；
   - `messages.jsonl` 末条仍是 `finishReason=awaiting_approval` 的占位提示（394 条时，投影尾巴未收口）；
   - `memory.md` 模板污染与 `processedTokens: 0`（P1-2 / P2-6）；
   - 失败归因当前计数：`tool_error 31 / safety_blocked 29 / env_unavailable 17 / not_found 15 /
     sandbox_write_denied 12 / 未分类 3`；重复 `tool/result` 组 15 组（最多同组 2 条）。

---

## 1. 紧接下一步：P0-4 根因绑定（B16）实施蓝图（**已实施 2026-12-15**）

**实施记录（2026-12-15，P0-4 / B16）**

- 审批卡归属回合：`ToolApprovalCardInput` / `buildToolApprovalCard` 新增 `turn` 并写 `metadata.turn`；
  `toolApproval.submitToolApproval` 经 `resolveCurrentTurn`、`PermissionContext.turn` + `permissionGate.getCurrentTurn`
  从事件日志权威最大 turn 取值（`facadeWiring` 接线，两处建卡入口同源）。
- 挂起绑定事件：`session/suspension` 的 `suspended` 增可选 `toolCallId/inboxId`（`eventPayloads` + client 镜像）；
  `SessionSuspensionRegistry` 新增挂起绑定旁路（开关关闭也记录），`approvalSuspension` 从占位载荷提取 inboxId，
  `streamFinalize` / `streamResume` 再次挂起事件写出绑定。
- 按绑定恢复：新增 `app/src/chat/manager/approvalBinding.ts`（`resolveSuspendedTurnForApproval` / `resolveToolCallTurn` /
  `readApprovalResumeEvents`）；`inboxApproval` 在单条/批量批准/拒绝触发续跑时携带 `{inboxId, toolCallId, turn}`
  （经 `resumeStream` 第三参透传），`streamResume` 按三元组反查唯一未闭合挂起轮；冲突/0 候选 ⇒ 写
  `session/suspension{phase:'miss', reason:'approval_binding_conflict'}` + error chunk 中止续跑（fail-fast）；
  无绑定旧卡继续走 `findSuspendedTurn` 兼容。
- 结果归属校验：重放前用 `resolveToolCallTurns` 校验待重放调用所属 turn 与 `resumeTurnNo` 一致；
  不一致 ⇒ `phase:'miss', reason:'tool_call_turn_mismatch'` + 中止续跑，禁止跨回合写结果。
- 验证：新增 `app/tests/chat/approvalBinding.test.ts` 6 例；定向相关回归 57 + 33 + 13 例通过；
  app/client typecheck、ESLint 0 error、size/arch/state-ratchet/complexity/fn-size/error-handling/session 门禁通过。

### 1.1 问题回顾（证据）

turn 12 挂起（inbox `543244a2`，`suspendedAtCallSeq=3368`）→ turn 13 启动 →
审批 `543244a2` 批准后续跑日志却接管 **turn 13**，callSeq 3368 结果落入 turn 13；
turn 13 的审批 `18b229fa` 批准后又接管 **turn 12**；callSeq 3452 只有占位、无最终结果。
3 条 `replied` 孤儿（491/1386/3452）是该根因在不同轮次反复出现的结果。

### 1.2 当前源码缺口（逐点）

| 缺口 | 位置 | 现状 |
|---|---|---|
| 审批卡无回合归属 | `packages/infra/src/permission/toolApprovalSubmission.ts:161-233` | `metadata` 有 `toolCallId`、`roundId`，**无 `turn`**；`ToolApprovalCardInput` 无 `turn` 入参 |
| 两处建卡入口未传 turn | `app/src/chat/manager/toolApproval.ts:221-233`、`packages/infra/src/permission/PermissionChecker.ts:758-766` | 都只传 `toolCallId`（后者 `context.toolCallId`） |
| 挂起事件无绑定 | `packages/service/src/session/types/eventPayloads.ts:977-1015`、`client/src/types/events.ts:348-364` | `session/suspension` 只有 `turn` + `suspendedAtCallSeq`；`inboxId` 仅用于过期；无 `toolCallId` |
| 续跑只看"最新挂起轮" | `app/src/chat/manager/streamResume.ts:672-707`；`app/src/chat/turnEndRegistry.ts:101-107` | `findSuspendedTurn` 单值取最大 turn；`resumed` 事件不带本次 `inboxId/toolCallId` |
| 续跑入口不带审批身份 | `packages/service/src/runtime/inboxApproval.ts:1532-1556` | `runResumeOnce(sessionId)` 只调 `resumeStream(sessionId, '')`，无 `inboxId/toolCallId/turn` 参数 |
| 结果归属无校验 | `app/src/chat/manager/streamResume.ts` 重放段、`app/src/chat/toolActRound.ts` | 重放工具结果按当前活动消息追写，未校验 `callSeq` 所属 turn 与 `resumeTurnNo` 一致 |

### 1.3 实施步骤

1. **审批卡写入权威 turn**
   - `ToolApprovalCardInput` / `buildToolApprovalCard` 增 `turn?: number`，写入 `metadata.turn`（同 `roundId` 风格，缺失不写）。
   - `submitToolApproval` 的 `ToolApprovalPorts` 增 `resolveCurrentTurn?: (sessionId) => Promise<number | undefined>`
     （实装从事件日志最大 turn 取，不读 `roundCounter` 冒充）；`facadeWiring` 注入 `host._eventLogStore.getStreamMaxTurn`。
   - `PermissionChecker._submitToInbox` 从 `context` 取 `turn`（工具执行上下文由 `ToolExecutionService` 传入当前 turn），
     两处建卡同源。
2. **挂起/续跑事件承载绑定**
   - `session/suspension` 的 `suspended/resumed` 增可选 `inboxId?: string`、`toolCallId?: string`
     （`expired` 复用现有 `inboxId`）；`client/src/types/events.ts` 同批镜像。
   - 挂起写入点（`streamFinalize.ts:643-674`、`turnRuntime.endTurn` 的等待审批分支）从审批提交上下文/挂起快照的
     `pendingCallIds` 取 `toolCallId` 与 `inboxId` 写入；`resumed` 写入点写回本次恢复的 `inboxId/toolCallId`。
3. **按绑定恢复（禁止"取最新挂起轮"）**
   - 新增纯函数 `resolveSuspendedTurnForApproval(events, {inboxId, toolCallId, turn?})`：
     从 `session/suspension`/`assistant/tool_call`/`awaiting_approval` 占位反查唯一 `turn`；
     有 `turn` 则校验仍为未闭合挂起轮；多候选/不一致 ⇒ 返回 `conflict`。
   - `runResumeOnce` 将 `(inboxId, toolCallId, turn)` 透传 `resumeStream`（`RuntimeChatManagerPort.resumeStream`
     增加可选第三参）；`streamResume` 用上述解析器替代 `deps.findSuspendedTurn(sessionId)`；
     解析冲突 ⇒ **fail-fast** 写结构化事件并中止本次续跑，不得接管别的回合。
   - 无绑定旧卡/历史会话继续走 `findSuspendedTurn` 兼容分支（记录降级日志）。
4. **结果归属校验**
   - 重放 `awaiting_approval` 调用前，从事件日志确认该 `toolCallId` 的 `assistant/tool_call` 所属 turn 等于 `resumeTurnNo`；
     不一致 ⇒ 不写当前回合上下文，按 P0-4 失败归因（`permission_denied` / 未执行）收口，避免再产生跨轮结果。
5. **单挂起约束**
   - 挂起写入前调用 B15 的 `findOpenTurns`：同会话已有其它未闭合挂起轮且无有效绑定 ⇒ 拒绝新挂起或按 turn 升序先收口旧轮；
   - 复用 `closeSupersededTurnsBeforeNewTurn` 的收口原语，不另写一套。
6. **测试与验收**
   - 夹具：turn A 挂起 + 用户新回合 B 启动 + A 审批批准 ⇒ 只恢复 A 的对应 call，B 不受影响；
   - 两审批交错（turn 12/13 场景） ⇒ 不存在「恢复 turn 与审批所属 turn 不同」的事件序列；
   - 任一审批项批准后，其对应 call 恰有 1 条最终 `tool/result`；冲突时 fail-fast 可回放；
   - 回放本会话历史 4 条孤儿仍由 B14 收口（B16 不改变历史归因）。

---

## 2. 其余仍未修项（承接第二轮方案）

### P0-2 / B17：compaction 请求边界不闭合
- 证据：`request/start` 507（compaction 107）vs `request/end` 400；`metric/timing` 却存在。
- 根因仍在 `app/src/chat/manager/hostWiring.ts:78-83`：`finish` 只调 `finishRequest`，未调 `endRequest`。
- 方案不变：`CompactionRequestReporter.finish` 增 `outcome` + `hostWiring` 双写 + `CompactionOrchestrator`
  各分支（成功/超时/取消/异常）同源归因；验收按 `reason` 1:1 配对。

### P0-3 / B18：`ask_user_question` 超时后仍执行工具 + 事件缺失
- 证据：seq 3251 提问，600s 后 seq 3252 返回 `tool_error：_userAnswers 缺失` 并触发 all-tools-failed；
  `assistant/question` 0 条、`assistant/status.statusType` 全为 `None`。
- 根因仍在 `app/src/chat/agentInteraction.ts:183-197`（超时返回 `undefined`）
  + `app/src/chat/toolActRound.ts:339-345`（`answers` 为空仍走 `executeTool`）。
- 方案：超时/中止返回结构化结果，调用方跳过执行并写"未执行/超时"最终 `tool/result`；
  提问→落盘→调用 与 `suspension_settled` 落盘链路补注入校验与必落盘测试（`assistant/question` 与
  `statusType=suspension_settled` 各 1 条）；该分支不触发 all-tools-failed。

### P1（B19）
- **P1-1 压缩抖动**：164 次 applied、97 次 <5%、Tier3 累计 793s、`before<after` 仍 applied；按第二轮 P1-1 收敛阈值/同口径校验/后台锁不阻断主请求。
- **P1-2 + P2-6 摘要污染与计数**：`SessionMemoryManager.rollupSummary:214-233` 仍直拼原始 summary；
  新增 `cleanSummaryForMemory`（剥离 `<system-info>`、折叠重复 `[Previous conversation summary]`）并在入库前调用；
  核对 `saveProgress`/`appendToMemory` 写回保持 `processedTokens/processedToolCalls` 单调不减。
- **P1-3 空 assistant 清洗**：落盘谓词前移到消息构造点；仍丢弃须落事件（EC-B3）。
- **P1-8 `media_delete` 路径域**：审批提示与 `MediaPathGuard` 同源、发卡前预检、修正 `tool_search` 别名/描述。

### P2（B20）
- P2-4 拦截提示相关性；P2-5 脚本级失败非 0 退出码可见性；P2-1/2/3 重复调用/统计口径/计划回合一致性。

---

## 3. 建议执行顺序

1. **真机复核 B14 + B15**：重启应用加载 `session_mxof4d8dda8faa1a8f`，确认事件日志出现
   B14 的 8 条收口事件（turn 4/16 闭合、4 条占位获最终结果）；再发一条普通消息确认 B15 不再叠开重叠轮
   （若先发消息未经过启动加载，B15 守卫也会以 `superseded_by_user_input` 收口旧轮）。
2. **实现 B16**（本文件 §1）：审批—回合—调用三方绑定为当前最高优先级根因。
3. 依次 B17（P0-2）→ B18（P0-3）→ B19（P1）→ B20（P2），每批按统一验收门槛
   （定向单测+回放 fixture、app/client typecheck、ESLint、size/arch/state-ratchet/complexity/fn-size/
   error-handling/session 门禁、独立提交）。
