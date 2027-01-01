# session_my4y4ezt932923542e（第八轮）运行期问题完整修复方案（2027-01-01）

> 范围：`session_my4y4ezt932923542e` 新记录（turn 25/26，seq 12097–14507）+ 真机 Chrome 浏览器复验（`http://localhost:1420/chat`）+ 同期 open issues #2810–#2819。
> 状态：**方案已落盘，尚未实施代码修改**。每项修复建议独立提交、独立回归，避免与并发 office 改动混提。

---

## 1. 问题总览与优先级

| Issue | 优先级 | 症状（用户可见） | 根因定位 | 修复摘要 |
|---|---:|---|---|---|
| #2810 | P0 | 打开 `Liri功能分析` 显示「暂无消息」、4 轮全未加载、概览 0/200,000 tokens | 尾部连续 tool 行占满分页硬上限 → 首屏 60 条全 tool → 前端按「分页边界孤儿」丢弃全部 | 后端分页保证页内至少一个非 tool 锚点；前端不再静默清空；游标不再依赖 `messages[0]` |
| #2811 | P1 | 轮次/消息计数多源不一致；新建会话侧栏不刷新；轮次标题出现 `<snip-boundary>` | 计数分散在 metadata/派生/前端；侧栏无实时增量事件；合成边界消息被当作用户轮次 | 统一 stat 计算 + 侧栏即时同步 + 轮次摘要过滤合成消息 |
| #2812 | P1 | 刷新/断线重连同时显示「生成中断/已中断」与「后台运行/全部完成」、审批卡重复 | 前端按本地流断开判死；审批块历史+重新合成并存；任务卡未等 turn 终态 | 以服务端 runtime 状态为唯一事实源；审批按 inboxId 去重；任务卡等终态 |
| #2813 | P1 | `~/.pyapp/temp` 写入被拒但提示仍宣称可写；turn 25/26 共 7+ 次 `sandbox_write_denied` | 超大目录过滤把整个 `temp` 跳过（>10k 条目）；白名单/文案仍含 temp | 授权会话级低基数叶子目录；文案由实际 kept 集合生成；PowerShell 同口径 |
| #2814 | P1 | 10 分钟内 8 次分层压缩、多次 `still_over_budget`、后台压缩白跑 | `after<before` 即 applied 即清零 no_effect；tier3 失败后 0.1% tier2 仍记成功并提交 | 区分 applied 与「有效收益」；低收益不清退避；无折叠事件不提交；tier3 失败保留失败态 |
| #2815 | P2 | 同一 `python -c` PowerShell 被拒、Bash 放行 | PowerShell 走 `SandboxSecurityChecker.checkDangerousCommands` 硬拒；Bash 走审批/环境限制通道 | 统一内联代码策略（同判据、同审批/替代提示）；补双侧一致性测试 |
| #2816 | P2 | 常态内存 1.0–1.4GB 反复刷「内存使用超过阈值」 | MonitoringService 默认 1GB，RuntimeHealthProbe 1500MB，阈值不统一 | 阈值单一事实源，与探针对齐并支持配置 |
| #2817 | P1 | 助手气泡外露模型内部思考原文，且刷新后仍存在/落盘为正文 | `chat-message-stream.ts` think-only 无可见结果时把 thinking 转 `text` 块并落盘 | 有 tool_call/status/approval 时禁止转正文；禁止落盘；不展示推理为答复 |
| #2818 | P1 | 任务卡标题「全部完成」但两项明细都写「待验证」 | 卡片级看 `hasToolEvidence`，逐项看 `task.verified===false`，两套判据并存 | 统一验证口径（逐项仅在卡片级 unverified 时显示或称「已完成（待验证）」） |
| #2819 | P1 | turn 25 长工具循环被 `system_aborted`，重启后用户必须手动发「继续」 | 优雅关闭 drain 30s 超时直接 `abortAllActiveStreams('system')`，未保存可恢复 turn | drain 超时保存检查点+可恢复原因（daemon_restart），重启自动续跑/前端明确恢复入口 |

---

## 2. 本轮真机复验记录（证据基线）

环境：Windows，Chrome（浏览器工具直连 `http://localhost:1420/chat`），daemon 端口 18990，运行构建 `0bab43f80`（磁盘已到 `8a82713f9`，dev HMR 模式）。

1. 点击 `Liri功能分析`（`session_my4y4ezt932923542e`）：
   - 页头 `Liri功能分析 · 4 轮`，消息区 `暂无消息`；
   - 控制台：`loadConversation: 消费后端派生结果 {messageCount:60,hasMore:true}` → `[setMessages:N-48] 丢弃分页边界的孤儿工具结果 {count:60,...}`；
   - 概览面板：`开始第一次对话 / 0% / 0 / 200,000 tokens`；点击「更早消息尚未加载（点击加载）」无反馈、无新增日志、消息 DOM 仍为 0。
2. 全量 `/v1/sessions/session_my4y4ezt932923542e/messages`：225 条派生消息（user 4 / assistant 5 / tool 216）；index 122 `user 继续`，124 为 turn 26 合并 assistant，125–224 是连续 100 条 tool；`?limit=30&maxVisible=10` 返回 60 条全 tool（seq 13487..14495）。
3. 打开 `Git状态简要排查`（`session_mycct6rk16de9e50a5`，本轮真机新建会话）刷新后：
   - 正文仍包含 `用户要求:todo_write 建 2 个待办…为了效率,我先并行 todo_write + bash。`（`document.body.innerText.includes('为了效率') === true`）；
   - 任务卡按钮文本 `📋 任务分解：任务计划 全部完成 ▼`，同回合 `todo_write`/`bash` 均成功（`hasToolEvidence=true`），展开明细两项为 `✓ … 待验证`。
4. daemon 日志（turn 25）：`01:45:06.216 req.on(close) 触发 — 中止会话流` → `01:45:06.217 已中止全部活跃流 {count:1,reason:"system"}` → `01:45:09.317 turn/end {turn:25,finishReason:"canceled",terminationReason:"system_aborted"}` → `01:45:09.479 优雅关闭：排空超时，已中止残留流后继续退出 {timeoutMs:30000,abortedStreams:1}`。

---

## 3. 逐项修复方案

### 3.1 #2810（P0）拉取长工具轮会话「暂无消息」

**根因链**

1. `packages/service/src/runtime/api/sessionMessagesRead.ts:641-656` `_paginateMessages` 的 `maxVisible` 分支：
   - `hardCap = max(limit ?? 0, maxVisible * 6)` → `max(30, 60) = 60`；
   - `selectVisiblePageStart` 先做可见条目倒推，但 `len - start > hardCap` 时直接 `start = len - hardCap`；
   - `extendPageStartToWholeRounds(..., { minRounds: 2, maxRows: min(hardCap*2, MAX_VISIBLE_PAGE_ROWS=80), completeRoundMaxRows: 80 })`：想从 `start=165` 补回 `user 继续(index 122)` 需 103 行 > 80，被拒绝；`start` 保持 165。
2. `index 165..224` 恰好是 60 条连续 tool 结果 ⇒ API 返回 60 条 `role=tool`，页内 `firstUser` 为 undefined。
3. `client/src/stores/chat/chat-message-set-messages.ts:908-935` `isPageBoundaryArtifact`：`if (!firstUser) return true` ⇒ 60 条全部视为边界残片丢弃 → `messages=[]`。
4. `client/src/stores/chat/chat-message-actions.ts:1093,1110-1118` `loadOlderMessagesImpl` 用 `state.messages[0]?.session_id` 取会话 id；空数组得到 null ⇒ `分页游标缺失` 直接 return；概览/轮次统计随之退化为空会话。
5. 历史同型：closed #2650（首屏 60 条里 58 条 tool）为同一分页分支，本轮为复发（单轮 100+ tool + 合并 assistant 尾部）。

**修复方案**

1. **后端分页可读性不变量（核心）** — `packages/service/src/runtime/api/paginationSeq.ts` + `sessionMessagesRead.ts`：
   - 在 `_paginateMessages`（`maxVisible` 分支）返回前加不变量：若 `filtered.length > 0` 且返回页内无非 tool 消息，则回退选取「最近一条非 tool（assistant/user）作为页首」；宁可页行数临时超出 `hardCap`，也不得返回纯 tool 页。
   - 当单轮工具结果天然超过 `MAX_VISIBLE_PAGE_ROWS` 时，用「响应体积有界」代替「砍掉锚点」：
     - 允许页首锚点（最近 assistant/user）保留；
     - 对超长 tool 结果消息做按条/总字节截断（复用 `truncateMessagesPayloadForTransport` 或新增上限，带截断说明），而不是把 assistant/user 切出页外；
     - 或在派生层把同一 assistant 的 tool 结果继续折叠为紧凑块（但需保持前端 toolCallId 配对契约，建议先做响应侧截断）。
   - 游标：`_finalizeHistoryPage` 已按页首 `firstEventSeq/boundaryId` 生成 `nextCursor`；确保任何兜底/扩窗后仍由实际页首重算 cursor，并加日志 `pagination:pure-tool-fallback`（cwd/sessionId/总行数/kept 行数）便于观测。
   - 抽取纯函数便于单测，如 `selectReadablePageWindow(list, { limit, maxVisible, maxRows, maxTotalBytes })`，返回 `{ messages, hasMore, fallbackApplied }`。

2. **前端不再静默清空** — `client/src/stores/chat/chat-message-set-messages.ts`：
   - `setMessagesImpl` 记录输入条数 `rawCount`；若处理结果为空且 `rawCount > 0`：
     - 不要 `set({messages: []})` 伪装空会话；
     - 若原页都是 tool 结果，保留 `coalesceConsecutiveToolResults` 折叠组（至少让用户看到「工具记录 N 条」）；
     - 或设置 `historyLoadIssue: 'EMPTY_AFTER_FILTER'` 并在聊天区显示可诊断占位（sessionId、重试/加载更早入口）。
   - `isPageBoundaryArtifact` 仅在页内存在至少一条非 tool 消息时启用；页内全是 tool 时不丢，转折叠组。

3. **分页游标与空列表解耦** — `client/src/stores/chat/chat-message-actions.ts`：
   - `loadOlderMessagesImpl` 的 `sessionId` 优先使用显式参数 / 根 store 的 `currentSessionId` / `activeStreamSessionId`，不再依赖 `messages[0]?.session_id`；
   - `loadConversation` 返回后无论 `messages.length` 是否为 0，都保留 `hasOlder/oldestSeq/nextCursor/projectionRevision` 元数据；首次加载为空时「加载更早」仍可工作。
   - 检查 `switchChatSession` 调用方把 sessionId 传入 `loadOlderMessages`（或 store 保存 currentSessionId）。

4. **派生/投影一致性审计** — `packages/service/src/session/storage/EventMessageDeriver.ts` + `messages.jsonl` 折行路径：
   - 增加诊断/测试断言：每个 tool 结果消息必须能配对到同页（或上页尾）assistant 的 `tool_call`，否则在派生结果中标注并可折叠；
   - 复核 turn 25 aborted/approval 恢复后 `messages.jsonl` 投影是否丢 assistant/tool_call（#2810 中 331 行 vs 派生 225 条、assistant 数量不一致）；若投影写入在 abort/审批分支漏写 assistant，修写入侧，不靠前端兜底。

**测试与验收**

- 后端单测（新增 `app/tests/session/sessionMessagesReadPaginationReadable.test.ts`）：
  - fixture：1 user + 1 assistant(含 tool_calls) + 100 tool（模拟 target session），请求 `limit=30&maxVisible=10` → 页内必须含 user/assistant，`hasMore=true`，cursor 可续拉且无丢行；
  - 回归 #2650 场景：单轮 1 user + 1 assistant(0 text) + 58 tool → 页内非纯 tool。
- 前端单测（扩 `client/src/stores/chat/__tests__/setMessagesOrphanTool.test.ts` / `loadOlderMessages.test.ts`）：
  - `setMessages` 输入 60 条全 tool → 不清空、保留分组或 issue 状态；
  - `messages=[]` 且 store 有 currentSessionId → 仍能触发 `loadOlderMessages`（无 `分页游标缺失`）。
- 真机 E2E：打开 `Liri功能分析` 能看到最近一轮消息/任务卡，概览不再显示 0/200,000 tokens；点「加载更早」可加载前页并有关联日志。

---

### 3.2 #2811 轮次/消息计数多源不一致 + 新建会话侧栏不刷新

**根因**

- 同一会话存在多套计数：`session.json.metadata.roundCount=4/roundCounter=1/roundIndex`、`/v1/sessions/current` 与 `/v1/sessions/:id` 不同、派生消息数（受压缩折叠影响）、前端 `round-summaries` 结果。
- 压缩/裁剪合成消息（`<snip-boundary>`、`compacted_*` 摘要）被 `buildSessionRoundSummaries` 当作用户轮次标题。
- 新建会话只在本地创建，侧栏列表未增量插入/刷新；直到后续事件触发重新拉取（或手动刷新）才出现。

**修复**

1. 定义唯一 `SessionStats` 计算器（建议 `packages/service/src/runtime/api/roundSummaries.ts` 或 session 统计模块）：
   - `totalRounds` = 真实用户轮次数：来自 `user/message` 事件或派生 user 消息，且排除 `isSnipBoundaryMessage` / `isCompactionSummaryMessage` / `metadata.systemResume` / 内部 nudge；
   - 同时输出 `messageCount`（用户可见消息口径）与 `totalMessages`（事件/投影总行数，若保留需文档说明用途）；
   - 会话列表、详情、`/v1/sessions/current`、轮次摘要、前端页头/侧栏全部改读同一字段，禁止各算一套。
2. `buildSessionRoundSummaries` 过滤合成边界消息；轮次标题不得显示 `<snip-boundary> …`，没有真实 user 文本时用占位（如「（已压缩的历史轮次）」）且不作为可点击轮次。
3. 侧栏实时同步：新建会话/首条消息成功时通过 session store 的同一事件（SSE 或本地乐观更新）立即插入列表并更新 `0 轮 → 1 轮`；`session/title` 事件更新标题；补前端单测与 Playwright 场景（新建→发送→侧栏立即出现，无需刷新）。
4. 概览面板不再自行推断「开始第一次对话 / 0 tokens」：直接读会话 stats + 后端 usage；消息加载失败时显示加载/诊断状态而非空会话。

**测试与验收**

- 单测：`buildSessionRoundSummaries` 对含 snip-boundary/compaction summary 的会话只计真实轮；`metadata.roundCount` vs API 返回一致性契约测试；
- E2E：新建会话后 3 秒内侧栏出现且轮次为 1；直接打开目标会话，页头/侧栏/概览/轮次导航显示同一轮次数。

---

### 3.3 #2812 运行中刷新/断线重连状态矛盾、审批卡重复

**根因**

- `chat-message-stream.ts` 以本地 `receivedDone/receivedError/abnormallyEnded` 判断中断，未先查询服务端 `SessionRuntimeStatus.attachable`，重连前就把"连接断开"渲染成"生成中断/已中断"。
- 审批卡在历史消息块 + `attachPendingApprovalBlocks` 读时重合成两条路径并存，`resolved/replied` 与 `pending` 同 id 未按 `inboxId` 去重；重连回放期间重复出现。
- 任务卡 `全部完成` 来自缓存快照/服务端旧计划状态，早于 turn 终态刷新。

**修复**

1. 前端 `attachStreamImpl` / 重连路径：窗口恢复前先取 `getSessionRuntimeStatus`；`attachable=true` 或运行中时显示「会话仍在后台运行（重连中）」，禁止渲染 `生成中断`；仅 `terminalStatus==='error'/'aborted'` 且不可 attach 时才显示终态错误。
2. 审批去重：以 `inboxId` 为 key 在 `approvalBlockSelection` / `setMessagesImpl` / 展示层做单一合并（状态优先级 `replied/expired > pending`）；`attachPendingApprovalBlocks` 先 `refreshPresentApprovalBlocks`，已存在 id 不再追加；补审批卡重复的组件单测。
3. 任务卡：`turnEnded` / `status` 由服务端终态与 plan 快照共同决定；重连完成后 `restorePlanTasks` 以服务端 plan 覆盖缓存；运行中不提前显示「全部完成」。
4. 复用 #2812 中真机场景做 Playwright 回归：新建会话→todo_write 审批→断连→重开页面，断言无「生成中断」与后台运行并存、审批只有一张、任务卡不提前终态。

---

### 3.4 #2813 受管落点 `~/.pyapp/temp` 不可写但提示宣称可写

**根因**

- `buildShellManagedWritableDirs`（`packages/tool-runtime/src/tool-runtime/bash/bashLandlockExec.ts:291-310`）与 `buildBashLandlockPolicy`（`:245-251`）把整个 `resolveTempDir()` 列入可写；
- Windows 授权前 `filterOversizedWindowsGrantTargets`（`windowsGrantTargetFilter.ts`，阈值 10,000）把递归条目 12,514 的 `~/.pyapp/temp` 整体跳过（`bashWindowsSandbox.ts:1243-1253` 日志 `windows-grant-skip-oversized-targets`）；`managedLandingPoints` 又把整个 temp 视作 landing；
- 实际授权只剩 output/downloads/attachments 等，但拒绝提示文案仍硬编码 `~/.pyapp/{output,downloads,temp,attachments}`（`BashTool.ts:1206-1209`）。

**修复**

1. **按会话叶子授权 temp**：新增 `resolveSessionTempDir(sessionId)`（`~/.pyapp/temp/sessions/<safe sessionId>/`，与 `resolveWindowsSandboxTempDir()` 思路一致），在 bash/powershell 执行前确保该叶子存在（小目录）并加入 `writableDirs`/grant targets；总目录 `temp` 不再整体授权。
2. `filterOversizedWindowsGrantTargets` 对**显式受管叶目录**豁免 oversized 跳过（叶子天然低基数），仍跳过 workspace root 等大树；`bashExtraWritablePaths` 同走该过滤并记录 kept/skipped。
3. 提示文案单一来源：由实际 `grantTargets.kept` / `writableDirs` 生成拒绝提示（哪些目录真的可写）；禁止在 `BashTool` 写死受管清单；`PowerShellTool` 的拒绝文案同步。
4. 兼容已有写到 `temp` 根的直接路径：若用户/模型仍写 `~/.pyapp/temp/foo`，fail-closed 并提示可写叶子路径（会话 temp 目录），不静默放宽。

**测试**

- `windowsGrantTargetFilter.test.ts`：新增「temp 根 oversized 但叶子 temp/sessions/<sid> 保留」；`bashWindowsSandbox` 集成：向临时 dirs fixture 注入大 temp 根；
- 真机/集成：`python -c` 写 `~/.pyapp/temp/sessions/<sid>/probe.txt` 成功；写 `~/.pyapp/temp/probe.txt` 被拒且提示与实际一致；PowerShell 同验证。

---

### 3.5 #2814 低收益/0% snip 被判 applied 并清退避

**根因**

- `compactionOutcome.ts:71-76` `isCompactionReduction(before, after) = after < before`，少 1 token 即 applied；
- `app/src/chat/agentPreReasoning.ts:560-566`（layered.applied）立即 `consecutiveCompactNoEffect = 0`，退避清零，30s 后再次触发；
- `SnipEngine` 在可裁轮次不足时返回 `turnsSnipped:0` 仍走 applied；
- `CompactionOrchestrator` tier3 摘要失败（401）后回退低收益 tier2，记录 applied 0.1% 后提交时 `removedMessageCount:-1` → `skip_commit_without_event` → `bg_commit_rejected`。

**修复**

1. 引入**有效压缩判据**（与 INV-EC-B2 兼容）：
   - 保留 `applied: afterTokens < beforeTokens` 的事件字段语义（不破坏不变量）；
   - 新增 `effective = savingRatio >= MIN_EFFECTIVE_SAVING_RATIO`（建议 1%，可配置）**且** 不再超预算（`afterTokens <= maxTokens`，用于分层窗口场景）或达到最小节省 token 数；
   - 只有 `effective` 才清零 `consecutiveCompactNoEffect`；低收益记 `low_yield` 并累计 no_effect，走既有指数退避。
2. `SnipEngine`：`turns.length <= keepHead+keepTail` / 无实际裁剪轮次 / 前后 token 无实质变化 ⇒ 返回 `applied:false`（noop）；调用方不记 `compaction:applied`。
3. 后台提交：无折叠事件（`removedMessageCount <= 0`）时不进入 `applied` 成功路径；`compaction:skip_commit_without_event` 后清掉后台 applied 标记。
4. tier3 失败（401/超时）：记录 `foldError`，不回退把低收益 tier2 结果当成功提交；tier2 结果若 `applied` 但未过有效判据，不计入退避清零、不触发 bg commit。
5. 关联 `still_over_budget_after_compaction` 日志保留，作为读数回归指标。

**测试**

- `app/tests/context/compactionAntiJitter.test.ts` 新增：连续 0%/0.04%/0.10% 三次后 no_effect 递增、第 4 次触发退避（不再每窗口空转）；总降幅 ≥1% 且低于预算时清零；
- `CompactionOrchestrator` 单测：tier3 抛 401 → 不把 tier2 低收益记 applied/bg commit；snip 无轮次可裁返回 noop。

---

### 3.6 #2815 PowerShell/Bash 对 `python -c` 策略口径不一致

**根因**

- `packages/sandbox/src/sandbox/SandboxSecurityChecker.ts:41-47` 定义 `INTERPRETER_CONFIRM_PATTERNS`（含 `python -c`/`node -e`），注释说明应转「升级人工确认」；
- Bash 路径通过 `bashSecurityGate`/`BashTool.ts:763-779` 可转审批/给出替代提示（或按环境限制放行），而 PowerShell 安全链 `PowerShellTool.ts:651-659` 直接 `psSandboxChecker.checkDangerousCommands(command)` 返回 `allowed:false + behavior:'deny'`，无审批卡通道 ⇒ 同命令一边过一边硬拒。

**修复**

1. 抽取共享的「内联代码策略判定」：统一调用 `SandboxSecurityChecker.checkDangerousCommands` 或既有 `INTERPRETER_CONFIRM_PATTERNS` 结果；两侧要么都转审批卡（`ask`），要么在「受信任工作区 + 沙箱写隔离生效」时一致自动放行，禁止一边 deny 一边 allow。
2. PowerShell 门在 `PS_GATE_CODES.sandboxChecker` 命中解释器确认模式时返回 `behavior:'ask'`（与 Bash 已有审批卡链路/已批准缓存同源），而不是硬 deny；若决定禁止，则 Bash 同口径拒绝并给出可照抄替代（写脚本文件再执行）。
3. 保持安全底线：无论 allow/ask，非只读命令仍强制进入写隔离/审批；`requiresApprovalDespiteSandbox` 判定不变。
4. 双工具测试同一命令（`python -c "print('ok')"`、`python -c "...write(...)"`）断言结果/审批/提示完全一致。

---

### 3.7 #2816 内存告警阈值与常态基线不符

**根因**：`packages/infra/src/monitoring/MonitoringService.ts:179` 默认 `alertThresholds.memoryUsage = 1024*1024*1024`；`RuntimeHealthProbe` 使用 1500MB；应用常态 RSS 1.0–1.4GB，导致 60s 冷却仍反复告警刷日志。

**修复**

- 阈值单一事实源：抽 `getDefaultMemoryAlertThresholdBytes()` 或放入统一常量/配置（与 RuntimeHealthProbe 1500MB 对齐，支持 env/配置覆盖）；`MonitoringService` 与 `RuntimeHealthProbe` 共用，告警文案标明口径（RSS）。
- 更新 `healthCheckMemoryMetric` 回归测试与阈值/冷却单测；真机启动后确认 30 分钟无重复告警（基线内）。

---

### 3.8 #2817 think-only 兜底把思考转成可见正文并落盘

**根因**

- `client/src/stores/chat/chat-message-stream.ts:878-921`：流正常结束（未 abort）时 `hasVisibleResult` 只看 `text/question/todo/code_run/workflow_run`；当本轮只有 `thinking + tool_call/status`（如并行工具调用或等待审批）时进入 `think-only 转 text 兜底`，把 thinking 内容转成 `type:"text"` 的 `fallbackTextBlock`，随后 `saveQueue` 落盘；
- 后端 `app/src/chat/streamingLlm.ts:530-552` 已有 F4（reasoning-only 不把 body content 当正文），前端兜底将其重新写回正文并落盘，`messages.jsonl` 中 `content` 与 `text` block 均为推理原文；事件侧无 `assistant/text`。

**修复**

1. 修改兜底触发条件：
   - 当 `derivedBlocks` 存在 `tool_call`（含 `pendingApproval`）/ `status`/正在等待审批时，**不执行** think-only 转 text；
   - 任何情况下不得把 `thinking` 块内容转换为用户可见 `text` 块；无可见正文时走「空正文/状态占位」（如 `awaiting_approval` 仅保留审批卡，不生成正文；纯工具轮由工具卡/后续答复承载）。
2. 落盘路径：`finalBlocks` 不得包含由 thinking 派生的 `text` 块；`saveQueue` 只持久化真实 text/tool/status 块。
3. 历史污染清洗（可选但建议）：加载历史时若 assistant `content`/`text` block 与同消息 `thinking` 内容高度一致且无真实 `assistant/text` 事件，渲染层只归入折叠「思考过程」不展示为正文（读取时识别，不改原始事件数据；或一次性迁移记录）。
4. 单测：`chat-message-stream` 覆盖 (a) 仅 thinking + tool_call（含 awaiting_approval）→ 不生成 text、不落盘；(b) 仅 thinking 无 tool_call、无正文 → 仅 status/占位；(c) 正常 text + thinking → 不变。E2E 刷新后气泡不出现推理原文。

---

### 3.9 #2818 任务卡标题「全部完成」与逐项「待验证」矛盾

**根因**

- `TaskCard.tsx:127` `unverified = completed > 0 && hasToolEvidence === false`（卡片级）；`:176-191` 标题仅依据它显示「全部完成（待验证）」或「全部完成」；
- `:310-319` 逐项只要 `task.status === "completed" && task.verified === false` 就显示「待验证」，且 tooltip 固定为「本回合没有成功完成的工具调用…」；
- `ChatMessage.tsx:1691-1693` `hasToolEvidence` 只要有成功 completed 的 tool_call 即 true；而 `todo_write` 落盘的完成项默认 `verified` 缺失/false ⇒ 两条判据冲突。

**修复**

1. 统一验证口径（推荐方案 A）：
   - 逐项 `待验证` 仅在 `unverified === true`（卡片级无成功工具证据）时显示，与标题「全部完成（待验证）」一致；`hasToolEvidence=true` 时逐项不显示「待验证」（由回合级证据覆盖，注释已说明逐项证据字段未做）；
   - 若产品需要逐项验证，则给 `todo_write` 扩展逐项 `verified` 证据来源（工具调用映射），并同步标题/明细；在未实现前不得用 `verified===false` 作为唯一判据。
2. 修正 tooltip 文案与实际判定同源；`task.verified===undefined` 不显示待验证。
3. 单测扩展 `taskCardEndedUnfinished.test.tsx`：`status=done` + 两项 `completed, verified:false` + `hasToolEvidence=true` ⇒ 标题「全部完成」、明细无「待验证」；`hasToolEvidence=false` ⇒ 标题「全部完成（待验证）」、明细「待验证」；无矛盾。

---

### 3.10 #2819 优雅关闭 drain 超时中止长回合且不可恢复

**根因**

- `app/src/bootstrap/drainStreams.ts:80-106` `drainActiveStreamsForShutdown`：等待 `SHUTDOWN_DRAIN_TIMEOUT_MS`（默认 30s，`packages/infra/src/constants/common.ts:82`）超时后调用 `ops.abortAllActiveStreams()`；
- `ChatManager.abortAllActiveStreams()`（`app/src/chat/ChatManager.ts:101-110`）统一以 `reason='system'` 中止，导致 provider `liri:system-abort`、`turn/end {finishReason:"canceled", terminationReason:"system_aborted"}`；
- turn 25 在 74 轮工具后中止（seq 13187），用户重启后必须手动发「继续」；压缩摘要还写入「本轮生成已中止（连接中断或会话被关闭）」。
- 相关 closed：#2784（graceful shutdown/drain 初次实现）、#2748（SSE 断线 attach 宽限）；本条是 graceful 路径下「长回合排空超时后的可恢复性」缺口。

**修复**

1. **区分中止原因**：扩展 `StreamAbortReason`/`turn/end.terminationReason`，优雅关闭中超时使用 `daemon_restart`（或 `shutdown_drain_timeout`）而非泛化 `system`；前端映射专属提示（「服务正在重启/更新，本轮已暂停，可恢复」），不再显示「连接中断或会话被关闭」。
2. **保存可恢复检查点**：在 drain 超时/中止前，对每个在飞长回合保存可重建检查点（复用 abort checkpoint 机制或 `resumeStream` 快照：turn、已完成 `callSeq`、工具进度、待完成工具/剩余步骤）；会话状态标记 `paused`（含 `resumeReason`）。
3. **重启后自动/一键恢复**：
   - 新进程启动 `crashRecovery`/`SessionGateway.initialize` 区分 `graceful_shutdown` + paused 长回合：保留同一 `turn` 与挂起态，提供自动重挂载 `resumeStream` 或前端「恢复本轮」入口（不要强迫用户手动输入「继续」当作新 user 消息）；
   - 若无法自动续跑，在前端时间线显示「服务重启中止，点击恢复」，点击后从检查点续跑。
4. **减少无效中止**：
   - 优雅关闭开始时先通过 SSE 广播 `system/daemon-shutdown` 并给客户端短暂重连窗口，避免 `req.on(close)` 先触发 `abortSessionStream`；
   - 评估对只读/无副作用卡点可提前收尾、对有写副作用的当前工具保持原子完成，减少中止损失。
5. **压缩摘要**：已中止回合的摘要不应写「连接中断或会话被关闭」成固定文案；按 `terminationReason` 映射「服务重启，可恢复」。
6. 测试：`drainStreams` 单测（超时→带原因中止→checkpoint 调用）、`ChatManager` abort 原因映射、重启恢复集成测试（长工具轮中模拟 SIGTERM / `/v1/system/shutdown` → 新进程启动后恢复同一 turn 或出现恢复入口）；真机复验 turn 25 场景。

---

## 4. 建议实施顺序与提交策略

1. **Phase 0（观测/防回归，0.5 天）**：落地 #2810 与 #2817/#2818/#2814 的失败用例（先红后绿）；为 `_paginateMessages`/`setMessagesImpl`/`TaskCard`/`chat-message-stream` 补最小单测夹具。
2. **Phase 1（前端可读性 P0/P1）**：#2810 → #2817 → #2818 → #2811。每项独立提交，提交信息引用对应 issue；真机 Chrome 复验目标会话 & 新建会话。
3. **Phase 2（工具/上下文）**：#2813 → #2814 → #2815 → #2816。涉及 `packages/tool-runtime` / `packages/context-engine` / `packages/infra`，注意 `bashWindowsSandbox.ts` 行数上限（R04-001 ≤2000）与 `CompactionOrchestrator.ts` 行数上限（≤2000）。
4. **Phase 3（运行时/重连）**：#2819 → #2812。涉及 `app/src/bootstrap`、`ChatManager`、`attachStreamImpl`，需重启 daemon 验证，最后跑全量 `tests/session`、`tests/tools` 定向与客户端 E2E。
5. 每个 issue 修完：更新对应 issue 评论附证据；不合并无关重构（尤其并发 office 改动），`git status` 确认仅提交本 issue 文件。

---

## 5. 统一验收标准

- 目标会话 `session_my4y4ezt932923542e` 在 Chrome 打开：消息区显示最近轮次（非「暂无消息」），概览/轨迹/轮次计数一致，「加载更早」可响应并加载前页。
- 新建会话按同样 todo/bash 对话形式真机运行：
  - 气泡不出现模型思考原文（刷新后亦不出现）；
  - 任务卡标题与逐项状态一致；
  - 侧栏新会话即时出现，轮次 0→1 正确；
  - 审批卡不重复、重连不显示矛盾中断文案。
- `~/.pyapp/temp/sessions/<sid>/` 写入成功；写 `temp` 根被拒且提示与实际授权一致。
- 长工具轮 10 分钟内分层压缩触发次数显著下降，`still_over_budget_after_compaction` 不再因 0.1% 结果清零退避；无 `bg_commit_rejected` 空跑。
- `python -c` 在 Bash/PowerShell 行为一致（同放行或同审批+同替代提示）。
- 内存告警在常态 1.0–1.4GB 下不刷屏；RSS 与阈值同源。
- 长回合中优雅重启：不产生无恢复入口的 `system_aborted`，重启后可恢复/提示恢复本轮。

**回归命令建议**

```bash
bun test app/tests/session
bun test app/tests/context/compactionAntiJitter.test.ts app/tests/tools/windowsGrantTargetFilter.test.ts
bun test client/src/stores/chat/__tests__ client/src/components/ChatArea/__tests__
bun run typecheck
bun run scripts/lint-architecture.ts
```

（具体脚本以 `app/package.json` 当前 ci 入口为准，不新增门禁。）

---

## 6. 风险与回滚

| 风险 | 缓解 | 回滚 |
|---|---|---|
| 分页放宽硬上限导致响应体变大 | 保留总字节/行数上限并用截断占位替代砍锚点；加监控日志/读数 | 单提交 revert #2810 分页改动 |
| think-only 兜底移除导致某轮空气泡 | 工具轮由工具卡承载，等待审批由审批卡承载；纯 thinking 无工具走既有 status 兜底 | revert #2817，保留「不落盘」最低约束 |
| temp 叶子授权改变写边界 | 只新增会话叶子路径，仍 fail-closed；写单测/真机双探针 | revert #2813 |
| drain 超时不再直接中止导致退出变慢 | 保留有界 drain + 强制退出兜底；超时先保存 checkpoint | 配置回退原超时逻辑，保留原因标记 |
| 任务卡判据变化与旧数据不兼容 | 仅 UI 渲染改判据，不改落盘 schema；覆盖旧 `verified:false` 夹具 | revert #2818 |

---

## 7. 待确认/产品决策点

1. #2811 `totalRounds` 的产品口径：是否将压缩前的真实用户轮次全部计入（本方案按 `user/message` 真实轮次计算），以及历史会话是否补写校准。
2. #2815 内联代码最终策略：推荐「受信任工作区 + 写隔离生效时两侧统一走审批/或统一自动放行」，需安全 owner 确认是否保留 `python -c` 的审批卡（与 `bashSecurityGate` 既有口径一致）。
3. #2819 恢复策略：优先「drain 超时保存 checkpoint 后重启自动续跑」，还是「展示恢复入口由用户点击」；建议先实现恢复入口、自动续跑作为可配置增强。
4. #2810 历史污染数据是否需要一次性清洗（当前方案优先读取/渲染时兼容，不直接改写用户会话数据）。
