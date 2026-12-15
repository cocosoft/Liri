# 方案：`session_mxof4d8dda8faa1a8f` 第四轮复核与下一批修复方案（B17/B18）

> 日期：2026-12-15 20:02
> 对象：最近活跃真实会话 `session_mxof4d8dda8faa1a8f`（全库最近修改仍为该会话 18:44:19，之后无新事件）。
> 代码基线：`f78083cff`（P0-4/B16 审批绑定）+ `08fc5dc58`（P0-1/B15 回合所有权）+
> `69ab6918f`（P0-4/B14 历史孤儿收割）+ `e46bfd3a4`（P0-6 过期收口）。
> 前置方案：
> - 第一轮：`.trae/specs/session-mxof4d8dda8faa1a8f-root-cause-plan.md`
> - 第二轮：`.trae/specs/session-mxof4d8dda8faa1a8f-remaining-plan-20261215.md`
> - 第三轮：`.trae/specs/session-mxof4d8dda8faa1a8f-round3-plan-20261215.md`
> 本轮仅只读复核，未改动会话数据。

---

## 0. 复核结论

1. **会话事件仍停在 seq 4337（18:44:19）**，没有新增事件/新会话；所有问题仍是存量未修项。
2. **B14 / B15 / B16 均已提交但尚未在真实会话上运行**：
   - B14（历史孤儿收割）+ B15（回合所有权守卫）+ B16（审批绑定）需重启应用加载新代码后，
     首次会话加载/启动对账才会写收口事件并生效；
   - 当前事件日志仍显示：`turn/start` 16 / `turn/end` 14（未闭合 `{4,16}`）、
     4 条 `awaiting_approval` 占位（491/1386/3452/4326）、
     `session/suspension` suspended 19 / resumed 17。
3. **下一个必须修的 P0 是 B17（P0-2 compaction 请求边界）**，其次 B18（P0-3 提问超时后仍执行）。
   两者都是事件契约/可观测性缺口，不依赖真实会话重启即可用单测/回放验证。
4. 当前会话可直接复核的剩余证据：
   - `request/start` 507 条（chat 400 / **compaction 107**）vs `request/end` 400 条 ⇒ 107 条 compaction 无配对结束；
   - `assistant/question` 0 条；`assistant/status` 236 条且 `statusType` 全为 `None`（提问/结算落盘缺口）；
   - `messages.jsonl` 末条仍为 `finishReason=awaiting_approval` 的占位提示；
   - 失败归因：`tool_error 31 / safety_blocked 29 / env_unavailable 17 / not_found 15 /
     sandbox_write_denied 12 / 未分类 3`；重复 `tool/result` 组 15 组（每组最多 2 条）；
   - `memory.md` `<system-info>` 模板污染与 `processedTokens: 0`（P1-2 / P2-6）。

---

## 1. 下一批 P0：P0-2 / B17 compaction 请求边界闭合（**已实施 2026-12-15**）

**实施记录（2026-12-15，P0-2 / B17）**

- `CompactionOrchestrator`：新增 `COMPACTION_REQUEST_OUTCOME`（success/error/aborted）与
  `CompactionRequestOutcome`；`CompactionRequestReporter.finish` 增加 `outcome`；
  `_foldBatchSummary` 的 `closeRequest` 在成功分支传 `success`、catch 分支按
  `signal?.aborted` 区分 `aborted` / `error`（closing 恰好一次）。
- `hostWiring.ts`：抽出 `createCompactionRequestReporter(appender)`，`finish` 双写
  `finishRequest`（`metric/timing`，用量/延迟能拿才写）+ `endRequest`（`request/end{outcome, requestId, durationMs}`，
  `requestId` 缺失不硬凑）；`app/src/context/index.ts` 导出 outcome 常量与 reporter 类型。
- 验证：`app/tests/chat/requestBoundary.test.ts` 新增成功/失败/中止 outcome 断言与
  `createCompactionRequestReporter` 双写 2 例；`requestBoundary` + `attemptSettlement` 共 34 例通过；
  app typecheck、ESLint、size/arch/state-ratchet/complexity/fn-size/error-handling/session 门禁通过
  （state-literal 基线按理由收编 CompactionOrchestrator 的 2 处 outcome 常量）。

### 1.1 证据与根因（源码仍成立）

- 事件证据：compaction `request/start` 107 条，对应 `request/end` **0 条**；同期 `metric/timing` 存在。
- `app/src/chat/manager/hostWiring.ts:78-83`：注入的 `requestReporter.finish` 只调用
  `finishRequest`（写 `metric/timing`），**没有调用 `endRequest`**（写 `request/end{outcome}`）。
- `CompactionRequestReporter` 契约（`packages/context-engine/src/context-engine/compaction/CompactionOrchestrator.ts`
  的 `start/finish`）没有结构化 `outcome`，`closeRequest` 只回调用量/耗时。
- `app/src/chat/services/requestBoundary.ts` 已具备 `endRequest` 与 `REQUEST_END_OUTCOMES`，
  但 `finishRequest` 与 `endRequest` 是两条未合并的写入路径。

### 1.2 实施步骤（B17）

1. **扩展 reporter 契约**：`CompactionRequestReporter.finish(sessionId, requestId, info)`
   增 `outcome`（复用 `REQUEST_END_OUTCOMES`：success / error / timeout / aborted）。
2. **hostWiring 双写**：`finish` 在 `requestId !== undefined` 时：
   - `finishRequest(...)` 写用量/延迟（现有单次守卫保留）；
   - `endRequest(...)` 写 `request/end{outcome, requestId, turn?, durationMs}`；
   - 两者同源 `requestId`，重复调用由既有单次守卫去重。
3. **归因分支同源**：`CompactionOrchestrator.closeRequest(usage, outcome)` 按实际分支传 outcome：
   拿到响应 ⇒ success；超时/取消 ⇒ timeout/aborted；异常 catch ⇒ error（保留 failureMessage）。
   失败路径的 `catch` 也必须 `closeRequest`。
4. **测试/验收**：
   - 单测：成功/超时/取消/异常四分支各产生恰 1 条 `request/end`；
   - 回放/统计断言：按 `reason` 统计 `request/start` 与 `request/end` 1:1（chat + compaction 0 缺口）；
   - 既有 `metric/timing` 用量字段不丢失。

---

## 2. 紧随其后的 P0：P0-3 / B18 提问超时后仍执行工具 + 提问事件缺失

### 2.1 证据与根因（源码仍成立）

- 事件：seq 3251 `assistant/tool_call{name:'ask_user_question'}`，约 600s 超时后 seq 3252
  `tool/result` 仍执行并返回 `[FAILED:tool_error] … 交互提问未完成：当前执行路径不支持等待用户回答
  （_userAnswers 缺失）`，触发 `all-tools-failed`。
- 事件计数：`assistant/question` 0 条；`assistant/status` 236 条 `statusType` 全为 `None`
  （`suspension_settled` 未见落盘）。
- `app/src/chat/agentInteraction.ts:183-197`：超时/中止分支只落状态并 `return undefined`。
- `app/src/chat/toolActRound.ts:339-345`：`answers` 为 `undefined` 时跳过 `injectUserAnswers`，
  但后续仍进入 `executeTool`（`:387`）执行该工具。
- 提问/结算落盘依赖 `persistQuestion` / `emitSuspensionSettled` 注入端口；需确认端口是否缺失或写入被拒。

### 2.2 实施步骤（B18）

1. **结构化等待结果**：`awaitAnswersWithHeartbeat` / `suspendForQuestion` 返回
   `{ status: 'answered' | 'expired' | 'aborted'; answers?: string[] }`；
   `answered` 才注入 `_userAnswers` 并执行工具；`expired/aborted` 跳过 `executeTool`。
2. **未执行终态**：为超时/中止的 `ask_user_question` 直接构造最终 `tool/result`
   （`isError:true`、`failureKind` 取 `TOOL_FAILURE_KINDS` 合法枚举，文案明确「提问超时/中止，未执行」），
   不触发 `all-tools-failed` 熔断。
3. **事件必落盘**：`assistant/question`（含 questionId/toolCallId）与
   `assistant/status{statusType:'suspension_settled', questionId}` 在提问/超时/中止路径各恰 1 条；
   端口缺失时显式告警（不静默）；补最小单测验证写入路径与 schema。
4. **测试/验收**：
   - 超时用例不再调用 `executeTool`、不产生 `_userAnswers 缺失` 的 `tool_error`；
   - 提问/结算事件回放可重建；`pendingSuspensions` 投影超时后自动收敛；
   - 正常回答路径保持原行为（注入答案并执行）。

---

## 3. P1 / P2 未修项清单（B19 / B20）

- **P1-1 压缩抖动**：164 次 applied / 97 次 <5% / Tier3 累计 793s / `before<after` 仍 applied；
  按第二轮方案收敛阈值、同口径 `after<before` 校验、后台锁不阻断主请求。
- **P1-2 + P2-6 摘要污染/计数**：`SessionMemoryManager.rollupSummary:214-233` 未清洗 `<system-info>`；
  新增 `cleanSummaryForMemory`（剥离模板/重复摘要）后写入 `memory.md`；核对并修复
  `saveProgress`/`appendToMemory` 保持 `processedTokens/processedToolCalls` 单调不减。
- **P1-3 空 assistant 清洗**：落盘谓词前移到消息构造点；仍丢弃必须落事件（EC-B3）。
- **P1-8 `media_delete`**：审批 roots hint 按工具路径域生成（不拼会话工作区根）、发卡前预检、
  修正 `tool_search` 别名/描述或补一等工作区删除工具。
- **P2-4 拦截提示相关性**、**P2-5 脚本级部分失败仍 `[OK]`**、**P2-1/2/3** 重复调用/口径/计划状态一致性。

---

## 4. 建议执行顺序与复核动作

1. **真机复核 B14/B15/B16**：重启应用加载 `session_mxof4d8dda8faa1a8f`：
   - B14：确认事件日志追加 8 条收口事件（4 条最终 `tool/result` + 2 suspension + 2 `turn/end`），
     turn 4/16 闭合、`classifyTurnTail(events).open === false`；
   - B15：发一条普通消息确认旧轮不叠开、无重叠 `turn/start`；
   - B16：新审批卡应带 `metadata.turn`，新 `session/suspension{suspended}` 应带 `toolCallId/inboxId`，
     批准后 `resumed` 事件带同绑定且只接管对应 turn。
2. **实施 B17（P0-2）** → **B18（P0-3）** → **B19（P1）** → **B20（P2）**；每批按统一门槛：
   定向单测/回放、app/client typecheck、ESLint、size/arch/state-ratchet/complexity/fn-size/
   error-handling/session 门禁、独立提交。
