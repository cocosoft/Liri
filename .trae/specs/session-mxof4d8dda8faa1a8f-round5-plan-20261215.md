# 方案：`session_mxof4d8dda8faa1a8f` 第五轮复核与下一批修复方案（B18）

> 日期：2026-12-15 20:23
> 对象：最近活跃真实会话 `session_mxof4d8dda8faa1a8f`（全库最近修改仍为该会话 18:44:19，之后无新事件）。
> 代码基线：`be55db309`（B17 compaction 请求边界）+ `f78083cff`（B16 审批绑定）+
> `08fc5dc58`（B15 回合所有权）+ `69ab6918f`（B14 历史孤儿收割）+ `e46bfd3a4`（P0-6）。
> 前置方案：
> - 第一轮：`.trae/specs/session-mxof4d8dda8faa1a8f-root-cause-plan.md`
> - 第二轮：`.trae/specs/session-mxof4d8dda8faa1a8f-remaining-plan-20261215.md`
> - 第三轮：`.trae/specs/session-mxof4d8dda8faa1a8f-round3-plan-20261215.md`
> - 第四轮：`.trae/specs/session-mxof4d8dda8faa1a8f-round4-plan-20261215.md`
> 本轮仅只读复核，未改动会话数据。

---

## 0. 复核结论与当前状态

1. **会话事件仍止于 seq 4337（18:44:19）**，没有新增事件/新会话；以下均为存量未修项。
2. 已提交、但**尚未在真实会话上运行**的修复：#P0-6、B14、B15、B16、B17。
   重启后需验证：
   - B14：追加 8 条收口事件、闭合 turn 4/16；
   - B15：普通输入不再在旧挂起轮上叠开新轮；
   - B16：新审批卡带 `metadata.turn`、挂起/续跑事件带 `toolCallId/inboxId`、绑定冲突 fail-fast；
   - B17：新 compaction 请求 `request/start` 与 `request/end` 1:1。
3. **下一个 P0 是 B18（原 P0-3：`ask_user_question` 超时后仍执行工具 + 提问/结算事件缺失）**。
4. 当前会话存量证据（未因代码修复自动变化）：
   - seq 3251 `ask_user_question` 等待 600s 超时后，seq 3252 仍以
     `[FAILED:tool_error] … _userAnswers 缺失` 执行并触发 `all-tools-failed`；
   - `assistant/question` 0 条；`assistant/status` 236 条且 `statusType` 全为 `None`；
   - turn `start` 16 / `end` 14（未闭合 `{4,16}`）；4 条孤儿占位（491/1386/3452/4326）；
   - `request/start` 507 vs `request/end` 400（B17 修复前运行实例）；
   - `messages.jsonl` 尾仍为 `awaiting_approval` 占位；
   - `memory.md` `<system-info>` 模板污染与 `processedTokens: 0`；
   - 失败归因 `tool_error 31 / safety_blocked 29 / env_unavailable 17 / not_found 15 /
     sandbox_write_denied 12 / 未分类 3`，重复 `tool/result` 15 组。

---

## 1. 下一批 P0：P0-3 / B18 提问超时收口与事件落盘（**已实施 2026-12-15**）

**实施记录（2026-12-15，P0-3 / B18）**

- `agentInteraction.ts`：新增闭集 `AgentWaitResult`（answered / expired / aborted）；
  `awaitAnswersWithHeartbeat` 与 `suspendForQuestion` 返回结构化结果（不再用 `string[] | undefined` 表达三态）；
  `emitSuspensionSettled` 缺 `appendStreamEvent` 时显式 warn（不静默）。
- `toolActRound.ts`：交互提问 `expired/aborted` 时跳过 `executeTool`，以
  `recordSkippedToolCall(..., TOOL_FAILURE_KIND_ABORTED, {reason:'ask_user_timeout'|'ask_user_aborted'})`
  回填未执行终态（`failureKind='aborted'` 在 `classifyTurn` 属中性，不计 invalid/all-tools-failed）；
  决策门控适配结构化返回（仅 answered 注入/记录答案）。
- `toolResultPostProcess.ts`：`recordSkippedToolCall` 将 `failureKind` 同步写入 processedResults.result
  （事件/模型结果归因不漏）。
- 验证：`ReActToolLoop.test.ts` 新增超时用例（跳过 executeTool、落 `assistant/question` +
  `assistant/status{suspension_settled}`、回填 error/aborted 终态）；ReActToolLoop 30 例通过；
  app typecheck、ESLint、size/arch/state-ratchet（按理由收编 3 处合法状态字面量）/error-handling 门禁通过。

### 1.1 根因（源码逐点，已复核）

| 缺口 | 位置 | 现状 |
|---|---|---|
| 超时/中止仅返回 `undefined` | `app/src/chat/agentInteraction.ts:134-207` | `awaitAnswersWithHeartbeat` 超时/abort 落结算并 `return undefined`（`:197`） |
| 未区分"未回答"与"可执行" | `app/src/chat/toolActRound.ts:339-345`、`:376-405` | `answers` 为空时不注入 `_userAnswers`，但仍照常进入 `executeTool` ⇒ 工具报 `_userAnswers 缺失` |
| 结算事件未落盘 | `app/src/chat/toolLoopHosts.ts:232-242` | `interactionDeps()` **未注入 `appendStreamEvent`**；`emitSuspensionSettled` 在 `agentInteraction.ts:273-274` 见空直接 return（不落、不告警） |
| 提问事件为 0 待确认 | `app/src/chat/toolLoopHosts.ts:240-241` | `persistQuestion` 走 `streamingLlm.appendStreamEvent('assistant/question', …)`；需确认工具轮 `ctx.appendStreamEvent` 是否注入/写入校验是否拒绝 |
| 错误被计入熔断 | `app/src/chat/toolActRound.ts` tool_error 汇总 | 提问超时被当作普通 `tool_error`，计入 `all-tools-failed` |

### 1.2 实施步骤（B18）

1. **结构化等待结果（闭集）**
   - 定义 `AgentWaitResult = { kind:'answered'; answers: string[] } | { kind:'expired' } | { kind:'aborted' }`。
   - `awaitAnswersWithHeartbeat` / `suspendForQuestion` 返回该结构（不再用 `string[] | undefined` 表达三态）。
   - 兼容两个调用点：交互提问（`toolActRound.ts:329-345`）与决策门控（`toolActRound.ts:264/282`）；
     仅 `answered` 调 `injectUserAnswers`。
2. **超时/中止不计入工具执行**
   - 交互工具在 `expired/aborted` 时**跳过 `executeTool`**，直接为该 `toolCallId` 生成终态：
     `isError: true`、`failureKind` 取 `TOOL_FAILURE_KINDS` 合法枚举（优先 `tool_error` / 已有中止类），
     文案明确「提问已超时/被中止（未执行）」；不触发 `all-tools-failed` 熔断。
   - 正常 `answered` 路径逐字保持原行为。
3. **提问/结算事件必落盘**
   - `toolLoopHosts.interactionDeps()` 注入 `appendStreamEvent: (sessionId, event) => ports.ctx.appendStreamEvent(sessionId, event)`
     （或复用 `ports.ctx.appendStreamEvent` 直传），使 `emitSuspensionSettled` 真正写
     `assistant/status{statusType:'suspension_settled', questionId}`。
   - 排查并修复 `assistant/question` 0 条：确认 `streamingLlm.appendStreamEvent` 在工具轮上下文中
     `deps.getCtx().appendStreamEvent` 已注入；若缺失则补注入（fail-closed 显式告警，不静默）。
   - `persistQuestion` 与 `emitSuspensionSettled` 写入失败只经 `handleError` 上报，不阻断主流程（CS03）。
4. **测试/验收**
   - 单测：`suspendForQuestion` 三态返回；超时/abort 不调用 `executeTool`、无 `_userAnswers 缺失` 的 `tool_error`、
     不触发 `all-tools-failed`；
   - 单测：提问路径恰落 1 条 `assistant/question`（带 questionId/toolCallId），超时/中止恰落 1 条
     `assistant/status{statusType:'suspension_settled'}`；
   - 事件回放：`pendingSuspensions` 投影超时后自动收敛；正常回答路径行为不变。
   - 回归：`ask_user_question` 正常回答、决策门控（auto/demand）既有测试保持通过。

---

## 2. 后续待办（B19 / B20，承接第四轮方案）

- **B19（P1）**
  - P1-1 压缩抖动（164 次 applied / 97 次 <5% / Tier3 793s / `before<after` 仍 applied）：
    阈值/冷却收敛、同口径 `after<before` 强校验、后台锁不阻断主请求。
  - P1-2 + P2-6 摘要污染与计数：`SessionMemoryManager.rollupSummary:214-233` 增摘要清洗
    （剥离 `<system-info>`/重复 `[Previous conversation summary]`）后再入 `memory.md`；
    修复 `saveProgress`/`appendToMemory` 计数头单调不减。
  - P1-3 空 assistant：落盘谓词前移至消息构造点；仍丢弃须落事件（EC-B3）。
  - P1-8 `media_delete`：审批 roots hint 按工具路径域生成、发卡前预检、修正 `tool_search` 别名/描述。
- **B20（P2）**
  - P2-4 拦截提示相关性；P2-5 脚本级部分失败仍 `[OK]`；P2-1/2/3 重复调用/口径/计划状态一致性。

---

## 3. 建议执行顺序

1. 重启应用加载 `session_mxof4d8dda8faa1a8f`，复核 **B14 / B15 / B16 / B17** 真机效果
   （收口事件 8 条、无重叠 turn、新审批卡/挂起事件带绑定、新 compaction 请求 start/end 配对）。
2. 实施 **B18（本文件 §1）** 并验证提问超时链路。
3. 继续 **B19（P1）→ B20（P2）**；每批统一门槛：定向单测/回放、app/client typecheck、
   ESLint、size/arch/state-ratchet/complexity/fn-size/error-handling/session 门禁、独立提交。
