# 方案：`session_mxof4d8dda8faa1a8f` 第二轮复核与剩余问题修复方案

> 日期：2026-12-15 19:20（第二轮复核）
> 复核对象：最近活跃真实会话 `session_mxof4d8dda8faa1a8f`
> （数据目录 `C:\Users\csdnc\.pyapp\data\sessions\57971aa3\session_mxof4d8dda8faa1a8f`）。
> 说明：当前没有更新的会话事件文件（全库最近修改仍为该会话 18:44:19），因此"当前会话"按该会话处理。
> 前置方案：`.trae/specs/session-mxof4d8dda8faa1a8f-root-cause-plan.md`（第一轮根因与已实施记录）。
> 本轮只列**第一轮修复后仍存在**的问题与可执行修复方案，避免重复已落地内容。

---

## 0. 结论摘要

1. **事件流无新增**：`events.jsonl` 仍止于 **seq 4337（18:44:19）**，总计 4,337 条。
2. **已落地 5 项修复**（均已提交）：
   - P1-7 bash 引号基命令解析（`19275bc87`）
   - P0-5 + P1-6 PowerShell 安全门与 Windows 写授权（`442f58796`）
   - P0-6 审批卡 TTL 过期收口（`e46bfd3a4`）
   - P0-4 / B14 历史孤儿审批调用收割（`69ab6918f`）
3. **但最近提交的 P0-4 只补了"历史收割"（B14），没有修根因绑定**：
   审批—回合—调用仍无三方绑定、续跑仍取单一 `findSuspendedTurn`、结果归属无校验；
   用户文本在挂起轮未闭合时仍会新开重叠 turn（P0-1），下一次运行仍会再产生同类孤儿/悬空轮。
4. **当前会话仍可直接观测到的未决问题**：
   - 回合未闭合：`turn/start` 16 / `turn/end` 14，未闭合 `{4, 16}`；
   - 4 条历史孤儿占位仍在事件日志中（待新代码启动/加载触发收割，**尚未在真实会话上执行**）；
   - compaction `request/start` 507 条 vs `request/end` 400 条：**107 条 compaction 请求全部缺结束**；
   - `ask_user_question` 超时后仍执行工具并报 `_userAnswers 缺失`（`tool_error` + all-tools-failed 诱因）；
   - `rollupSummary` 仍直接拼接未清洗摘要，`memory.md` 模板污染与计数头问题尚未修复；
   - `media_delete` 路径域/审批提示矛盾（P1-8）未修。
5. **本次修复顺序建议**：B15（P0-1 回合所有权，**已实施 2026-12-15**）→ B16（P0-4 根因绑定）
   → B17（P0-2 请求边界）→ B18（P0-3 提问超时）→ B19（P1-2/P1-8/P1-1/P1-3）→ B20（P2）。

---

## 1. 当前事实快照（2026-12-15 19:20 复核）

| 指标 | 当前值 | 说明 |
|---|---|---|
| 事件总数 | 4,337（止于 seq 4337） | 18:44:19 后无新增；新代码未在该会话上运行过 |
| turn `start` / `end` | 16 / 14，未闭合 `{4, 16}` | 与第一轮一致；说明收割器尚未运行 |
| `session/suspension`（挂起态） | `suspended` 19 / `resumed` 17 | 两条未收口：turn 4（replied 孤儿）与 turn 16（expired） |
| 孤儿占位调用 | 4 条（callSeq 491 / 1386 / 3452 / 4326） | 3 条 inbox `replied`、1 条 `expired`，等待 B14 收割 |
| 请求边界 | start 507（chat 400 / compaction 107）、end 400 | compaction 仍 0 条 `request/end` |
| 工具调用 / 结果 | assistant/tool_call 808 / tool/result 823 | 4 条仅占位；其余含重复结果组 |
| 会话持久化 | `status: active`，`approvalExpiredAt=1797331459467` | `approvalExpiredInboxId=42702cbe…`（turn 16 那张卡） |

> 本轮对真实会话仅做只读核对；未修改该会话的事件日志或会话文件。
> 当应用加载/重启并在新代码（≥ `69ab6918f`）上打开该会话时，B14 收割器预期追加 **8 条事件**
> （4 条最终 `tool/result` + 2 条 `session/suspension` 结案 + 2 条 `turn/end`），将 turn 4/16 闭合；
> 这一路径目前仅由单测 fixture 覆盖，仍需重启后做首次真机复核。

---

## 2. 仍存在的问题与根因（按优先级）

### P0-A（INV-EC-C1 / C3）回合所有权冲突（原 P0-1，未修）

**证据**：本会话 16 次 `turn/start` 对 14 次 `turn/end`，10 次重叠启动，turn 4/16 永久未闭合；
turn 4 在 seq 510 挂起后，用户「继续」在 seq 547 直接开 turn 5。

**当前源码仍成立**：
- `app/src/chat/orchestrator/streamMessageTurnStart.ts:52-56`：`startStreamTurn` 仍只做
  `Math.max(persistedTurn, memTurn) + 1`，既不检查未闭合轮也不要求先收口；
- `app/src/chat/services/pendingSuspensions.ts:67-75`：挂起投影仍只切
  **最后一个 `turn/start`** 的尾部，一旦新回合叠加，旧挂起轮在投影里消失；
- 普通文本入口与审批续跑入口仍是两套语义（`streamResume.ts:672-707` 的接管逻辑只在续跑路径）。

**修复方案（B15）**：
1. 抽一个纯判定 + 执行器（如 `chat/manager/turnOwnership.ts`），两条入口共用：
   读取事件日志中**所有未闭合 turn**（`turn/start` 无同 turn `turn/end`）及其挂起态。
2. 普通用户文本到达且存在挂起轮时，必须显式归类为 `steer` / `queue` / `abort`：
   默认 `abort` 旧挂起轮，先写结构化收口（`session/suspension{phase:'abandoned', reason:'superseded_by_user_input'}`
   或复用现有字段）+ 非合成 `turn/end{terminationReason:'superseded_by_user_input'}`，再分配新 turn。
3. `startStreamTurn` 增加 fail-closed 守卫：存在未闭合轮且未显式收口时**不得**直接分配新编号。
4. `pendingSuspensions` 改为按所有未闭合轮投影（不只看最后 `turn/start` 尾部）。
5. 测试：`startStreamTurn` 守卫用例；挂起轮收到普通文本产生结构化收口 + 新 turn；回放本会话 fixture
   无重叠启动、无未闭合轮（除当前在途轮）。

**实施记录（2026-12-15，P0-1 / B15）**

- 新增 `app/src/chat/services/turnOwnership.ts`：
  - `findOpenTurns(events)` 纯函数提取**所有**未闭合轮（`turn/start` 无同 turn `turn/end`，支持历史重叠），
    记录挂起态 / `suspendedAtCallSeq` / 已有结案 suspension（半收口补偿）；
  - `closeSupersededTurnsBeforeNewTurn(ports)` 按 turn 升序显式收口：挂起轮写
    `session/suspension{phase:'abandoned', reason:'superseded_by_user_input', terminationReason:…, suspendedAtCallSeq?}`，
    其余残留轮补非合成 `turn/end{finishReason:'canceled', terminationReason:'superseded_by_user_input'}`；
    已有结案 suspension 缺 `turn/end` 时只补 `turn/end` 保留原归因；清理进程内挂起登记/挂起快照；
    任一轮收口失败 ⇒ `failedTurns` 返回给调用方 fail-closed。
- 入口接线（共用同一守卫）：
  - `streamMessageTurnStart.startStreamTurn`：分配新编号前先收口旧未闭合/挂起轮；失败则返回
    `{started:false,turnNo:0}` 且不写 `turn/start`；成功时返回可选 `closedTurns`；
  - `turnRuntime.beginTurn`（TAOR/PDCA）与 `streamResume` 无挂起轮分支同样接入（`readSessionEvents` 缺失的
    旧测试替身自动跳过，保持既有行为）；
  - `pendingSuspensions.projectPendingSuspensions` 改为按 turn 分段并取**所有未闭合轮**（不再只看最后
    `turn/start` 尾部）；解析标记按 questionId 全局配对。
- 归因登记：`packages/infra/src/system/loopFacets.ts` 增 `superseded_by_user_input`
  （aborted / 不可续 / loop_aborted）。
- 验证：新增 `app/tests/chat/turnOwnership.test.ts`（5 例）+ `turnStart.test.ts` 3 例守卫回归 +
  `pendingSuspensions.test.ts` 2 例重叠轮；定向 44 例与相关回归 51 例通过；app/client typecheck、
  ESLint（0 error）、`lint:size` / `lint:arch` / `lint:state-ratchet`（按理由收编 1 处 `expired` 相位）/
  `lint:complexity` / `lint:fn-size` / `lint:error-handling:check` / `lint:session` 通过。
- 历史修复边界：`EventLogRepair.interruptedTurnClosers` 已对非挂起孤轮产出合成 closer（挂起轮豁免，
  新 turn 覆盖旧挂起后自动解除豁免）；B14 收割器处理审批孤儿；B15 守卫保证**下一次用户输入**前
  无论旧轮处于何种状态都会被显式收口。

### P0-B（INV-EC-C3 / A2 / O6）审批—回合—调用三方绑定（原 P0-4 根因，未修；B14 只做历史回收）

**证据**：turn 12 审批（inbox `543244a2`）批准后恢复的是 turn 13；turn 13 审批（`18b229fa`）批准后恢复的是
turn 12；callSeq 3452 只有占位、无最终结果。当前会话的 3 条 `replied` 孤儿（491/1386/3452）就是该根因的历史产物。

**当前源码仍成立**：
- `packages/infra/src/permission/toolApprovalSubmission.ts:201-222`：审批卡 `metadata` 有
  `toolCallId` / `roundId`，但**没有所属 `turn`**；
- `packages/service/src/session/types/eventPayloads.ts` 的 `session/suspension`：`suspended/resumed`
  没有可回放的 `inboxId` / `toolCallId` 绑定（`suspendedAtCallSeq` 只有 seq）；
- `app/src/chat/manager/streamResume.ts:672-682`：仍调用 `findSuspendedTurn(sessionId)`
  取"单一/最新挂起轮"，而不是按本次批准的 `(turn, toolCallId)` 反查；
- `app/src/chat/turnEndRegistry.ts:101-107`：多挂起轮取最大 turn，无"单挂起约束"守卫；
- 工具结果落盘/投影仍按"当前活动消息"追写，未校验结果所属 turn 与当前恢复 turn 一致。

**修复方案（B16）**：
1. **数据契约**：`session/suspension` 的 `suspended/resumed` 载荷增加 `inboxId?`、`toolCallId?`（可选，兼容历史）；
   审批卡提交时把当前 turn 写入 `metadata.turn`（`submitToolApproval` 从会话事件/内存取权威 turn，不拿 `roundCounter` 冒充）。
2. **按绑定恢复**：`resumeStream` 接管前按 `(sessionId, inboxId/toolCallId)` 查对应挂起轮；
   `findSuspendedTurn` 只作无绑定的历史兼容兜底；绑定不一致 ⇒ fail-fast 并写结构化事件，禁止"接管别的回合"。
3. **结果归属校验**：重放 `awaiting_approval` 调用时校验该 `toolCallId` 所属 turn 与当前 `resumeTurnNo` 一致；
   跨 turn 结果不得写入当前回合上下文（归属原 turn）。
4. **单挂起约束**：同会话出现多个未结案挂起轮时，按 turn 升序收口旧轮或拒绝新挂起（与 B15 共用收口原语）。
5. 测试：turn A 挂起 + 用户新回合 B + A 批准 ⇒ 只恢复 A 的调用、B 不受影响；
   双审批交错无错配；任一审批项批准后其对应 call 恰有 1 条最终 `tool/result`。

### P0-C（INV-EC-O6）compaction 请求边界不闭合（原 P0-2，未修）

**证据**：`request/start` 507 条（chat 400 / **compaction 107**），`request/end` 400 条 ⇒
107 条 compaction 请求全部缺配对结束事件（本会话日志中 `metric/timing` 反而存在）。

**当前源码仍成立**：
- `app/src/chat/manager/hostWiring.ts:78-83`：注入的 `requestReporter.finish` 只调 `finishRequest`
  （写 `metric/timing`），**没有调 `endRequest`**（写 `request/end{outcome}`）；
- `CompactionRequestReporter` 契约仍只有 `start/finish`，无结构化 outcome。

**修复方案（B17）**：
1. 扩展 `CompactionRequestReporter.finish` 携带 `outcome`（复用 `REQUEST_END_OUTCOMES`）。
2. `hostWiring` 的 `finish` 双写：`finishRequest`（用量/延迟）+ `endRequest`（`request/end{outcome, requestId, durationMs}`），
   均走既有单次守卫。
3. `CompactionOrchestrator.closeRequest` 按实际分支给 outcome（成功/超时/取消/失败），catch 路径同样闭合。
4. 测试：按 `reason` 统计 `request/start` 与 `request/end` 1:1（chat 与 compaction 均 0 缺口）；
   失败/超时分支也有 `request/end`。

### P0-D（INV-EC-O2 / 观测）`ask_user_question` 超时后仍执行工具（原 P0-3，未修）

**证据**：seq 3251 `ask_user_question`，600s 超时后 seq 3252 返回
`[FAILED:tool_error] …当前执行路径不支持等待用户回答（_userAnswers 缺失）`，并诱发 `all-tools-failed`；
同会话 `assistant/question` / `suspension_settled` 事件为 0 条。

**当前源码仍成立**：
- `app/src/chat/agentInteraction.ts:183-197`：超时/中止分支 `return undefined`（只是落结算并返回空答案）；
- `app/src/chat/toolActRound.ts:339-345`：`answers` 为 `undefined` 时不注入 `_userAnswers`，
  随后仍照常走 `executeTool`（`:387`）⇒ 工具被当作普通调用执行并报错；
- 提问/结算事件落盘依赖 `persistQuestion` / `emitSuspensionSettled` 注入，本会话均为 0，
  需确认是注入缺失还是写入被拒（"待复核"项）。

**修复方案（B18）**：
1. 超时/中止返回**结构化结果**（如 `{ status:'settled', answers: null }`），调用方据此**跳过工具执行**，
   直接生成 `tool/result`（`isError:true`、`failureKind:'aborted'` 或专门分类，文案明确"提问超时未获回答，未执行"），
   不得进入 `executeTool`。
2. 提问与结算事件必落盘：`suspendForQuestion` / `emitSuspensionSettled` 的持久化端口缺失时显式告警（不静默），
   并补一条最小单测验证 `assistant/question` + `assistant/status{suspension_settled}` 各恰 1 条。
3. 不因该分支触发 `all-tools-failed` 熔断。
4. 测试：600s 超时不再调用 `executeTool`、不产生 `tool_error`；事件回放可重建挂起/结算。

### P1-A 压缩抖动与口径（原 P1-1，**主体已实施 2026-12-15**）

> 实施记录：① 分层窗口加 5% 最小超限门槛（`shouldTriggerLayerCompaction`，45080/45000 不再触发）且只做确定性压缩（`skipTier3Sync`，不再同步升级 Tier3）；② `CompactionOrchestrator` 新增连续低收益（<5% ×2）降级冷却（`low_saving`）与并发锁占用结构化降级（`lock_busy`），文案可解释；③ `②完成` 前后统一 `estimateMessagesTokens` 同口径并输出 `savingPercent`，`windowBasis` 由调用方声明（layer/model）；④ `estimateLowerBound=true` 时不直接升 Tier3，改全量实测校准；⑤ `compaction:completed` / `ctx_done` 字段同源（`applied/savedPercent`）。新增 `tests/context/compactionAntiJitter.test.ts`（5 例）。**补充实施 2026-12-15**：`context/compaction done` 的 `summary` 改为复用提取式摘要（LLM 摘要为空时不再恒写空串；确实无摘要时标 `summaryEmpty:true`），消除 `done.summary=''`。**补充实施 2026-12-15（用户裁定收紧）**：`retentionProbe` 新增 `DEFAULT_RETENTION_REJECT_RATIO = 0.1`；Tier3 批摘要保留度 `<0.1`（含 0）时拒绝 LLM 摘要，回退确定性结构化事实；无事实可回退则拒绝该批并写入 failure（`compaction:tier3_rejected_low_retention`）；`[0.1, 0.4)` 维持仅告警 + 补事实；同步修订 `compaction-retention-probe.md` D3。

- 本会话压缩 applied 164 次（Tier1 135 / Tier2 11 / Tier3 18）、97 次节省率 <5%、中位数 3%；
  Tier3 累计 793,293ms、60s 超时 9 次；`beforeTokens < afterTokens` 仍 `applied:true`（口径混算）。
- 方案：收敛触发阈值（低收益/冷却，避免超预算 0.18% 即触发）；估算下界不直接进 Tier 决策；
  `applied ⇒ after < before`（同口径）强校验；日志/事件统一 `windowBasis`（已部分有 EC-B4 读数）；
  后台 Tier3 锁不阻断主请求；见第一轮方案 P1-1（§3）。

### P1-B 摘要模板污染与记忆计数（原 P1-2 / P2-6，**已实施 2026-12-15**）

> 实施记录：`SessionMemoryManager.ts` 导出 `cleanSummaryForMemory`（剥离 `<system-info>` 块/标签、移除重复 `[Previous conversation summary]`、相邻重复行去重、长度上限 1000），`rollupSummary` 清洗后为空则跳过；`appendToMemory` 增 `resetProgress?: boolean`，上卷传 `false` 保留并与磁盘取 max 的 `processedTokens/processedToolCalls/lastPromptTokens`；新增 `tests/memory/sessionMemoryRollup.test.ts`。

- `app/src/chat/services/SessionMemoryManager.ts:214-233`：`rollupSummary` 仍直接
  `【会话阶段摘要】${summary.slice(0, 1000)}` 写入 `memory.md`，未剥离 `<system-info>` 模板/重复摘要；
  本会话 `memory.md` 第 107 行起仍嵌入完整 `<system-info>` 模板。
- `memory.md` 头 `processedTokens: 0 / processedToolCalls: 0` 与正文 48 条讨论不符；
  需核对 `saveProgress` / `appendToMemory` 写回路径（是否被重置或只写正文）。
- 方案：新增纯函数 `cleanSummaryForMemory(raw)`（剥离 `<system-info>…</system-info>`、折叠重复
  `[Previous conversation summary]`、去前后空白、长度上限），`rollupSummary` 入库前调用；
  修复 `saveProgress`/`appendToMemory` 写回时保留计数头单调不减；补单测与迁移清洗（可选）。

### P1-C 空 assistant 历史清洗（原 P1-3，**已实施 2026-12-15**）

> 实施记录：`ChatHelper.isEmptyAssistantWithoutToolCalls` 作为单一谓词（补 `tool_call` 块判定），`messagePersistence.shouldRejectEmptyAssistantMessage` 改为委托它（旧实现把空串 `text` 块当有正文）；`updateMessageBlocks` 占位创建与已有消息回写均在进入内存/落盘前用同一谓词拦截空 assistant，工具轮 `tool_call` 块不误伤；`history_sanitize` 保留兜底（仍落 `truncated` 事件 EC-B3）；新增 `tests/chat/emptyAssistantMemoryHistory.test.ts`（6 例）并更新空正文判据/过滤测试。

- 本会话历史清洗 8 次、累计丢弃空 assistant 41 条；空正文入内存历史后才在落盘被拒。
- 方案：`messagePersistence` 的落盘谓词前移到流式/工具轮消息构造点，空正文不进入历史；
  仍丢弃时落事件（EC-B3）；见第一轮方案 P1-3。

### P1-D `media_delete` 路径域与审批提示矛盾（原 P1-8，**已实施 2026-12-15**）

> 实施记录：① `packages/infra` 新增 `resolveManagedMediaAllowedDirs()` 作为受管媒体目录单一事实源，`MediaPathGuard` 与 `ToolExecutionService._workspaceRootsHint` 共用；媒体路径工具审批提示改为 `formatManagedMediaRootsHint`（列出真实允许目录，不再出现「本会话可访问根：<工作区>」）；② 新增 `mediaApprovalPreview.ts` 并随 `MediaDeleteTool` 模块加载注册 `media_delete` / `media_deleteBatch` 发卡前预检（复用 `resolveSafePath`，越界硬拦截 `safety_blocked`、不发审批卡）；③ 移除 `file_delete` / `file_delete_batch` 误导别名，描述与 `searchTips` 明确「仅受管媒体目录、不删工作区文件」。新增 `tests/tools/mediaDeletePathDomain.test.ts`（8 例）。

- 证据：seq 4215 `media_delete` 删工作区 `output/_analyze.py`；seq 4217 审批卡提示允许
  会话工作区根 `E:\...\PY_APP`，用户批准后 seq 4252 被 `MediaPathGuard` 拒绝（仅允许
  `~/.pyapp/{media,output,attachments}`）。
- 方案：按工具路径域生成审批 roots hint（不再对 `media_delete` 拼会话工作区根）；
  `MediaDeleteTool` 注册发卡前预检（越界路径不发卡）；修正 `tool_search` 别名/描述
  （或新增一等工作区删除工具）；见第一轮方案 P1-8。

### P2（次优先）

- **P2-4（已实施 2026-12-15）**：`bashSecurityGate.buildWhitelistAlternativesHint` 按被拦命令语义生成替代提示（`attrib`→glob/file_read/powershell 只读查询、`del`→ask_user_question/file_write、`icacls`→只能用户执行；仅网络类/`for` 才出现 HTTP 示例，未知命令给 tool_search 入口）。新增 `tests/tools/interceptionHintsRelevance.test.ts`。
- **P2-5（已实施 2026-12-15）**：`toolUse` 提示词段（zh/en）明确「清理/验收脚本部分失败必须非 0 退出（`sys.exit(1)` / `process.exitCode = 1`），禁止吞异常退出 0」；`prompts:export` 已同步冻结资源与 manifest；测试断言提示词约定。不做 stdout 文案分类（CS02）。
- **P2-6**：`memory.md` 计数头为 0（并入 P1-B，已实施）。
- **P2-1（2026-12-16 收口）**：
  - 2026-12-15：同参重复调用纠偏文案补齐「结果已在上文，直接引用；不要通过微调参数绕过」；环境阻塞 steering 补充「内联代码/多行 shell 被拦或写失败 → file_write 写脚本 + `python <file>`/`node <file>`」改道；超时/中止结算不计入 `all-tools-failed` 已由 B18 落地。
  - 2026-12-16 专项收口：`environmentProfile.ts` 增 `limitations`（`sandbox-write-denied` / `inline-code-blocked`，同 kind 去重、内存+落盘）并注入 `formatEnvironmentProfileForPrompt` 改道指引；`BashTool` 在沙箱写拒绝、内联代码被硬拦截、Windows POSIX 预检三种路径反向失效/记录快照；熔断侧复核确认 `sandbox_write_denied` 属 progress（有效证据）、内联代码硬拦截属 `safety_blocked` 阻塞双预算且 steering 先于收尾；新增 `environmentProfile.test.ts` 限制记录与提示注入用例、`bashExecuteFailureBranches.test.ts` 两条接线用例。
- **P2-2（部分实施 2026-12-16）**：`messageCount/roundCount` 已由 `resolveSessionCounts`（持久层优先）+ 打开会话回写校正 + 列表持久层优先统一（P1-5，测试 `tests/runtime/sessionCounts.test.ts`）；`session.json.totalMessages` 会随压缩替换消息数变化（非单调，属既有语义）。**补充修复**：TAOR 工具轮此前只经 `finishRequest(usage)` 落 `metric/timing` 未走 `recordChatResponseUsage` ⇒ 会话 `metadata.totalTokens/totalCost` 漏计 TAOR（与 `metric/timing` 合计不一致）；现经 `taorContextWiring` 注入主链记账入口，用量记账一次（会话 totals/预算/成本/用量事件），延迟条只带 duration 并共享 `requestId`；新增 `tests/chat/taorUsageAccounting.test.ts`。仍保留口径：`metadata.totalTokens/totalCost` = 对话主链记账（流式/非流式/TAOR），compaction 摘要请求用量只入 `metric/timing` 不累加到会话 metadata（如需纳入需另行定义）。
- **P2-3（已复核 2026-12-15）**：计划失败原因/步数已由 `terminalReceipt.ts`（唯一终态回执：completed/failed/挂起/中止 + 失败分类）与 `planStatusAudit.ts`（plan 状态转移审计）回流会话，有 `tests/http/pdca-receipt.test.ts` 等覆盖；与回合所有权重叠面已随 B15/B16 收口。无需额外代码改动。

---

## 3. 实施批次（建议顺序）

| 批次 | 内容 | 主要改动面 | 依赖 |
|---|---|---|---|
| **B15** | P0-1 回合所有权：未闭合轮判定 + `startStreamTurn` 守卫 + 普通文本对挂起轮的显式收口 + `pendingSuspensions` 全未闭合轮投影（**已实施 2026-12-15**） | `streamMessageTurnStart.ts`、`pendingSuspensions.ts`、`turnOwnership.ts`、`turnRuntime.ts`、`streamResume.ts`、`loopFacets.ts` | 无 |
| **B16** | P0-4 根因绑定：审批卡 `metadata.turn`、`session/suspension` 增 `inboxId/toolCallId`、按 `(turn, toolCallId)` 恢复、结果归属校验、单挂起约束 | `toolApprovalSubmission.ts`、`eventPayloads.ts`、`streamResume.ts`、`streamFinalize.ts`、`turnEndRegistry.ts`、inbox 恢复入口 | 可与 B15 同批（共用收口 helper） |
| **B17** | P0-2 compaction 请求边界闭合（reporter outcome + hostWiring 双写 + 分支归因） | `CompactionOrchestrator.ts`、`hostWiring.ts`、`requestBoundary.ts` | 无 |
| **B18** | P0-3 提问超时结构化结果 + 跳过执行 + 提问/结算事件必落盘 | `agentInteraction.ts`、`toolActRound.ts`、`eventPayloads`/注入校验 | 可与 B15 并行 |
| **B19** | P1-1 压缩收敛、P1-2/P2-6 `rollupSummary` 清洗与计数、P1-3 空 assistant、P1-8 `media_delete` | `CompactionOrchestrator.ts`、`SessionMemoryManager.ts`、`messagePersistence.ts`、`ToolExecutionService.ts`、`MediaPathGuard.ts`、`MediaDeleteTool.ts` | B17 后做 P1-1 |
| **B20** | P2-4 拦截提示相关性、P2-5 脚本失败可见性、P2-1/2/3（**P2-4/P2-5 及 P2-1 纠偏文案已实施 2026-12-15；P2-2/P2-3 待复核**） | 安全门提示、脚本/工具结果、统计对账 | B15–B19 后 |

### 每批统一验收门槛

1. 定向单测 + 回放本会话 fixture（事件回放断言）；
2. `bun run typecheck`（app + client）；
3. ESLint（改动文件 0 error）；
4. `lint:size` / `lint:arch` / `lint:state-ratchet` / `lint:complexity` / `lint:fn-size` /
   `lint:error-handling:check` / `lint:session` 全绿；
5. 涉及状态/事件词汇的新合法出现点用 `lint-state-literal-ratchet.ts --update --reason` 收编；
6. 提交信息按 `fix(<area>): ... (<Pxx> / Bxx)`，独立提交、可回滚。

---

## 4. 立即执行建议（下一步）

1. **先重启应用并用新代码加载 `session_mxof4d8dda8faa1a8f`**，确认真实会话上 B14 收割器实际追加 8 条事件、
   turn 4/16 闭合、`classifyTurnTail(events).open === false`（若失败则先修 B14 启动接线）。
2. B15 已实施；下一步按方案实施 **B16（P0-4 审批—回合—调用三方绑定）**，与 B15 收口原语衔接
   （审批绑定 + 结果归属 + 单挂起约束），随后再推进 B17/B18/B19/B20。
