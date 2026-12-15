# 方案：`session_mxof4d8dda8faa1a8f` 问题分析与修复方案（待实施）

> 状态：取证完成、方案落盘；**P1-6 / P0-5 / P1-7 / P0-6 / P0-4（B14）已实施（2026-12-15）**：try/catch 块解析、引号感知扫描、门禁求值顺序（P1-6）、工作区 shell 写/删授权（P0-5，B7）、bash 引号基命令解析（P1-7，提交 `19275bc87`）、审批卡 TTL 过期挂起轮/调用收口（P0-6，B13，提交 `e46bfd3a4`）、历史孤儿审批调用收割（P0-4，B14）已修复并验证（见 §3 各节「实施记录」）；**`rollupSummary` 摘要清洗与 P2-6 已实施（2026-12-15，B19/P1-B）**。
> 数据来源：`C:\Users\csdnc\.pyapp\data\sessions\57971aa3\session_mxof4d8dda8faa1a8f`
> （`events.jsonl` / `messages.jsonl` / `session.json` / `memory.md`）+ `C:\Users\csdnc\.pyapp\data\logs\app.log`
> + `C:\Users\csdnc\.pyapp\data\plans\plan_plan_mxofn4a3_6032.json` + 当前源码复核。
> 快照口径：基线为 **seq 3362（17:44:56）**，依次追加
> **增量一 seq 3363–3536（17:44:57–17:48:28）**、**增量二 seq 3537–4101（17:48:28–17:52:14）**、
> **增量三 seq 4102–4330（17:52:14–18:13:27）**、
> **增量四 seq 4331–4337（18:13:27–18:44:19，审批卡 TTL 过期 `inbox_expired_ttl`，会话状态被收回 `active`）**。
> 注：增量三发生在 P1-6/P0-5 源码修复提交之前，来自**修复前的运行实例**；增量四同样由该运行实例产生
> （含 P0-6 审批过期收口缺口）。
> **全量复核补遗（§1.10，2026-12-15 19:05）**：增量四后事件流无新增（仍止于 seq 4337）；全量重扫发现
> 4 条历史孤儿 `awaiting_approval` 占位（3 条已批准未收口、1 条已过期）与 `memory.md` 摘要模板污染，
> 见 §1.10 / P0-4 / P1-2 / P2-6。
> 文中六段分节列出；当前数值以各节标注的截止点为准。
> 代码位置以当前 `main` 分支为准；凡属推断、尚未单独复现，统一列在 §6。

---

## 0. 结论摘要（先看这几条）

1. **挂起回合被用户文本旁路（持续复发）**：turn 4 在 seq 510 进入「等待审批」挂起后，用户发「继续」（seq 541），
   系统直接新开 turn 5（seq 547），**turn 4 永久没有 `turn/end`**；此后 turn 5–14 均在 turn 4 未闭合时启动。
   增量跟踪又出现 **turn 12（17:45:01 挂起）→ 用户「继续」（17:45:02）→ turn 13（17:45:04）** 的重叠，
   以及 turn 12/13 **结束顺序倒置**（turn 13 先于 17:46:02 结束，turn 12 到 17:47:46 才结束）。
   全会话（seq ≤ 3536）**14 个 `turn/start`、12 个 `turn/end`，10 次重叠启动**，违反 `INV-EC-C1` / `INV-EC-C3`。
2. **审批续跑与挂起回合错配（新增 P0-4）**：turn 12 与 turn 13 先后各有一张审批卡，但恢复链路把它们接错：
   turn 12 的审批（inbox `543244a2`，17:45:07 批准）未恢复 turn 12，反而让 **turn 13 在自身审批卡仍 pending 时
   于 17:45:52 被自动续跑并收口**，turn 12 的调用结果（callSeq 3368）在 17:45:59 **落入 turn 13**；
   turn 13 的审批（inbox `18b229fa`，17:47:16 批准）又触发日志「接管挂起中的回合 **turn 12**」，
   而它的调用 **callSeq 3452 批准后没有最终 `tool/result`**（只有 awaiting_approval 占位结果）。
3. **compaction 请求边界全部不闭合**：`request/start{reason:'compaction'}` **83 条，对应 `request/end` 0 条**
   （chat 329 条已全部闭合）。根因是 `hostWiring` 注入的 `requestReporter.finish`
   只调 `finishRequest`（写 `metric/timing`），没有调 `endRequest`（写 `request/end`），违反 `INV-EC-O6`。
   且 17:46:10–17:47:16 后台 Tier3 期间产生 13 条新的 compaction 请求，全部无配对结束事件。
4. **交互提问超时后的执行与归因双重失真**：`ask_user_question`（seq 3251，17:29:42）等待 600s 超时后（17:39:42），
   工具仍被当作普通调用执行，返回「当前执行路径不支持等待用户回答（_userAnswers 缺失）」，被计为
   `tool_error` 并触发 `all-tools-failed`。同时本会话 `assistant/question` 与 `suspension_settled` 事件均为 **0 条**，
   挂起投影/恢复链路依赖的事实源缺失。
5. **压缩抖动、估算失真与摘要污染（增量已复现并加重）**：`compaction:applied` 增至 **164 次**
   （Tier1 135 / Tier2 11 / Tier3 18），**97 次节省率 <5%**、中位数 **3%**；Tier3 累计耗时
   **793,293ms（约 13.2 分钟）**，60s 超时 9 次。增量出现同一事件 `beforeTokens=138,337 < afterTokens=222,098`
   却 `applied:true, savingPercent:23%`（口径混算）；后台 Tier3 重试 2 次耗时约 2 分钟并 `bg_skip`；
   同步压缩被后台锁拒绝（`already_in_progress` 14）。
   `messages.jsonl` 首条摘要（`compaction-summary-1797325980132`，3,739 字）现含 **4 个 `<system-info>` 模板
   + 3 段 `[Previous conversation summary]`**；另 seq 3502 的 `context/compaction done` 的 `summary` 仍为空串。
6. **批准后仍被沙箱写拒绝（原 P1-4 升级为 P0-5，违反 `INV-EC-A2`）**：callSeq 3368 的 `powershell Remove-Item`
   在 17:45:07 **已被用户批准**，17:45:59 仍返回 `[FAILED:sandbox_write_denied]`；turn 13 的 Python 删除
   `output/*.docx` 也报 `PermissionError [WinError 5]`；turn 12 续跑再试 `output/_cleanup_drafts.py` 依旧
   `MKDIR_FAIL/DELETE_FAIL/MOVE_FAIL`（脚本仍退出 0，工具结果标 `[OK]`）。根因在 Windows Low IL 写授权
   与批准/工作区边界不一致：写授权只给 `cwd` 本体 + 受管目录 + **命令字面路径**推导出的既有子目录，
   脚本内部路径不可见；`cd /d` 也不改变 `input.cwd` 的授权口径。
7. **拦截可行动性缺陷（新增 P2-4）**：seq 3495 `attrib` 被 `safety_blocked`，回执给出的「可照抄替代写法」
   却是 HTTP 请求（`web_fetch` / `http_probe`），与命令语义完全无关；增量二 seq 4004 `del` 再次出现同一错配。
8. **新增 P1-6：PowerShell 安全门误杀与「清理」死胡同（增量二，用户直接报告的）
   - turn 15（用户「请清理」，seq 3947）连续两轮被环境阻塞（seq 4057、4066），17:51:38 以
     `turn/end{terminationReason:'environment_blocked'}` 收口，前端出现「本轮无法继续：1 个工具调用被环境拦截
     （连续 2 轮）… powershell → safety_blocked：控制流「try」不在支持范围…请按上述提示放行/修复后重新发送本条消息」。
   - 两个被拦调用都是**误杀或口径不一致**：
     ① seq 4056 `powershell python -c "…open(p,'w').write('x')…"` 因 `.write(` 被「PowerShell 只读方法白名单」拒绝——
        正则扫描了**双引号里的 Python 代码**；
     ② seq 4065 `try { Move-Item … } catch { … }` 因控制流 `try` 被拒绝，但**同会话此前 5 次同形 `try { … }` 命令
        （seq 3986/4012/4022/4035/4046）都执行了**：因为 `Remove-Item/Out-File` 先命中分析器 `ask`，被
        `sandbox_covers_approval` 跳过（白名单根本没被求值）；而 `Move-Item` 分析器给 allow 才落入白名单。
   - 清理路径整体无可行解：`del` 被 bash 白名单拒（且提示 HTTP）、Python 写法被 PowerShell 白名单拒、
     `Remove-Item` 执行了又被 Windows 写沙箱拒（P0-5），用户侧也没有“放行 safety_blocked”的入口。
9. **新增 P1-7：bash 对「带引号的可执行文件路径」基命令提取缺陷（增量三）**：seq 4301
   `"D:\Python\Python313\python.exe" -X utf8 -c "…"` 被 `safety_blocked` 报
   `命令 "python.exe"" 不在允许列表中`。根因 `deriveBaseCommand` 用 `split(/\s+/)[0]` 取首词后
   仅去路径前缀/尾部 `[;&|<>]`，未剥离外层引号 ⇒ 引号残留导致白名单误拒（同命令加 `cd &&` 前缀时
   seq 4304/4310/4316 均正常执行，说明是解析分叉而非命令非法）。同时回执仍给 HTTP 替代写法（P2-4 复发）。
10. **新增 P1-8：`media_delete` 路径域与审批提示/工具发现互相矛盾（增量三）**：
    - 17:53:58 模型用 `media_delete` 删工作区 `output/_analyze.py`（seq 4215，tool_search 早前把
      `media_delete` 作为「delete file remove 删除文件」首条返回）。
    - 17:53:58 审批卡提示「本会话可访问根：`E:\...\PY_APP`；若你使用的是真实项目路径，请改用这些根内的路径」
      （seq 4217），用户 18:10:22 批准；18:11:22 真正执行却被 `MediaPathGuard` 拒绝：
      `路径不在允许的目录范围内 … 允许目录: ~/.pyapp/media、~/.pyapp/output、~/.pyapp/attachments`（seq 4252）。
    - 审批白等 16 分钟且批准后执行必败（违反 `INV-EC-A2`）；根因是通用 `workspaceRootsHint` 把会话工作区根
      拼到任何带路径参数工具的 ask 文案上，而 `media_delete` 的 `resolveSafePath` 只认受管目录；
      `MediaDeleteTool` 别名 `file_delete` / searchTips 又让它被当作通用删除工具发现，且未注册发卡前预检
      （`getApprovalPreview` 目前仅 bash 注册）。
11. **P2-5：脚本级大量失败仍被工具结果标 `[OK]`（增量三复发）**：18:13:14 模型运行 `_do_cleanup.py`
    （seq 4316），输出 `DELETED: 0 / ALREADY_GONE: 4 / FAILED: 55`（55 个目标均 `PermissionError [WinError 5]`），
    因脚本捕获异常退出码 0，bash 结果仍为 `[OK]`（seq 4318）；模型与用户只能从长 stdout 自读失败。
    该次写失败本身属 P0-5（修复前运行实例），但「失败数量未进入结构化结果」是独立可观测性缺口。
12. **新增 P0-6：审批卡 TTL 过期后挂起轮与调用未收口（增量四）**：18:44:19 `inboxApproval` 对
    inbox `42702cbe` 记 `pending→expired (inbox_expired_ttl)`（seq 4337），`session.json` 回写
    `status=active` + `approvalExpiredAt/approvalExpiredInboxId`，但 **events.jsonl 无 `sessionState`
    回退事件、无 `session/suspension` 结案事件、turn 16 仍无 `turn/end`、callSeq 4326 仍只有
    `awaiting_approval` 占位结果**；下次用户发消息将在 turn 16 未闭合之上再开新 turn（P0-1 同族，
    当前 `{4,16}` 中 16 将变永久悬空），且事件回放无法重建「审批已过期」的终态（`INV-EC-O4/O6`）。

---

## 1. 会话事实快照

### 1.1 规模（基线 seq 3362 → 增量 seq 3536 / 17:48:28；日志聚合截至 17:49）

| 指标 | 基线（seq 3362） | 增量（seq 3536） | 来源 |
|---|---|---|---|
| 事件 | 3,362 | **3,536**（17:49:02 复查已到 3,705） | `events.jsonl` |
| 消息投影 | 243 | 约 395（17:49 复查 395–454，受压缩投影重写影响） | `messages.jsonl` |
| user 消息 / turn | 13 / `turn/start` 12、`turn/end` 10 | **15 / `turn/start` 14、`turn/end` 12** | `events.jsonl` |
| 工具调用 / 结果 / 失败 | 653 / 665 / 89 | **676 / 688 / 92** | `events.jsonl` |
| 失败归因 | tool_error 30、safety_blocked 20、env_unavailable 15、not_found 12、sandbox_write_denied 10、无 2 | tool_error 30、safety_blocked 21、env_unavailable 16、not_found 12、sandbox_write_denied **11**、无 2 | `events.jsonl` |
| 工具分布（前 10） | bash 233、file_read 116、file_write 75、grep 74、glob 38、powershell 34… | bash 243、file_read 116、file_write 78、grep 75、glob 42、powershell 37、doc_inspect 15、skill 14、file_edit 13、session_lookup 10 | `events.jsonl` |
| 重复同参调用 | 51 组（640 次调用时点） | **57 组 / 676 次调用；重复 result 同 `callSeq` 13 组** | `events.jsonl` |
| 挂起/续跑 | suspended 14 / resumed 13 | **suspended 16 / resumed 15** | `events.jsonl` |
| 请求边界 | start 385（chat 315 / compaction 70）、end 314 | start 412（chat 329 / **compaction 83**）、end **329**；compaction 全部缺 end | `events.jsonl` |
| 用量统计 | 572 条 / 21,818,216 tokens | **618 条 / 22,865,447 tokens**（in 22,542,127 / out 323,320），单次最高 89,749 | `events.jsonl` |
| `session.json` 元数据 | totalMessages 404、messageCount 14、roundCount 4、roundCounter 299、totalTokens 13,754,731、totalCost 6.837344 | **totalMessages 389、messageCount 25、roundCount 7、roundCounter 381、totalTokens 14,708,207、totalCost 7.342108**、lastActivity 17:48:54、crashRecovery=resumed | `session.json` |
| 压缩 applied（日志） | 157（T1 132 / T2 9 / T3 16），<5% 95 次，Tier3 673,252ms | **164（T1 135 / T2 11 / T3 18），<5% 97 次，Tier3 793,293ms**，中位数 3% | `app.log` |
| 压缩告警（日志） | low_retention 16、still_over_budget 10、token_estimate_mismatch 10、rejected_no_reduction 8、already_in_progress 11、tier3 超时 7、bg_skip 4 | **low_retention 18、still_over_budget 14、token_estimate_mismatch 13、rejected_no_reduction 9、already_in_progress 14、tier3 超时 9、bg_skip 6、bg_retry_cas 5** | `app.log` |
| `context/compaction` 事件 | truncated 4 / failed 3 / done 3 | **truncated 6（累计丢弃空 assistant 33 条）/ failed 3 / done 4（其中 2 条 summary 为空串：seq 2277、3502）** | `events.jsonl` |
| 会话标题 / 时间 | 「管理体系文章压缩建议」，16:06:53 起 | 截至增量快照 turn 14（17:48:22 起）在途 | `session.json` |

### 1.2 回合表（含重叠与终态）

| turn | start（seq / 时间） | end（seq / 时间） | finishReason / terminationReason | 备注 |
|---|---|---|---|---|
| 1 | 6 / 16:07:43 | 55 / 16:08:32 | tool_use / completed | |
| 2 | 63 / 16:16:39 | 120 / 16:17:00 | tool_use / completed | |
| 3 | 128 / 16:18:35 | 284 / 16:21:15 | stop / `no_progress` | |
| **4** | 319 / 16:21:36 | **无** | — | seq 510 挂起（`awaiting_approval`，`suspendedAtCallSeq=491`）；用户「继续」后未续跑未关闭 |
| 5 | 547 / 16:23:16 | 1619 / 16:40:48 | error / `circuit_breaker` | turn 4 未闭合时启动；end 晚于 turn 6/7/8 |
| 6 | 846 / 16:27:48 | 1307 / 16:32:06 | error / `circuit_breaker` | 与 turn 4、5 重叠 |
| 7 | 1400 / 16:37:00 | 1524 / 16:38:07 | error / `circuit_breaker` | 与 turn 4、5 重叠 |
| 8 | 1537 / 16:38:12 | 1553 / 16:38:24 | stop / completed | 与 turn 4、5 重叠 |
| 9 | 1629 / 16:51:58 | 2272 / 17:01:08 | stop / completed | 与 turn 4 重叠 |
| 10 | 2282 / 17:04:59 | 2784 / 17:12:00 | stop / `environment_blocked` | 与 turn 4 重叠 |
| 11 | 2813 / 17:13:07 | 3260 / 17:39:54 | stop / completed | 与 turn 4 重叠；内含 600s 提问超时 |
| 12 | 3270 / 17:43:57 | 3497 / 17:47:46 | stop / completed | 17:45:01 挂起等待审批（inbox `543244a2`）；17:45:02 用户「继续」后未接管；17:47:16 因 turn 13 的审批被以「接管挂起中的回合 turn 12」续跑 |
| 13 | 3382 / 17:45:04 | 3466 / 17:46:02 | stop / completed | 在 turn 12 未闭合时启动；17:45:51 挂起等待审批（inbox `18b229fa`）；17:45:52 在自身审批仍 pending 时被自动续跑并收口；turn 12 的 tool 结果落入本回合 |
| 14 | 3507 / 17:48:22 | 增量快照时在途 | — | 用户「还有需要进一步执行的吗？」（seq 3500）；启动前 seq 3502 `done` 摘要为空串、seq 3503 清洗丢弃 10 条空 assistant |

重叠启动共 10 次：`(547,5,[4])`、`(846,6,[4,5])`、`(1400,7,[4,5])`、`(1537,8,[4,5])`、
`(1629,9,[4])`、`(2282,10,[4])`、`(2813,11,[4])`、`(3270,12,[4])`、`(3382,13,[4,12])`、`(3507,14,[4])`。
未闭合集合：基线为 `{4}`；增量快照为 `{4, 14}`（14 为在途轮，turn 4 永久悬空）。
用户消息大量是「继续 / 请继续」（seq 314/541/838/1391/1396/1527/2275/2806/3263/3374）。

### 1.3 压缩与摘要

| 指标 | 基线（seq 3362） | 增量（seq 3536，日志截至 17:49） |
|---|---|---|
| `compaction:applied` | 157（Tier1 132 `warn_micro` / Tier2 9 `blocking_trigger` / Tier3 16 `full_compaction`） | **164（Tier1 135 / Tier2 11 / Tier3 18）** |
| 节省率 <5% 的次数 / 中位数 | 95 / 2.6%（最大 89.5%） | **97 / 3%** |
| Tier3 耗时 | 673,252ms（全部 157 次合计 673,403ms） | **793,293ms（约 13.2 分钟）** |
| 日志告警 | `low_retention` 16、`still_over_budget_after_compaction` 10、`token_estimate_mismatch` 10、`rejected_no_reduction` 8、`already_in_progress` 11、`分层窗口压缩触发` 21、`分层窗口压缩未生效` 6、`tier3 超时但保留已完成折叠` 7、`bg_skip` 4 | **`low_retention` 18、`still_over_budget_after_compaction` 14、`token_estimate_mismatch` 13、`rejected_no_reduction` 9、`already_in_progress` 14、`分层窗口压缩触发` 23、`分层窗口压缩未生效` 7、`tier3 超时但保留已完成折叠` 9、`bg_skip` 6、`bg_retry_cas` 5、`bg_start` 16** |
| `context/compaction` 事件 | 9 条：`truncated` 5（丢弃空 assistant 1/4/9/6/3）、`failed` 3（`no_effect`：141,125 / 129,800 / 132,419 tokens）、`done` 3 | **13 条：`truncated` 6（新增 seq 3503 丢弃 **10 条**，19 → 9；累计丢弃 33）、`failed` 3、`done` 4** |
| 摘要产物 | seq 2277 `done` 的 `summary` 为**空串**；seq 2804 / 3143 为多层嵌套摘要 | 新增 seq 3502 `done`（区间 2275–2788，before 290,021 → after 136,589）**`summary` 仍为空串**；`trajectoryCompactions` 第三条 `2275–2788` 无 `summaryMessageId` |
| 摘要嵌套（`messages[0]`） | 3,182 字（`compaction-summary-1797326308850`）：4 个 `<system-info>` 完整模板 + 1 段 `[Previous conversation summary]` | 当前投影首条为 `compaction-summary-1797325980132`，**3,739 字：4 个 `<system-info>` + 3 段 `[Previous conversation summary]`**（3 段 fallback JSON 内文近乎为空） |
| 分层窗口触发样本 | `estimatedTokens=45080`、`layerWindow=45000`（超出 0.18% 即触发） | 同前；17:45:52 恢复时 `estimatedTokens=148360` 触发但被后台锁拒绝（`already_in_progress`） |
| 估算失真样本 | decision raw 138,548 vs measured 158,443，`calibratedTotal=214,614`，`estimateLowerBound=true` | **decision raw 138,337 vs measured 288,281（约 2.08×）**，`calibratedTotal=150,279/183,753`，`estimateLowerBound=true`；17:47:01 再次 138,323 vs 288,267 |
| 无效压缩样本 | `rejected_no_reduction`：before 47,746 → after 47,753；`still_over_budget`：after 58,490 vs max 45,000；`low_retention`：ratio 0（8/0） | 17:46:01/17:47:01 两次 Tier3 各 60,022ms/60,019ms，afterTokens 222,098 / 231,959（仍 >128,000），`low_retention` ratio 0.143（retained 2/14）；**`compaction:②完成` 事件 `beforeTokens=138337, afterTokens=222098, applied:true`（同事件 before < after，却报告节省 23%）**；17:45:02 sendFlow `compaction:completed savedPercent:91` 与 `ctx_done applied:false` 并存 |

### 1.4 交互提问超时（P0-3 原始证据）

- `app.log`：17:29:42 `interaction_registered`（`questionId=q_1797326982029_call_00_`，`maxWaitMs=600000`）
  → 17:39:42 `interaction_stopped{reason:'timeout', waitMs:600001}`。
- `events.jsonl`：seq 3251（17:29:42）`assistant/tool_call{name:'ask_user_question'}`；seq 3252（17:39:42）随即
  `tool/result{isError:true, failureKind:'tool_error'}`，文案为
  「交互提问未完成：当前执行路径不支持等待用户回答（_userAnswers 缺失）…」。
- `app.log`：同一轮 `roundElapsedMs=600016`、`failed=1`，随后 `reActLoop:all-tools-failed`（`consecutiveInvalidTurns=2`）。
- 全量 `events.jsonl` 中 **`assistant/question` 0 条、`assistant/status{suspension_settled}` 0 条**。

### 1.5 其他可复核事实

- 重复调用：640 次工具调用（快照更早时点）中 **51 组同参重复**，如
  `bash: dir /s /b ".../skills"` 7 次、`doc_inspect` 6 次、`file_read` 同一文件 6 次；`tool/result` 同 `callSeq` 重复 12 组。
- 日志：`bash: policy_auto_skip_ask` 218 行、`crashRecovery 会话已恢复` 11 行、`all-tools-failed` 20 行、
  `environment_blocked_steering` 16 行、`turn_blocked` 17 行、`空正文助手消息拒绝持久化` 13 行、`历史污染` 17 行、
  `tier3 超时但保留已完成折叠` 7 行。
- 计划：seq 298 创建 `plan_mxofn4a3_6032`（16:21:28），状态 `failed`（16:32:48），
  step 1/4 completed、step 2/3 `cancelled`；与会话 turn 5/6/7 的 `circuit_breaker` 时间窗重合。

### 1.6 增量跟踪：seq 3363–3536（17:44:57–17:48:28）

**（1）挂起/审批与回合错配（对应 P0-1 / P0-4）**

| 时间 | seq | 事件 |
|---|---|---|
| 17:44:59 | 3368/3369 | turn 12 调用 `powershell Remove-Item '...\output\_cleanup_drafts.py'` → `awaiting_approval`（inbox `543244a2`） |
| 17:45:01 | 3370/3371 | `session/suspension{phase:'suspended', turn:12, suspendedAtCallSeq:3368}`；`running → requires_action` |
| 17:45:02 | 3374/3375 | 用户「继续」→ `requires_action → running`（`reason:'sendMessage'`） |
| 17:45:04 | 3382 | **`turn/start{turn:13}`**（turn 12 未闭合；新重叠 #9） |
| 17:45:07 | 3397/3398 | inbox `543244a2`（turn 12 的审批）`inbox_reply: approve` |
| 17:45:51 | 3452–3455 | turn 13 调用 `powershell Remove-Item "...压缩稿.docx"` → `awaiting_approval`（inbox `18b229fa`）；`session/suspension{suspended, turn:13}`；状态 `running → idle`（`sendMessage完成`） |
| 17:45:52 | 3458/3459 | 状态 `idle → running`（`续跑前归一`）；**`session/suspension{resumed, turn:13}`** — 此时 inbox `18b229fa` 仍为 pending（日志 `resolvedCount` 仍 15）；日志：`resumeStream ... replayedAwaitingApproval: 1`、`接管挂起中的回合 turn 13`、`审批后自动续跑已启动` |
| 17:45:59 | 3460 | **callSeq 3368（turn 12 的工具调用）的结果** `[FAILED:sandbox_write_denied]` 落入 turn 13 的恢复执行序列 |
| 17:46:02 | 3466/3467 | **`turn/end{turn:13, completed}`**；随后 assistant 交付结论文本（时间戳 17:45:52，seq 3467） |
| 17:47:16 | 3480/3481 | inbox `18b229fa`（turn 13 的审批）`inbox_reply: approve`；日志 `replayedAwaitingApproval: 0`、**`接管挂起中的回合 turn 12`** |
| 17:47:18–17:47:46 | 3486–3498 | turn 12 续跑：再次尝试 `bash python output\_cleanup_drafts.py`（仍 `MKDIR_FAIL/DELETE_FAIL/MOVE_FAIL`，但工具结果 `[OK]`），完成验收后 `turn/end{turn:12, completed}` |

- 审批与回合错配的直接后果：**callSeq 3452（turn 13 的待审批调用）在批准后没有任何最终 `tool/result`**（只有 seq 3453 的 awaiting_approval 占位结果）；turn 13 在自身审批未批准前即续跑并结束；turn 12 的调用结果混入 turn 13。
- 16 次 `suspended` / 15 次 `resumed`；日志 `crashRecovery 会话已恢复` 12 次（17:45:52 前再次出现），说明恢复链路参与了这次错配。

**（2）压缩与摘要（对应 P1-1 / P1-2）**

- 17:45:01 后台压缩启动（`messageCount=420, estimatedTokens=288,281`，`model=deepseek-v4-flash`，摘要模型 `Qwen/Qwen3-VL-8B-Instruct`）。
  17:45:02 发送路径压缩 `ctx_start` 176,314 → 被后台锁拒绝（`already_in_progress`）→ 仍记录 `compaction:completed savedPercent:91` 与 `ctx_done applied:false`（自相矛盾）。
- 17:46:01 第一次 Tier3 超时（60,022ms）：`afterTokens=222,098`（>128,000）、`token_estimate_mismatch`（138,337 vs 288,281）、`still_over_budget_after_compaction`、`low_retention ratio=0.143`；随后 `bg_retry_cas`（`fingerprint-changed`, attempt 1）立即重跑。
- 17:46:10–17:46:52 期间持续产生 `request/start{reason:'compaction', model:'Qwen/Qwen3-VL-8B-Instruct'}`（seq 3470/3472/3474/3476/3478），全部无 `request/end`。
- 17:47:01 第二次 Tier3 超时（60,019ms）：`afterTokens=231,959`、`bg_skip{reason:'count-changed', attempts:2}`。
- 17:48:21 turn 14 启动前：seq 3502 `context/compaction{phase:'done', compactedRange:2275–2788, summary:'', beforeTokens:290021, afterTokens:136589}`；seq 3503 `truncated{history_sanitize, droppedMessages:10, 19→9}`。
- `messages.jsonl` 摘要结构：当前投影首条 `compaction-summary-1797325980132`（3,739 字）含 **4×`<system-info>` + 3×`[Previous conversation summary]`**；早先观测的 `compaction-summary-1797326308850`（3,182 字）为 4×`<system-info>` + 1×fallback。二者均存在多模板/重复标题污染。

**（3）沙箱写与工具回执（对应 P0-5 / P2-4）**

- 17:45:34/17:45:46 `python ..._cleanup_bad_drafts.py`、`python output\_cleanup_drafts.py` 删除工作区 `output/` 文件均 `PermissionError [WinError 5] 拒绝访问`；因脚本吞异常退出码 0，工具结果仍为 `[OK]`（seq 3441、3487）。
- 17:45:59 已批准的 `Remove-Item output\_cleanup_drafts.py` 仍 `sandbox_write_denied`（seq 3460）；17:47:25 同路径脚本删除仍 `WinError 5`。
- 17:47:42 `bash attrib ...` 被 `safety_blocked`（seq 3495），回执的「可照抄替代写法」为 HTTP（`web_fetch` / `http_probe`），与 `attrib` 无关。

**（4）会话仍在运行**

- 17:48:21 用户发「还有需要进一步执行的吗？」（seq 3500），17:48:22 `turn/start{turn:14}`；截至 17:48:28（seq 3536）turn 14 在途（已发起 `skill list`、`glob`、`bash dir`、`grep reloadUserSkills` 等）。
- 落盘前最后一次复查（17:51:15）：事件已到 **seq 4028**，`turn/start` 15 / `turn/end` 13（turn 14 已收口并开启新回合），
  `messages.jsonl` 在压缩投影重写时于 395–454 间波动，说明增量观察仍在继续；如需最终数字应重新截尾统计。

### 1.7 增量二跟踪：seq 3537–4101（17:48:28–17:52:14，用户报告的 `try` 拦截）

**（1）回合与用户消息**

| 时间 / seq | 事件 |
|---|---|
| 17:50:13 / 3942 | `turn/end{turn:14, completed}` |
| 17:50:24 / 3947 | 用户「请清理」；17:50:25 `turn/start{turn:15}`（seq 3956），此时 turn 4 仍未闭合（重叠 #11） |
| 17:51:38 / 4067 | `turn/end{turn:15, finishReason:'stop', terminationReason:'environment_blocked'}`；状态 `running→idle`（本轮暂停） |
| 17:52:09 / 4073 | 用户「请继续」（`replyToId` 指向 turn 15 的 assistant 消息） |
| 17:52:11 / 4080 | `turn/start{turn:16}`（仍在 turn 4 未闭合时启动，重叠 #12）；截至 cutoff seq 4101 在途 |

- 快照（seq ≤ 4101）：16 个 `turn/start` / 14 个 `turn/end`，**12 次重叠启动**，未闭合 `{4, 16}`。

**（2）turn 15 被 `environment_blocked` 收口的完整链路（用户看到的那条消息）**

| seq / 时间 | 调用 / 结果 |
|---|---|
| 3986 17:50:47 | `powershell`：`$p = @(...); foreach ($f in $p) { try { Remove-Item … } catch { "FAILED: …" } }` → `[OK]`，输出 3 个目标均 `Access to the path … is denied.`（已执行但无法删除） |
| 4003/4004 17:50:56 | `bash del /f /q "...压缩稿.docx"` → `[FAILED:safety_blocked]`「命令 \"del\" 不在允许列表中」，替代写法却是 HTTP（`web_fetch`/`http_probe`）；steering 注入（第 1 次） |
| 4012/4013 17:50:58 | `powershell`：`$t="...\output\del_test.txt"; try { "x" \| Out-File …; Remove-Item … } catch { … }` → `[OK]`，`FAILED: Access to the path … is denied.` |
| 4022/4026 17:51:08 | 同类 `try` 写删 `01_work\_del_probe.txt` → `[OK]`，`FAILED: … denied`；并行 `tool_search "delete file remove"`（seq 4023）只返回 `media_delete/file_convert/knowledge_delete/...`，无工作区删除工具 |
| 4034/4036 17:51:16 | `powershell whoami; Get-Acl …` → `[FAILED:safety_blocked]`「命令「whoami」不在允许列表」；并行 TEMP 探针（4035/4037）`[OK]`（TEMP 写删成功） |
| 4046/4049 17:51:25 | `powershell` 写删 `C:\Users\csdnc\.pyapp\skills\...\_probe_w.txt` → `[OK]`，`FAILED: … denied` |
| **4056/4057 17:51:34** | `powershell python -c "import os; p=r'...01_work\_probe_py.txt'; open(p,'w').write('x'); os.remove(p); print('PY WRITE+DELETE OK')"` → **`[FAILED:safety_blocked]`**：`检测到方法调用「.write(…)」不在只读白名单…`；steering 注入；`turn_blocked` 记 `consecutiveBlockedTurns=1` |
| **4065/4066 17:51:36** | `powershell $src="...压缩稿.docx"; $dst=Join-Path $env:TEMP "liri_trash_probe.docx"; try { Move-Item … } catch { "MOVE FAILED: …" }` → **`[FAILED:safety_blocked]`**：`控制流「try」不在支持范围（安全门只判定单条命令）…｜等价单条写法：去掉 try/catch 直接执行单条命令——失败时工具会原样返回错误文本供你处理…`；`turn_blocked` 记 `consecutiveBlockedTurns=2`；16ms 后 `reActLoop:environment_blocked triggered` |
| 4067 17:51:38 | `turn/end{turn:15, terminationReason:'environment_blocked'}`；日志 `chatStream:完成` `contentLength:230`，即前端那条「本轮无法继续…」（`_formatEnvironmentBlocked` 产出） |
| 4073 17:52:09 | 用户只能手动「请继续」→ 开启 turn 16（seq 4079/4080；`request/start` 17:52:09；内部又触发一次压缩失败 + 清洗丢弃 4 条空 assistant，seq 4075/4076） |

- 用户消息文本「本轮无法继续…」在 `events.jsonl` 中 **0 条**（只在 `messages.jsonl` / `session.json` 投影可见，`app.log` 也无），
  回放 `events.jsonl` 无法直接重建这条终态文案（`INV-EC-O4` 缺口，见 P1-6 补充项）。

**（3）增量二计数（seq ≤ 4101）**

| 指标 | 增量一（seq 3536） | 增量二（seq 4101） |
|---|---|---|
| user / turn | 15 / 14 start、12 end | **17 / 16 start、14 end**（新增 user「请清理」「请继续」） |
| 请求边界 | start 412（chat 329 / compaction 83），end 329 | **start 484（chat 390 / compaction 94），end 390**；缺 end 94 全为 compaction |
| 工具调用 / 结果 / 失败 | 676 / 688 / 92 | **760 / 771 / 101**（failureKind：tool_error 30、**safety_blocked 26**、env_unavailable 17、not_found 15、sandbox_write_denied 11、无 2） |
| `context/compaction` 事件 | truncated 6 / failed 3 / done 4 | **truncated 8 / failed 5 / done 4**；新增 seq 3949 / 4075 两次 `failed{no_effect}`（before 130,680 / 128,171）、seq 3950 / 4076 两次 `truncated` 各丢弃 4 条空 assistant（累计丢弃 **41** 条） |
| 日志聚合（17:53 复查） | applied 164 / <5% 97 / Tier3 793s / 超时 9 | **applied 184（T1 153/T2 11/T3 20）/ <5% 112 / 中位 2.9% / Tier3 913,318ms（约 15.2 分钟）/ 超时 11**；`token_estimate_mismatch` 15、`low_retention` 20、`still_over_budget` 14、`already_in_progress` 20、`bg_retry_cas` 6、`bg_skip` 8、`空正文拒绝持久化` 16、`历史污染` 24 |

### 1.8 增量三跟踪：seq 4102–4330（17:52:14–18:13:27，会话停在等待审批）

> **口径说明**：本段事件发生于 P1-6 / P0-5 源码修复提交（提交时间晚于 18:13）之前，来自**未重启的旧运行实例**；
> 其中工作区删除仍 `WinError 5` 属 P0-5 修复前的已知复现，不作为修复失败证据。其余为新增问题。

**（1）关键时间线**

| 时间 / seq | 事件 |
|---|---|
| 17:52:09–17:53:27 | 用户「请继续」（seq 4073）→ turn 16 在 turn 4 仍悬空时启动（seq 4080）；模型继续清理任务，整理待清理清单（grep `_*` 于 output/01_work） |
| 17:53:40–17:53:51 | `Remove-Item output\_analyze.py`（seq 4200）→ `awaiting_approval`（inbox `2ee6b490`）→ 17:53:44 用户批准 → 17:53:51 执行结果 `[FAILED:sandbox_write_denied]`（seq 4211，P0-5 修复前） |
| 17:53:58–17:54:05 | 模型改用 `media_delete{filePath: output\_analyze.py}`（seq 4215，别名 `file_delete`）→ `awaiting_approval`（inbox `2b643b15`，提示含「本会话可访问根：`E:\...\PY_APP`」）；17:54:05 `session/suspension{suspended, turn:16, suspendedAtCallSeq:4215}`，状态 `requires_action` |
| 18:08:19 | `context/compaction{phase:'done', compactedRange:769–3261}` 再次产出嵌套摘要（seq 4237/4238：`<system-info>` + `[Previous conversation summary]`，P1-2 复发） |
| 18:10:22 | 用户批准 inbox `2b643b15` → `session/suspension{resumed, turn:16}`（等待约 16 分 17 秒） |
| 18:11:22 | `media_delete` 执行（callSeq 4215）→ `[FAILED:tool_error] 路径不在允许的目录范围内 … 允许目录: ~/.pyapp/media、output、attachments`（seq 4252）；17:53 的审批白等 |
| 18:12:42–18:12:49 | bash `cd /d "…\output" && "D:\Python\Python313\python.exe" -X utf8 -c "…zipfile…"`（seq 4298）因 Python 自身 `BadZipFile` 非零退出，工具结果 `[FAILED:tool_error]` 并给出 `&&` 链提示（seq 4299，分类合理、但连续两次尝试均失败）；改写的第二条 `"D:\Python\Python313\python.exe" -X utf8 -c "…"`（seq 4301）被 `safety_blocked`：`命令 "python.exe"" 不在允许列表中`（seq 4302，**P1-7**） |
| 18:12:53–18:13:11 | 模型绕开引号写法：`cd /d "…" && "<python>" -X utf8 01_work\_cleanup_check.py` 正常（seq 4310/4311）；`file_read delivery-summary.md` |
| 18:13:14–18:13:20 | 模型运行 `_do_cleanup.py`（seq 4316）→ 输出 `DELETED: 0 / ALREADY_GONE: 4 / FAILED: 55`（55 条 `PermissionError [WinError 5]`），但工具结果为 `[OK]`（seq 4318，P2-5 + P0-5 修复前） |
| 18:13:27 | 模型请求 `powershell Remove-Item 01_work\_cleanup_check.py`（seq 4326）→ `awaiting_approval`（inbox `42702cbe`）；`session/suspension{suspended, turn:16}`、状态 `running → requires_action`（seq 4328–4330）——**会话至此静止，等待用户审批** |

**（2）增量三终局计数（seq ≤ 4330）**

| 指标 | 增量二（seq 4101） | 终局（seq 4330） |
|---|---|---|
| 事件 / user / turn | 4,101 / 17 / 16 start、14 end | **4,330 / 17 / 16 start、14 end**；未闭合 `{4,16}`（16 为挂起未完结轮），重叠启动 12 次 |
| 工具调用 / 结果 / 失败 | 760 / 771 / 101 | **808 / 823 / 107**（failureKind：tool_error 31、**safety_blocked 29**、env_unavailable 17、not_found 15、sandbox_write_denied 12、无 3） |
| 请求边界 | start 484（chat 390 / compaction 94），end 390 | **start 507（chat 400 / compaction 107），end 400**；缺 end 107 全为 compaction（P0-2 未修） |
| 挂起/续跑 | suspended 16 / resumed 15 | **suspended 19 / resumed 17**；终态 `requires_action`（等待 inbox `42702cbe`） |
| `context/compaction` 事件 | truncated 8 / failed 5 / done 4 | **truncated 8 / failed 5 / done 5**（18:08 新增 `done`，摘要仍含 `<system-info>` + `[Previous conversation summary]`） |
| `session.json` 元数据 | totalMessages 389… | **totalMessages 498、messageCount 39、roundCount 8、roundCounter 444、totalTokens 17,425,008、totalCost 8.531181**、lastActivity `18:13:27`、crashRecovery=resumed |
| 增量三工具分布（seq≥4102 调用） | — | powershell 14、bash 13、grep 11、file_read 7、file_write 2、media_delete 1 |
| 增量三失败（seq≥4102） | — | safety_blocked 3（icacls×2 + 引号 python）、sandbox_write_denied 1、tool_error 1（zipfile BadZipFile）、awaiting_approval 结果 2 |

### 1.9 增量四跟踪：seq 4331–4337（18:13:27–18:44:19，审批到期收口）

**（1）事件序列**

| 时间 / seq | 事件 |
|---|---|
| 18:43:23 / 4331–4336 | 后台质量评估回填 6 条 `turn/quality`（turn 1/2/3/6/7/8；turn 6 `status:error` score 0.18、turn 7 `status:error` score 0.45；**无** turn 4/5/9–16 的记录） |
| 18:44:19 / 4337 | `state/transition{machine:'inboxApproval', from:'pending', to:'expired', reason:'inbox_expired_ttl'}`，target 为 turn 16 最后一次审批 inbox `42702cbe`（18:13:27 创建，等待约 30 分 52 秒） |
| 18:44:19（日志） | `runtime:inboxApproval 审批过期：会话状态已收回 active 并登记过期标记`；广播 SSE `session:approval_expired` |
| 18:44:19（session.json） | `status: active`，`metadata.approvalExpiredAt: 1797331459467`、`metadata.approvalExpiredInboxId: 42702cbe-e0e8-4287-b90f-5ff644b7d79d`、`updatedAt: 1797329629923` |

**（2）缺口（P0-6）**

- `events.jsonl` 中**没有** `sessionState` 的 `requires_action → active/idle` 迁移事件（只有 `inboxApproval` 过期）；
  与日志「会话状态已收回 active」只在内存/持久化层发生，事件溯源看不到（`INV-EC-O4`）。
- `session/suspension` 仅 19 suspended / 17 resumed，**没有** turn 16 的结案/放弃事件；turn 16 仍无 `turn/end`。
- 被挂起的调用 `callSeq 4326`（`powershell Remove-Item 01_work\_cleanup_check.py`）只有 seq 4327 的
  `awaiting_approval` 占位结果，过期后没有最终 `tool/result`（`INV-EC-O6` 缺口）；
  `markToolCallDenied` 只写权限缓存，不产生事件。
- `turn/quality` 回填只覆盖 6 个 turn（1/2/3/6/7/8），与 16 个 turn 不一致（补评分范围待核对，非本次主问题）。

**（3）代码定位**

- [`inboxApproval.ts:1173-1250`](../../packages/service/src/runtime/inboxApproval.ts#L1173-L1250)
  `convergeSessionAfterApprovalExpiry`：只做 `markToolCallDenied` + 内存生命周期事件 `session:approval_expired`
  + 把持久化会话改为 `active` 并写 `approvalExpiredAt`；**未写事件日志的会话状态迁移、未结案挂起轮、
  未为待审批调用落最终结果**。
- 终局计数（seq ≤ 4337）：events 4,337；turn `start` 16 / `end` 14，未闭合 `{4,16}`；
  `session/suspension` suspended 19 / resumed 17；请求 start 507（chat 400 / compaction 107）、end 400。

### 1.10 全量复核补遗（2026-12-15 19:05，事件流无新增）

> 复核口径：`events.jsonl`（seq ≤ 4337）、`messages.jsonl`（395 条）、`memory.md`、`session.json`、`inbox_items`（只读 DB）。

**（1）历史孤儿 `awaiting_approval` 占位：4 条，均无最终 `tool/result`**

| callSeq | 时间 | 工具 | 所属 turn | inbox 状态（DB） | 证据 |
|---:|---|---|---:|---|---|
| 491 | 16:22:43 | `file_convert` | 4 | `replied`（`019a0686`，已批准） | seq 492 仅 `awaiting_approval` 占位；无最终结果 |
| 1386 | 16:36:56 | `powershell` | 6 | `replied`（`e13b4a2c`，已批准） | seq 1387 仅占位；turn 6 以 `circuit_breaker` 收尾 |
| 3452 | 17:45:51 | `powershell` | 13 | `replied`（`18b229fa`，已批准） | seq 3453 仅占位；turn 13 由接管续跑结束，批准后调用未落结果 |
| 4326 | 18:13:27 | `powershell` | 16 | `expired`（`42702cbe`，TTL） | seq 4327 仅占位；turn 16 未闭合（P0-6） |

- `tool/result` 823 条中 808 个调用**均至少有占位结果**（无结果缺失），但上述 4 条只有 `awaiting_approval` 占位 ⇒
  对 `INV-EC-O6` 而言仍属“无最终结局”。
- 前 3 条 inbox 状态为 `replied`（用户已批准）却从未执行/收口：这是 **P0-4 审批—回合错配**的跨轮证据，
  说明缺陷不止发生在单次 turn 12/13 切换，而是**历史多轮普遍**；P0-6 只覆盖“未来过期”，**无法回收**这 3 条
  已批准未续跑调用与 turn 4/16 的悬空状态。
- `tool/result` 同 `(callSeq, toolCallId)` 重复组 15 组（较增量二 12 组继续增加）。

**（2）`memory.md` 摘要模板污染 + 计数头为 0**

- `memory.md`（6,829 字符，更新于 18:08:19）第 107 行起「## 会话摘要」内直接嵌入了完整
  `<system-info>…## 任务概览…` 模板（P1-2 的摘要嵌套污染已扩散到长期记忆文件，不止 `messages.jsonl`）。
- 代码定位：[`SessionMemoryManager.ts:214-233`](../../app/src/chat/services/SessionMemoryManager.ts#L214-L233)
  `rollupSummary` 直接 `【会话阶段摘要】${summary.slice(0, 1000)}` 追加进 memory.md，未做模板清洗/字段规整；
  上游把带 `<system-info>` 包装的压缩摘要原样传入。
- 同文件头：`processedTokens: 0 | processedToolCalls: 0 | lastPromptTokens: 18115`，但正文持续累积了 48 条讨论要点
  ⇒ 累计计数头疑似未随写入同步/被重置（待核对 `saveProgress`/`appendToMemory` 写回路径，见 P2-6）。

**（3）存储投影尾巴仍停在等待审批**

- `messages.jsonl` 末条为 `assistant`（`finishReason:'awaiting_approval'`，57 字占位提示）与 `tool` 的
  `awaiting_approval` 结果（seq 4327）；审批过期后该存储投影未追加新消息/收口文案；
  读取路径的陈旧标记清理（`sessionMessagesRead.ts:57,766-788`）只在读取时生效，事件日志回放侧需依赖 P0-6 收口。

---

## 2. 问题 → 根因映射（总表）

| 编号 | 症状（会话表现） | 违反契约 / 领域 | 根因（代码层） | 优先级 |
|---|---|---|---|---|
| P0-1 | 挂起轮下用户文本另起新 turn；turn 4 永久未闭合；基线 7 次重叠 → 增量 **10 次重叠**，turn 12/13 结束顺序倒置 | `INV-EC-C1` / `INV-EC-C3` | `startStreamTurn` 只做 `max+1`，不识别/接管/关闭挂起轮；仅审批续跑路径有接管逻辑 | **P0** |
| P0-4 | 审批续跑与挂起回合错配：turn 12 审批 → 恢复 turn 13；turn 13 审批 → 恢复 turn 12；**全量复核：3 条已批准（replied）调用（callSeq 491 file_convert/turn4、1386 powershell/turn6、3452 powershell/turn13）仅剩 `awaiting_approval` 占位、无最终 `tool/result`，均未执行/未收口** | `INV-EC-C3` / `INV-EC-A2` / `INV-EC-O6` | 审批卡/挂起记录与回合无稳定绑定（`findSuspendedTurn` 取单一挂起轮；恢复只看「最新挂起」而非 approval 的 `(turn, toolCallId)`）；crashRecovery 重放再叠加；**历史孤儿占位缺少启动/加载期收割器**（P0-6 只处理未来过期） | **P0** |
| P0-2 | compaction 70 → **83 条** `request/start` 全缺 `request/end` | `INV-EC-O6` | `CompactionRequestReporter` 只有 `start/finish`；`hostWiring` 的 `finish` 只写 `metric/timing`，未写 `request/end{outcome}` | **P0** |
| P0-3 | 提问超时后仍执行工具，报「执行路径不支持等待」；提问/结算事件 0 条 | `INV-EC-O2` / 挂起投影事实源 | 超时返回 `undefined` 后循环继续执行工具；工具错误文案混淆原因；事件落盘缺口（`undefined` 字段被整条拒写 / 写入结果被吞） | **P0** |
| P0-5（原 P1-4） | 工作区脚本写/删被拒（`sandbox_write_denied` 10 → **11**）；**已批准命令仍被拒**（callSeq 3368）；脚本失败仍显示 `[OK]` | `INV-EC-A2` / 工具写边界一致性 | Windows Low IL 只授权 `cwd` 本体 + 受管目录 + **命令行字面路径**推导的既有子目录；脚本内路径不可见；`cd /d` 不改授权；批准与沙箱授权未联动 | **P0** |
| P0-6 | 审批卡 TTL 过期（seq 4337 `inbox_expired_ttl`）后：会话持久化 status 变 `active`，但事件流无 sessionState 迁移、无 suspension 结案、turn 16 仍无 `turn/end`、callSeq 4326 无最终 tool/result | `INV-EC-O4` / `INV-EC-O6` / `INV-EC-C3` | `convergeSessionAfterApprovalExpiry` 只做 markToolCallDenied + 内存生命周期事件 + 会话表回写，不写事件日志状态迁移、不结案挂起轮/调用；与 P0-1 同源 | **P0** |
| P1-1 | 压缩抖动失真（applied 157 → **164**、节省率 <5% 95 → **97 次**）、Tier3 11.2 → **13.2 分钟**、`②完成` 同事件 before<after、估算口径不一致 | `INV-EC-B2` / `INV-EC-B4` | 分层窗口超 0.18% 即触发；估算下界直接参与 Tier 决策；缺少按收益/冷却的收敛；`②完成` 日志混用 decision raw 与 measured；后台 Tier3 锁阻塞同步压缩 | **P1** |
| P1-2 | 单条摘要含 4 个 `<system-info>` + 1→**3** 段 fallback JSON；done 事件 summary 空串（新增 seq 3502）；**全量复核：`memory.md` 第 107 行起「会话摘要」同样嵌入完整 `<system-info>` 模板**（`rollupSummary` 直拼原始 summary） | 上下文质量 / 摘要可读性 | `_foldBatchSummary` 逐批返回完整模板；`runFullCompaction` 直接 `folded.join('\n\n')`；fallback 接受空 JSON；重压缩未剥离旧摘要模板；`SessionMemoryManager.rollupSummary` 未清洗摘要即上卷长期记忆 | **P1** |
| P1-3 | 历史清洗 5 → **8 次**，累计丢弃空 assistant 23 → **41** 条；新增两次各 4 条（seq 3950/4076）；空正文拒绝落盘 13 → **16** 次 | `INV-EC-B3` | 空 assistant 先生成/入内存历史，落盘时才拒；每轮发送前再清洗 | **P1** |
| P1-6 | 用户报告的「本轮无法继续…powershell → safety_blocked：控制流 try…」：turn 15 清理任务两轮连续被拦后 `environment_blocked`；`python -c "...write(...)"` 被 PowerShell 方法白名单误杀；同形 `try` 前 5 次放行、第 6 次拒绝 | `INV-EC-A4` / 安全门口径一致性 | `findDisallowedMethodCall` 扫引号内 Python 代码；`splitPowerShellStatements` 按 `;` 拆块并把 `try` 判控制流；`evaluatePowerShellSecurity` 在分析器 `ask` 处提前返回，`sandbox_covers_approval` 跳过 ask 时白名单未求值；拦截提示与终态文案无可行路径 | **P1** |
| P1-7 | bash 命令以带引号的可执行文件路径开头（`"D:\...\python.exe" -X utf8 -c "…"`）被 `safety_blocked` 报 `命令 "python.exe"" 不在允许列表中`；同命令加 `cd &&` 前缀即可执行 | `INV-EC-A4` / 安全门口径一致性 | `deriveBaseCommand` 用 `split(/\s+/)[0]` 取首词且未剥离外层引号 ⇒ 路径前缀剥离后残留尾引号 → 基名不在白名单；拦截提示仍为 HTTP 模板（P2-4） | **P1** |
| P1-8 | `media_delete` 审批卡提示「本会话可访问根：`E:\...\PY_APP`」，用户批准后执行却被 `MediaPathGuard` 拒绝（只允许 `~/.pyapp/media/output/attachments`）；`tool_search` 还把它当通用删除工具返回 | `INV-EC-A2`（批准即等价可执行）/ A4 | `ToolExecutionService._workspaceRootsHint` 对任何带路径参数工具都拼会话工作区根，未按工具路径域过滤；`MediaDeleteTool` 别名 `file_delete` 且未注册发卡前预检（`getApprovalPreview` 仅 bash） | **P1** |
| P2-1 | 重复同参调用 51 → **57 组**；3 个 turn `circuit_breaker`、1 个 `environment_blocked`；`env_unavailable` 16 | 效率 / 熔断质量 | 探针结果不保留、去重短路语义不清晰、环境阻塞归因与 steering 未收敛 | **P2** |
| P2-2 | 元数据与事件口径不一致（totalMessages 404→389、messageCount 14→25、roundCount 4→7；事件/投影数量对不上） | 可观测一致性 | 统计口径分散在 `session.json` 与 `metric/timing`，无对账 | **P2** |
| P2-3 | 计划 `plan_mxofn4a3_6032` 失败、步骤 cancelled，主会话继续用新回合推进 | 计划/回合状态一致性 | 计划与回合并行且失败原因未回流会话（与 P0-1 同源，需单独确认） | **P2** |
| P2-4 | `attrib` 被 `safety_blocked`，替代写法却提示 HTTP（`web_fetch`/`http_probe`）；增量三 `icacls`（seq 4170/4171）与引号 python（seq 4302）再次出现 | `INV-EC-A4` 拦截可行动 | 安全拦截回执的“可照抄替代写法”按通用模板生成，未按被拦命令的语义匹配 | **P2** |
| P2-5 | 清理脚本输出 `DELETED: 0 / ALREADY_GONE: 4 / FAILED: 55` 但 bash 结果仍 `[OK]`（seq 4318） | 可观测性 / `INV-EC-O2` | 脚本捕获异常退出码 0；工具结果只按退出码与编码完整性分类，不感知脚本级失败计数 | **P2** |
| P2-6 | `memory.md` 头 `processedTokens: 0 / processedToolCalls: 0`，但正文已累积 48 条讨论要点（更新 18:08） | 记忆可观测性（待核对） | 疑似 `rollupSummary`/降级追写只改正文、未同步累计计数头，或计数随重启重置；需核对 `saveProgress` / `appendToMemory` 写回路径 | **P2** |

---

## 3. 根因详述与修复方案

### P0-1（EC-C1/C3）挂起回合与新输入的回合所有权冲突

**现象与证据**

- turn 4 在 seq 510 挂起（`phase:'suspended', turn:4, terminationReason:'awaiting_approval', suspendedAtCallSeq:491`），
  状态机 `running → requires_action`（seq 511）；审批卡已被处理（seq 518/519 `inbox_reply`），但会话未走续跑。
- 用户 seq 541「继续」，状态机 `requires_action → running`（seq 542，`processUserInput`），
  seq 547 直接写入 `turn/start{turn:5}`。turn 4 此后再无 `turn/end`。
- 后续每次用户输入（seq 838/1391/1396/1527/1628…）都在未闭合 turn 之上再开新 turn；审批续跑路径
  （seq 1619 前后）有时将 turn 5 收口，但 turn 4 始终悬空。
- **增量复现（17:45:01–17:45:04）**：turn 12 挂起等待审批（seq 3370），用户 17:45:02 发「继续」（seq 3374），
  状态从 `requires_action` 被 `sendMessage` 切到 `running`，17:45:04 直接 `turn/start{turn:13}`（seq 3382）；
  turn 13 于 17:46:02 先结束（seq 3466），turn 12 到 17:47:46 才结束（seq 3497）。user 17:48:21 的新问题
  （seq 3500）又在 turn 4 未闭合时启动 turn 14（seq 3507）。**同一根因在 3 分钟内再复现 2 次。**

**根因（代码层）**

1. [`streamMessageTurnStart.ts:46-73`](../../app/src/chat/orchestrator/streamMessageTurnStart.ts#L46-L73)：
   `startStreamTurn` 仅取 `max(persistedTurn, memTurn) + 1` 写 `turn/start`，**不读取未闭合轮/挂起态**，
   也不要求先关闭旧轮。
2. 接管挂起轮的逻辑只存在于审批/续跑路径
   [`streamResume.ts:666-707`](../../app/src/chat/manager/streamResume.ts#L666-L707)（`findSuspendedTurn` →
   `session/suspension{resumed}`、不新开 `turn/start`）。普通消息入口没有同一判定（两套入口、两套语义）。
3. [`pendingSuspensions.ts:63-127`](../../app/src/chat/services/pendingSuspensions.ts#L63-L127) 的挂起投影只看
   事件流**最后一个 `turn/start` 的尾部**；一旦后续回合覆盖尾部，旧挂起项（审批/提问）在投影里不可见，
   无法在用户新输入时被发现并结算。

**修复方案**

1. **单一回合入口判定**（对齐 `INV-EC-C1/C3`）：新增/复用一个纯判据 + 执行器，在「用户文本输入」与
   「审批/提问续跑」两条入口共用：
   - 输入到达时从事件日志读取未闭合 turn（最后一个 `turn/start` 且无同 turn `turn/end`）及挂起态；
   - 若有挂起轮：
     - 属于**续跑语义**（审批/提问答案命中挂起调用）⇒ 接管同 turn（复用 `streamResume` 现有路径）；
     - 属于**普通用户文本** ⇒ 不允许隐式新开：必须显式归类为 `steer` / `queue` / `abort` 之一。
       默认建议 `abort` 旧挂起轮并**先写结构化收口**：
       `session/suspension{phase:'abandoned', reason:'user_input'}`（或在现有 `turn/end` 上写
       `terminationReason:'superseded_by_user_input'`）+ `turn/end`，再分配新 turn；不得静默跳过收口。
   - `startStreamTurn` 增加不变量守卫：发现未闭合 turn 且未显式收口时，拒绝分配新编号或按上述策略收口
     （fail-closed，而不是 `max+1` 直接写）。
2. **读取面修正**：`pendingSuspensions` 不应只扫「最后一个 turn/start 尾部」；至少扫描所有未闭合 turn
   的尾部（或按 turn 分组后取未闭合轮），配合修复后的「不重叠」不变量作为长期保障。
3. **历史坏数据修复**：为 `EventLogRepair` 增加/确认「孤儿未闭合 turn」的对账策略（本次 turn 4 即样例），
   避免已有会话永远带着悬空 turn。
4. **回归测试**：
   - 单测：`startStreamTurn` 在存在挂起 turn 时不得返回新 `turnNo`（或必须产出收口事件）；
   - 单测：挂起态收到普通文本 → 产出 `abandoned/superseded` 结构化收口 + 新 turn；
   - 回放本会话 fixture：`turn/start` 与 `turn/end` 配对、无重叠启动、无未闭合 turn（除在途当前轮）。

---

### P0-4（EC-C3/A2）审批卡与挂起回合错配（增量新发现）

**现象与证据（seq 3368–3498，详见 §1.6）**

- turn 12 于 17:45:01 挂起（inbox `543244a2`，`suspendedAtCallSeq:3368`）；用户「继续」新开 turn 13。
- 17:45:07 `543244a2` 已批准；但 17:45:52 的恢复日志是
  `resumeStream ... replayedAwaitingApproval:1` + `接管挂起中的回合 turn 13`，即 **turn 13 抢在自身审批（`18b229fa` 仍 pending）之前被续跑**。
- 17:45:59 callSeq 3368（turn 12 的已批准工具）的结果 `[FAILED:sandbox_write_denied]` 被写入 turn 13 的恢复执行序列；
  17:46:02 turn 13 以 `completed` 结束（seq 3466）。
- 17:47:16 `18b229fa`（turn 13 的审批）被批准；日志却是 `replayedAwaitingApproval:0` +
  **`接管挂起中的回合 turn 12`**（seq 3484），随后 turn 12 续跑至 17:47:46 结束。
- **callSeq 3452 的最终 `tool/result` 始终没有出现**（只有 seq 3453 的 awaiting_approval 占位结果）。
- 同一时段日志含 `session:crashRecovery 会话已恢复`（恢复链路叠加）。

**根因（代码层，待精确修复点需复核）**

1. 审批项（inbox item）未携带/未校验 `(turn, toolCallId, suspendedAtCallSeq)` 绑定；恢复入口以
   「接管挂起中的回合（不新开 turn/start）」（[`streamResume.ts:666-707`](../../app/src/chat/manager/streamResume.ts#L666-L707)）
   取 `findSuspendedTurn(sessionId)` 的**单一挂起轮**，而非按本次批准调用的 `toolCallId` 反查所属回合。
2. 事件日志允许两个回合同时处于「已挂起且无 `turn/end`」状态叠加，`session/suspension{resumed}` 只写 `turn`
   而不带 `inboxId/toolCallId`，无法在回放时证明「哪张审批恢复了哪一轮」。
3. 恢复结果落盘/投影按「当前活动消息」追加（callSeq 3368 结果落入 turn 13），没有校验结果所属的 turn 与
   当前恢复的 turn 一致性；callSeq 3452 的批准事件没有补 replay（`replayedAwaitingApproval:0`）。

**修复方案**

1. **审批—回合—调用三方绑定**：`session/suspension{suspended}` 必须记录 `turn` + `suspendedAtCallSeq`（+ `toolCallId`）；
   inbox approval item 必须存 `(turn, toolCallId)`。审批回复时按该三元组恢复**同一 turn 的同一 call**，
   禁止 `findSuspendedTurn` 的“取最新/唯一挂起轮”语义。
2. **不变量守卫**：`resumeStream` 接管前校验该审批项所属 turn 仍是挂起轮、且 `replayedAwaitingApproval` 与
   待执行调用一致；不一致 ⇒ fail-fast 并留下结构化事件，不得静默恢复别的回合。
3. **结果归属校验**：工具结果落盘/投影时校验 `tool/result.callSeq` 所属 turn 与当前 turn 一致；
   跨 turn 结果不得写入当前回合上下文（应归属原 turn）。
4. **单挂起约束**：同一会话不允许两个未收口挂起轮（与 P0-1 的“不重叠”守卫联动）；
   已有坏日志（本会话 turn 12/13 双挂起）需在 projection/recovery 中明确处置。
5. **测试与验收**：
   - 夹具复现：turn A 挂起 + 用户新回合 B 启动 + A 审批批准 ⇒ 只能恢复 A 的对应 call，B 不受影响；
   - 两个审批交错 ⇒ 不存在「恢复 turn 与审批归属不同」的事件序列；
   - 任意审批项被批准后，其对应 call 必有恰一条最终 `tool/result`（或明确失败归因）。
6. **全量复核补遗（B14，必须补齐历史收割）**：
   - 证据：3 条已批准（inbox `replied`）调用（callSeq 491 file_convert/turn4、1386 powershell/turn6、
     3452 powershell/turn13）在事件日志里只有 `awaiting_approval` 占位、无最终结果，turn 4/13 仍悬空；
     P0-6（已实施）只覆盖**未来** TTL 过期，不会回收这些历史孤儿。
   - 新增**未决审批调用收割器**（启动/会话加载/下一轮开始前，幂等、只读事件日志 + inbox 状态）：
     1. 扫描每个会话事件尾部中「只有 `awaiting_approval` 占位、无最终 `tool/result`」的 `toolCallId`；
     2. 对照 inbox 状态：`expired` ⇒ 复用 P0-6 收口原语（最终结果 `permission_denied` + `suspension{expired}`
        + 非合成 `turn/end`）；`replied` 但从未续跑 ⇒ **不得静默补执行**（可能已过很久/环境已变），
        写最终 `tool/result`（`isError:true`、`permission_denied`，文案「审批已通过，但续跑未发生（未执行）」）
        并结案对应挂起轮/写审计；仍 pending 的保留；
     3. 同一会话只允许一个悬空挂起轮，发现多挂起轮（本会话 turn 4/16）按 turn 顺序收口或标孤儿，
        不再放任重叠；
   - 验收：回放本会话 fixture ⇒ 4 条占位均获得唯一最终结果（3 replied → 未执行归因，1 expired → 过期归因），
     未闭合 turn 4/16 按规则收口；二次运行零新增（幂等）；正常 pending 审批不受影响。

**实施记录（2026-12-15，P0-4 / B14）**

- 新增 `app/src/chat/manager/approvalOrphanReaper.ts`：全量扫描（分批读 5 类事件）仅 `awaiting_approval`
  占位、无最终 `tool/result` 的调用；占位解析兼容 JSON 字符串 / `[OK]` 前缀 / 嵌套 `tool_result`
  （复用 `approvalExpiryCloseout.extractAwaitingApprovalInfo`）；按占位内 `inboxId` 只读查 inbox：
  `replied`/`dismissed` ⇒ 最终结果 `permission_denied`「审批已通过，但续跑未发生（未执行）」+ 未闭合轮
  写 `session/suspension{phase:'abandoned', reason:'approval_not_resumed'}` + `turn/end{canceled}`；
  `expired` ⇒ 复用过期文案 / `phase:'expired'` / `approval_expired`；`pending`/`processing`/查不到 ⇒ 保留且不结案该轮。
  多未闭合轮按 turn 升序收口；已写结案 suspension 但 `turn/end` 缺失时幂等补偿；`turn/end` 走既有单写者登记。
- 触发点：`wireApprovalOrphanReaper`（`facadeWiring` 装配，同会话并发合并 + 事件尾部未变跳过）；
  `SessionLifecycleManager.getOrLoadSession`（会话加载 / 下一轮前）；`agentRuntimeSteps` Recovery 段（启动全量）。
- 契约同步：`session/suspension` 增加 `phase:'abandoned'`（eventPayloads + client 镜像）；`classifyTurnTail`
  与 `EventLogRepair` 将 `expired`/`abandoned` 视为解除挂起；`loopFacets` 增 `approval_not_resumed`；
  `shared/types/inbox.ts` 增 `INBOX_STATUS_REPLIED/DISMISSED` 并再导出。
- 验证：`app/tests/chat/approvalOrphanReaper.test.ts` 5 例（4 条 fixture 回放/幂等/pending 保留/混合 round/已有终态）
  + 既有 `approvalExpiryCloseout` 7 例 / `approvalExpiryConvergence` 等 72 例相关回归通过；app/client typecheck、
  ESLint、`lint:size` / `lint:arch` / `lint:state-ratchet` / `lint:complexity` / `lint:fn-size` /
  `lint:error-handling:check` / `lint:session` 通过（state-literal 基线已按理由收编 3 处合法新出现点）。

---

### P0-2（EC-O6）compaction 请求边界不闭合

**现象与证据**

- 基线：`request/start` 385 条（chat 315 / compaction 70）；`request/end` 314 条；缺失 70 条全为 compaction。
- **增量（seq ≤ 3536）**：`request/start` 412 条（chat 329 / **compaction 83**）；`request/end` **329** 条（chat 全部闭合）；
  **缺失 83 条全部为 `reason:'compaction'`**，模型均为 `Qwen/Qwen3-VL-8B-Instruct`。
  17:46:10–17:46:52 后台 Tier3 重试期间又新增 5 条 compaction `request/start`（seq 3470/3472/3474/3476/3478），同样无 `request/end`；
  17:45:01–17:47:16 窗口内共新增 13 条。
- 日志/事件中的 `metric/timing{requestId:...}` 却存在（如 seq 3241/3243/3245/3247），说明「finish 只写了 metric/timing」而非没有完成。

**根因（代码层）**

1. [`CompactionOrchestrator.ts:309-319`](../../packages/context-engine/src/context-engine/compaction/CompactionOrchestrator.ts#L309-L319)
   的 `CompactionRequestReporter` 契约只有 `start/finish`，**没有 outcome/end 概念**；
   [`CompactionOrchestrator.ts:1608-1678`](../../packages/context-engine/src/context-engine/compaction/CompactionOrchestrator.ts#L1608-L1678)
   的 `closeRequest` 也只调用 `_reportRequestFinish({usage, durationMs})`。
2. [`hostWiring.ts:72-84`](../../app/src/chat/manager/hostWiring.ts#L72-L84) 注入的 `finish` 只调用
   `finishRequest(...)`（[`requestBoundary.ts:130-163`](../../app/src/chat/services/requestBoundary.ts#L130-L163)，
   写 `metric/timing`），**没有调用 `endRequest(...)`**
   （[`requestBoundary.ts:191+`](../../app/src/chat/services/requestBoundary.ts#L191) ，写 `request/end{outcome}`）。
   因此 `request/start` 永远找不到配对 `request/end`。

**修复方案**

1. **扩展 reporter 契约**：`finish(sessionId, requestId, info)` 增加结构化 `outcome`（复用
   `REQUEST_END_OUTCOMES` 枚举：成功 / 异常 / 超时 / 中止），`info` 保留 `usage/durationMs`。
2. **闭合双写**：`hostWiring` 的 `finish` 在 `requestId !== undefined` 时同时调用：
   - `finishRequest(...)`（用量/延迟 `metric/timing`，能拿才写）；
   - `endRequest(...)`（`request/end{outcome, requestId, turn?, stopReason?, durationMs}`）。
   两处都走既有单次守卫，避免重复结束。
3. **归因同源**：`CompactionOrchestrator._foldBatchSummary` 的 `closeRequest(usage, outcome)` 由实际分支决定
   outcome：拿到响应 → `success`；超时/取消 → `aborted`/`timeout`；抛错 → `error`（同时保留 `failureSink.message`）。
   失败路径 (`catch` 中的 `closeRequest`) 也必须写 `request/end`。
4. **验收 / 测试**：
   - 回放本会话数据结构：按 `reason` 统计 `request/start` 与 `request/end` 一一配对（chat 与 compaction 均为 0 缺口）；
   - 单测：`_foldBatchSummary` 成功 / 抛错 / 超时三个分支各写 1 条 `request/start` + 1 条 `request/end`；
   - 契约测试：任意事件日志里 `request/start` 存在且参数 `requestId` 可解析时，必须有对应 `request/end`。

---

### P0-3 交互提问超时后仍执行工具 + 提问/结算事件未落盘

**现象与证据**

- 17:29:42 `ask_user_question`（seq 3251）登记并等待，`maxWaitMs=600000`；17:39:42 超时（`waitMs=600001`）。
- 结果事件 seq 3252 在同一回合内立即返回错误「当前执行路径不支持等待用户回答（_userAnswers 缺失）…」，
  被记为 `failureKind:'tool_error'`，并触发 `all-tools-failed`（日志 `consecutiveInvalidTurns=2`）。
- 事件日志中 `assistant/question` 与 `assistant/status{suspension_settled}` 均为 0 条，
  尽管 [`pendingSuspensions.ts:83-107`](../../app/src/chat/services/pendingSuspensions.ts#L83-L107) 与
  `recovery` / `questionResume` 都以 `assistant/question` 为事实源。

**根因（代码层）**

1. **超时后继续执行**：[`agentInteraction.ts:183-197`](../../app/src/chat/agentInteraction.ts#L183-L197)
   超时结算后返回 `undefined`（并且 `:205` 删除 pending entry）；
   [`toolActRound.ts:339-345`](../../app/src/chat/toolActRound.ts#L339-L345) 只有在 `answers` 为真时才
   `injectUserAnswers`，为 `undefined` 时**直接下坠到 `:347` 之后的工具执行**。
2. **文案混淆原因**：[`AskUserQuestionTool.ts:216-232`](../../packages/tool-session/src/tool-session/AskUserQuestionTool/AskUserQuestionTool.ts#L216-L232)
   把「`_userAnswers` 不在入参」一律解释成「当前执行路径不支持等待用户回答」，并把 `failureKind` 定为
   `tool_error`。实际原因可能是超时/中止（等待已 fail-closed），模型因此被误导为「平台不支持」。
3. **事件未落盘（两个候选，需复核确认）**：
   - 候选 A：[`streamingLlm.ts:219-243`](../../app/src/chat/streamingLlm.ts#L219-L243) 写 `assistant/question`
     时无条件带 `messageId: this._activeToolRoundMessageId`；若该值为 `undefined`，
     `sanitizeEvent` 的 `assertJsonValue` 会因 `undefined` 非 JSON 整条拒绝
     （[`eventSanitize.ts:71-78`](../../packages/service/src/session/storage/eventSanitize.ts#L71-L78)、
     [`EventLogStorage.ts:590-600`](../../packages/service/src/session/storage/EventLogStorage.ts#L590-L600)），
     且 `streamingLlm.appendStreamEvent` 不检查返回结果、异常也被吞 ⇒ 事件静默丢失。
   - 候选 B：[`agentInteraction.ts:273-274`](../../app/src/chat/agentInteraction.ts#L273-L274) 在
     `deps.appendStreamEvent` 缺失时直接 return，`emitSuspensionSettled` 不落盘也不告警；本会话两者都 0 条，
     需确认该路径 `ctx.appendStreamEvent` 是否实际注入。
   - 两者都属于「写入失败/缺端口时不告警」的观测缺口，应一并修。

**修复方案**

1. **交互工具超时/中止不再执行工具**：`suspendForQuestion` 返回 `undefined` 时，循环应走
   **结构化跳过/挂起收口**分支，而不是落到正常执行：
   - 生成一条结构化工具结果（如 `failureKind:'aborted'`/`'interaction_timeout'`，或专用结果标记），
     文案说明「等待用户回答超时，已结算；如需继续请用户回复」；**不得计入无效轮/`all-tools-failed`**；
   - 更好的形态：将该轮收口为等待用户输入（不写 `turn/end` 若仍可续跑；若超时即终态则写明确
     `terminationReason:'awaiting_user_input_timeout'`），并在用户回复后可续跑同一调用（复用 answer resume 链路）。
   - 两种形态都禁止「未获答案仍 execute `requiresUserInteraction` 工具」。
2. **修正确切归因**：`AskUserQuestionTool` 的错误信息按结构化原因区分
   （`_interactionOutcome: 'timeout'|'aborted'|'unsupported'`）；直接调用且无该字段时才提示路径不支持。
3. **保证提问与结算事件必落盘**：
   - `streamingLlm.appendStreamEvent` 构造 data 时省略 `undefined` 字段（`...(id ? {messageId:id} : {})`）；
   - 检查 `appendStreamEvent` 返回的 `{ok, reason}`，失败写 warn（不静默吞）；
   - 确认 `interactionDeps` 的 `appendStreamEvent` 注入缺失时显式告警/降级日志；
   - 超时/中止路径必须同时写 `assistant/question`（等待前）与 `assistant/status{suspension_settled}`（结算时）。
4. **验收 / 测试**：
   - 单测：超时路径不调用 `AskUserQuestionTool.execute`，不产生 `tool_error`，不触发 `all-tools-failed`；
   - 单测：事件日志包含 `assistant/question` + 结算事件；`projectPendingSuspensions` 在结算后返回空；
   - 回归：超时后用户再发消息不产生新 turn 重叠（与 P0-1 联动）。

---

### P0-6（新增，增量四）审批卡 TTL 过期后的挂起轮与调用未收口

> **实施记录（2026-12-15）**：已按 B13 实施并提交 `e46bfd3a4`——
> - 新增 [`approvalExpiryCloseout.ts`](../../app/src/chat/manager/approvalExpiryCloseout.ts)：按挂起轮补齐最终 `tool/result`
>   （`failureKind='permission_denied'`，文案「审批已过期（未执行）」）、写
>   `session/suspension{phase:'expired', reason:'approval_expired', inboxId, suspendedAtCallSeq}` 与非合成
>   `turn/end{finishReason:'canceled', terminationReason:'approval_expired'}`，清理挂起登记；幂等（已闭合/已有最终结果/
>   已有 expired 标记不重复写）；
> - `ChatManager` 经 `wireChatFacades` 装配 `closeOutApprovalExpiredTurn`（为避免 `ChatManager.ts` 超过 2000 行大小棘轮，
>   方法体在独立模块并以 `wireApprovalExpiryCloseout` 挂载）；挂起轮闭合后驱动会话状态机 `complete('approval_expired')`
>   落 `state/transition{machine:'sessionState', from:'requires_action', to:'idle'}`；
> - `inboxApproval.convergeSessionAfterApprovalExpiry` 调用该端口；app 侧未触发状态迁移时服务层补落同一审计；
> - 扩展 `session/suspension` 事件类型（`phase:'expired'` + `reason/inboxId`，同步服务端与 client 类型）；
>   `loopFacets` 登记本地原因 `approval_expired`（aborted / 不可续 / `loop_aborted`）；状态字面量基线按正规流程 `--update` 收编；
> - 测试：新增 `app/tests/chat/approvalExpiryCloseout.test.ts`（7 例：最终结果/结案事件/幂等/已有最终结果/多调用/未挂起 no-op/
>   兜底登记/装配状态机），`approvalExpiryConvergence.test.ts` 新增 2 例（调用端口与 sessionState 审计不重复）；
>   定向 29 pass、app+client typecheck、ESLint（0 error，函数复杂度 warning 54 未触发棘轮）、`lint:size`、
>   `lint:state-ratchet`、`lint:arch`、`lint:complexity`、`lint:fn-size` 通过。

**现象与证据**

- seq 4337（18:44:19）：`state/transition{machine:'inboxApproval', from:'pending', to:'expired', reason:'inbox_expired_ttl'}`
  针对 turn 16 的审批 inbox `42702cbe`（18:13:27 创建，30m52s 后过期）。
- 同一时刻日志：`审批过期：会话状态已收回 active 并登记过期标记`；`session.json` 写
  `status: active`、`metadata.approvalExpiredAt: 1797331459467`、`approvalExpiredInboxId: 42702cbe...`。
- 但 `events.jsonl` 在 seq 4337 之后/同一时刻 **没有**：
  1. `sessionState` 的 `requires_action → active/idle` 迁移事件（只有 `inboxApproval` 过期）；
  2. turn 16 的 `session/suspension` 结案事件 / `turn/end`（turn 16 仍未闭合）；
  3. callSeq 4326（`powershell Remove-Item 01_work\_cleanup_check.py`）的最终 `tool/result`
     （只有 seq 4327 的 `awaiting_approval` 占位结果）。
- 结果：事件回放无法看出「审批已过期、会话已可继续」；会话虽被置为 active，但 turn 16 仍永久悬空；
  下一次用户输入将按普通消息路径再开 turn 17（P0-1 同族，未闭合集合将从 `{4,16}` 继续扩大）。

**根因（代码层）**

- [`inboxApproval.ts:1173-1250`](../../packages/service/src/runtime/inboxApproval.ts#L1173-L1250)
  `convergeSessionAfterApprovalExpiry`：
  - 只调用 `markToolCallDenied`（权限缓存，不落事件）；
  - 只 emit 内存生命周期事件 `session:approval_expired` + SSE，不写 `events.jsonl`；
  - 只把持久化会话改为 `active` + `approvalExpiredAt`，**没有**调用 B2 的「挂起轮/调用收口」路径
    （`session/suspension` 结算 + `turn/end` + 调用最终 `tool/result`）；
  - 事件层与持久化层两套状态不一致（`INV-EC-O4`），调用缺少最终结局（`INV-EC-O6`）。
- 与 P0-1（`startStreamTurn` 不识别未闭合轮）叠加：过期后新输入不会清理 turn 16，继续产生重叠。

**修复方案**

1. **与 B2 共用收口原语**：审批过期结算时按 `(sessionId, inboxId → turn, toolCallId)`：
   - 写入 `session/suspension{phase:'abandoned'|'expired', turn, reason:'approval_expired', inboxId}`；
   - 为挂起调用写最终 `tool/result`（结构化 `failureKind`/结局：`approval_expired` 或 `permission_denied`，
     不得只留 `awaiting_approval` 占位）；
   - 若该轮无其他挂起/在途调用，写 `turn/end{terminationReason:'approval_expired'}` 收口 turn（或按
     产品语义保留可续跑则至少写 suspension 结案标记，但必须与 turn 状态机一致）。
2. **事件与持久化同源**：在写 `session.json status=active` 的同一条路径上落
   `state/transition{sessionState: requires_action → active/idle, reason:'approval_expired'}` 事件（经既有状态机审计 sink）；
   保证前端 SSE 与事件日志可重建同一事实（O4）。
3. **幂等与并发**：同一 inbox 重复过期/启动对账重入时不得重复写结案/`turn/end`（复用既有事件去重与
   reservation 机制）；与用户恰好同时输入的竞态由 B2 回合守卫处理。
4. **测试与验收**：
   - 单测/回放：审批过期后事件日志存在 `inboxApproval expired` + `sessionState` 回退 + suspension 结案 +
     `turn/end`（如适用）+ 调用最终 `tool/result`；`pendingSuspensions` 投影为空；
   - 过期后用户再发消息：新 turn 不覆盖未闭合旧 turn，无重叠启动；
   - 未过期且批准的路径行为不变。

---

### P1-1（EC-B2/B4）压缩抖动、估算失真与 Tier3 长阻塞

**现象与证据**

- `compaction:applied` 157 次：Tier1 132（全为 `warn_micro`）、Tier2 9（`blocking_trigger`）、Tier3 16（`full_compaction`）；
  节省率 <5% 有 95 次，中位数 2.6%。
- 分层窗口样本：`estimatedTokens=45080` vs `layerWindow=45000` 即触发（仅超 80 tokens）。
- 无效/倒退样本：
  - `rejected_no_reduction`：Tier2 before 47,746 → after 47,753（8 次）；
  - `still_over_budget_after_compaction`：Tier2 after 58,490 vs maxTokens 45,000，`measuredBeforeTokens=64935`（10 次）；
  - `low_retention`：Tier3 ratio 0（total 8 / retained 0，16 次）；
  - `token_estimate_mismatch`：decision raw 138,548 vs measured raw 158,443，`calibratedTotal=214,614`，
    `estimateLowerBound=true`（10 次）；
  - `tier3 超时但保留已完成折叠`：60,000ms 超时 7 次；Tier3 累计耗时 673,252ms。
- `context/compaction`：`failed{no_effect}` 3 次、`truncated{history_sanitize}` 5 次；seq 2277 `done` 的 `summary=''`。
- **增量复现（17:45–17:48）**：
  - applied 增至 164（Tier3 18）、<5% 增至 97 次、Tier3 耗时增至 793,293ms、超时 9 次；
  - 17:46:01 / 17:47:01 两次 Tier3 各耗时 60,022 / 60,019ms（摘要模型 `Qwen/Qwen3-VL-8B-Instruct`），
    `afterTokens` 222,098 / 231,959 仍 >128,000，`low_retention ratio=0.143`；
    随后 `bg_retry_cas`（`fingerprint-changed`）重跑、第二次 `bg_skip`（`count-changed`, attempts 2）；
  - **`compaction:②完成` 自相矛盾**：`beforeTokens:138337, afterTokens:222098, applied:true, savingPercent:23`（同一对象里 before < after）；
  - 17:45:02 发送路径：`compaction:completed {before:176314, after:16102, savedPercent:91}` 与
    `compaction:ctx_done {applied:false}` 同时出现；且期间 `already_in_progress` 拒绝同步压缩（后台 Tier3 持锁）；
  - seq 3502 `done` 的 `summary` 仍为空串（4 次 done 中 2 次为空串：seq 2277、3502）。

**根因（代码层）**

1. 分层窗口（`REACT_LAYER_WINDOW_TOKENS=45000`）触发点（`agentPreReasoning` 工具轮压缩）没有
   「收益/冷却/最小超限」门槛：超 80 tokens 就触发，导致大量「触发 → Tier1 微压 0.7% → 下一轮再触发」。
2. `token_estimate_mismatch` 表明决策用的 `decisionRawInputTokens` 明显低于实测，且 `estimateLowerBound=true`
   仍参与 Tier3 决策/预算判断；`still_over_budget` 又把 `afterTokens`（实测口径）与 `maxTokens`（分层 45k）混算
   （`INV-EC-B4` 的跨尺混算仍存在）。
3. `CompactionOrchestrator` 已有 `consecutiveNoEffect`/`degradedUntil`/`bgCompactionInFlight`（`:349-358`），
   但本会话仍出现 `already_in_progress` 11、`rejected_no_reduction` 8、`no_effect` 3；
   说明降级/反抖动只覆盖了部分分支（同既有方案 `session_mxaxhbevc6e723c708` R1 的历史遗留面）。
4. 批次摘要质量无门槛：Tier3 `low_retention` ratio 0 仍被采纳/继续，结构化事实注入（`:1401-1424`）
   只在低保留时补一段，不阻止空摘要通过。
5. `context/compaction{phase:'done', summary:''}` 暴露「空摘要也写事件」缺口。

**修复方案**

1. **分层窗口触发加收敛条件**（与既有 `compaction-retention-probe.md` / 反抖动对齐）：
   - 增加**最小超限比例/绝对量**（例如超窗 ≥X% 或 ≥Y tokens 才触发，80 tokens 不触发）；
   - 每次触发后记录收益，连续 K 次（建议 2）节省 <5% ⇒ 进入降温/降级（延后 N 轮或只做确定性截断）；
   - 分层窗口的 `warn_micro` 只允许 Tier1（毫秒级），不得升级 Tier3；Tier3 仅由模型窗口真实超限驱动。
2. **估算口径统一（EC-B4）**：
   - 决策日志必须标注所用窗口尺子（`windowBasis: 'layer' | 'model'`）；
   - `estimateLowerBound=true` 时不得直接把估算值当实测值做「是否仍超模型窗口」判断，需在发送前/折叠后实测校准；
   - `still_over_budget` 比较必须同尺：分层窗口的 after 不得与模型窗口 max 相减/比较。
3. **降级与单飞**：
   - 覆盖所有 trigger 分支（含层窗口、`blocking_trigger`、`warn_micro`）的反抖动/降级；
   - `already_in_progress` 时复用/取消策略明确，禁止阻塞式压缩与后台压缩竞争；
     **后台 Tier3 持锁时不得让主请求侧压缩直接失败**（17:45:52 恢复即因后台锁被拒两次；
     应取消/降级后台任务或让主请求等待其完成，而不是跳过）；
   - `rejected_no_reduction` 后至少冷却一轮，避免重复无效调用；
   - `bg_retry_cas`/`bg_skip` 重跑需有上限与收益判断（本会话两次 Tier3 共约 2 分钟无写回）。
4. **Tier3 质量与预算（补充口径不变量）**：
   - 每轮 Tier3 总预算有上限（含超时次数），超时后保留已完成折叠但不再连续追加 60s；
   - `low_retention`（ratio 接近 0）时拒绝该批摘要，回退确定性提取或标记失败，而不要注入空泛摘要；
   - `summary` 为空时不得写 `context/compaction phase:'done'` 的空摘要（或标注 `empty:true` 不进消息）；
   - **日志/事件口径同源**：`compaction:②完成` 的 `beforeTokens/afterTokens/savingPercent` 必须同一尺子
     （不能一侧用 decision raw 138,337、另一侧用 measured 222,098）；`applied:true` 必须满足
     `after < before`（同口径），与 `savingPercent` 同源；sendFlow 的 `compaction:completed` 与
     `ctx_done` 不得给出互相矛盾的 `applied` / 节省率。
5. **验收 / 测试**：
   - 单测：`estimated=45080/layer=45000` 不触发；连续 2 次 <5% 后进入降级；`estimateLowerBound=true` 不触发 Tier3；
   - 回放本会话（或等价 fixture）：`low_retention`/`still_over_budget`/`token_estimate_mismatch` 相对下降；
     Tier3 累计耗时显著下降（目标：单会话不再出现 600s 级阻塞）；
   - 契约测试：`windowBasis` 必填且不出现跨尺比较；`②完成`/`applied` 事件断言 `after < before` 与节省率同源；
   - 后台压缩持锁期间主请求压缩不得静默跳过并继续使用超窗上下文（至少要有可解释降级与提示）。

---

### P1-2 多批压缩摘要拼接污染（4×`<system-info>` + 1–3×fallback）

**现象与证据**

- `messages.jsonl` 首条（`id=compaction-summary-1797326308850`，role=user，3,182 字）结构：
  1. `<system-info>`（任务概览：论文压缩到 5200 字，已完成 5462 字…）
  2. `<system-info>`（任务概览：docx 结构化处理 / 去除 Markdown…，下一步：等待写入权限）
  3. `<system-info>`（任务概览：安装 Humanizer-zh 技能包…）
  4. `<system-info>`（任务概览：安装并验证 Humanizer-zh 技能包…）
  5. `[Previous conversation summary]` + 一份 `task_overview/current_state/...` 全空、仅
     `context_to_preserve` 有值的 JSON 原文
- 4 段分别对应会话不同阶段的任务，状态互相矛盾（有的说已完成、有的说等待权限、有的说安装技能），
  模型无法判断哪段是当前真实状态。events 中 seq 2804 / 3143 的 `context/compaction done.summary` 同样嵌套。
- **增量更新（17:49 复查）**：当前 `messages.jsonl` 首条为 `compaction-summary-1797325980132`（3,739 字），
  内为 **4 个 `<system-info>` + 3 段 `[Previous conversation summary]`**（fallback JSON 的 5 字段中仅
  `context_to_preserve` 有值）；对应 `context/compaction done`（seq 2804，区间 1–766）。
  早先的 `compaction-summary-1797326308850`（3,182 字，4×`<system-info>` + 1×fallback）同样存在。
  ⇒ **两次轨迹压缩的摘要都被多模板/空 fallback 污染**，不是单次偶发。

**根因（代码层）**

1. [`CompactionOrchestrator.ts:1425,1470-1489`](../../packages/context-engine/src/context-engine/compaction/CompactionOrchestrator.ts#L1425)
   把每个折叠批的摘要 `folded.push(finalSummary)` 后用 `folded.join('\n\n')` 拼成**一条 user 消息**；
   每批摘要本身已是完整模板/回退文本。
2. [`CompactionOrchestrator.ts:1584-1675`](../../packages/context-engine/src/context-engine/compaction/CompactionOrchestrator.ts#L1584-L1675)
   的 `_foldBatchSummary`：
   - 结构化成功 ⇒ 调用 `renderCompactionSummary`（[`StructuredCompactionPrompt.ts:143-152`](../../packages/context-engine/src/context-engine/compaction/StructuredCompactionPrompt.ts#L143-L152)），
     渲染的是**整个** `COMPACTION_TEMPLATE`（含 `<system-info>` 起止与 5 个标题，`:35-52`）；
   - 解析失败 ⇒ 返回 `[Previous conversation summary]\n${raw}`，不校验 raw 是否有效（本次 fallback JSON 字段几乎全空）。
3. 多批循环没有「把前批摘要当作历史输入并剥离模板」「先合并结构化字段再统一渲染一次」的步骤；
   再次压缩时旧摘要消息也会进入被摘要内容，形成摘要套摘要。

**修复方案**

1. **单模板输出**：`_foldBatchSummary` 改为返回**结构化结果**（`CompactionSummary | null` + fallback 原始文本），
   不在批次内渲染 `<system-info>`；`runFullCompaction` 在所有批完成后：
   - 合并各批结构化摘要（字段级合并/去重；或追加一次最终汇总调用），
   - **只渲染一次** `COMPACTION_TEMPLATE` 作为注入消息。
2. **拒绝空 fallback**：解析失败且 raw 无有效内容（如 `task_overview` 为空）时返回 `null`/失败，
   不写 `[Previous conversation summary]` 空壳；fallback 文本也要经过字段抽取或标记为未结构化。
3. **重压缩剥离**：折叠批/token 输入中若包含历史压缩摘要，先剥离 `<system-info>…</system-info>` 包裹与重复标题，
   再作为「既有摘要」参与新摘要，避免模板套模板。
4. **模板静态校验**：渲染结果断言只含 1 个 `<system-info>`、1 组 5 字段标题；对字段内容剔除内嵌
   `<system-info>` 标签（防注入式嵌套）。
5. **上卷长期记忆前同源清洗（全量复核补遗）**：
   - 证据：`memory.md`「## 会话摘要」第 107 行起直接嵌入 `<system-info>…## 任务概览…` 原文；
   - [`SessionMemoryManager.ts:214-233`](../../app/src/chat/services/SessionMemoryManager.ts#L214-L233)
     `rollupSummary` 直接 `【会话阶段摘要】${summary.slice(0, 1000)}` 追加，未做模板剥离/字段规整；
   - 方案：压缩摘要渲染改为单模板（本项 1–4）之后，`rollupSummary` 写入前再走同一 `sanitizeCompactionSummary`
     （剥离 `<system-info>`/重复标题、只保留 5 字段有效内容；无效则跳过上卷并记日志），避免记忆文件被模板污染。
6. **验收 / 测试**：
   - 单测：3 批折叠 ⇒ 输出恰好 1 个 `<system-info>`、5 个标题各 1 次；
   - 单测：解析失败的批不会产出空 JSON fallback；
   - 单测：含 `<system-info>` 的 summary 经 `rollupSummary` 后 memory.md 不含标签与重复模板；
   - 回放 fixture：`messages[0]` 中 `<system-info>` 计数为 1；`memory.md` 摘要段无模板；`context/compaction done.summary` 不再出现多模板。

---

### P1-3 空 assistant 污染与发送前清洗隐式丢弃

> **实施记录（2026-12-15，B19）**：单一谓词收敛到 `ChatHelper.isEmptyAssistantWithoutToolCalls`
> （补 `tool_call` 块判定），`messagePersistence.shouldRejectEmptyAssistantMessage` 委托它；
> `updateMessageBlocks` 占位创建与已有消息回写均在进入内存/落盘前用同一谓词拦截空 assistant，
> 工具轮 `tool_call` 块不误伤；`history_sanitize` 保留兜底并继续落 `truncated` 事件（EC-B3）；
> 新增 `app/tests/chat/emptyAssistantMemoryHistory.test.ts`（6 例）。

**现象与证据**

- `context/compaction{phase:'truncated', truncateReason:'history_sanitize'}` 基线 5 次丢弃 1/4/9/6/3 条（合计 23），
  **增量（seq 3503）第 6 次丢弃 10 条（19 → 9）**，合计 **33 条**；且 17:49 复查时 `messages.jsonl` 中仍大量 tool 消息为空正文条目。
- `app.log`：`chat:空正文助手消息拒绝持久化（防历史污染）` 13 → **15 次**；`历史污染` 17 → **21 次**。
- 这些丢弃发生在**发送前**，属于有损但事后补记；每轮都在产生新的空 assistant 再被清掉。
  增量中 seq 3503 的 19 条上下文里有 10 条空 assistant，说明污染已占据上下文过半。

**根因（代码层）**

1. [`messagePersistence.ts:365-377`](../../app/src/chat/manager/messagePersistence.ts#L365-L377)：落盘层拒绝空正文
   assistant（正确），但**内存会话历史**里已存在该消息，后续轮次仍会携带它进入模型请求。
2. [`streamMessageHelpers.ts:453-486`](../../app/src/chat/orchestrator/streamMessageHelpers.ts#L453-L486) 与
   `streamMessageApiMessagesBuild` 的 `history_sanitize` 在每次发送前丢弃空 assistant 并落 `truncated` 事件。
   结果：内存态与持久化态不一致，空消息被反复生成/清洗。

**修复方案**

1. **源头不产生**：流式回合结束（以及工具轮快照生成）时，若 assistant 消息无正文、无工具调用、无内容块，
   不把它 push 进内存历史（与落盘判据同源，单一谓词 `shouldRejectEmptyAssistantMessage`）；
   需要保留「空响应」语义时用结构化状态/终止原因表达，而不是空消息。
2. **内存/落盘一致**：在同一消息工厂/收口点处理，避免「落盘拒绝、内存保留」两条轨。
3. **观测**：`history_sanitize` 仍保留为兜底，但修复后回归会话该事件计数应趋近 0；任何丢弃仍按 EC-B3 留痕。
4. **验收 / 测试**：
   - 单测：空 assistant 不进入内存消息列表、不产生随后清洗；
   - 夹具/真机回归：`droppedEmpty=0`，不出现连续 `truncated{history_sanitize}`。

---

### P0-5（原 P1-4 升级，EC-A2/写边界）shell 写沙箱与 `file_write` / 审批的工作区写边界不一致

> **实施记录（2026-12-15，B7 批）**：
> ① `bashLandlockExec.ts` 新增 `collectWorkspaceWriteTargetPaths` / `collectWorkspaceWriteTargetsForCommand`：
> 除绝对路径 `std.paths` 外，补齐**相对路径**、脚本文件内**字面路径**、脚本中「目录字面量 + 文件名字面量」
> 组合（只取 cwd 内**已存在**对象；同时包含既有文件本身与父目录）；
> ② `bashWindowsSandbox.ts`：`buildIntegrityLevelArgs` 识别既有文件后改用纯级别（`icacls <file> /setintegritylevel Low`，
> 不带 `(OI)(CI)`，实测带 OI/CI 对文件无效）；`revokeLabel` 在目标已被命令删除时清理台账条目与 WO 记录；
> ③ `BashTool` 与 `PowerShellTool`（经 `powershellWindowsSandbox` 新增 `writeTargetDirs` 透传）统一使用该收集器。
> 验证：定向测试 260 pass / 0 fail（新增 `bashLandlockExec` / `bashWindowsSandbox` / `powershellWindowsSandbox` 用例）；
> 真机探针（临时文件已清理）：`output/` 内 `Remove-Item` 成功（`DELETED OK`）、清理脚本经 PowerShellTool 与 BashTool
> 均成功删除目标文件；工作区外仍不授权（`collectWorkspaceWriteTargetPaths` 用例）。
> 仍保留的已知点：对需改标签的既有文件会临时补 `WRITE_OWNER` ACE（沿用既有进程内台账机制；文件若保留则 ACE 在下次启动清理）。

**现象与证据**

- 本会话 `sandbox_write_denied` 10 → **11 次**：
  - seq 373（bash，`cd /d E:\PY\Documents\CODES\PY_APP && python -c "...写出 output/..."`）被拒；
  - seq 817/830（powershell，`python ...\01_work\_normalize.py`）里 `open(dst,'w')` 报
    `PermissionError: [Errno 13] Permission denied: 'E:\...\01_work\_fo...'`；
  - seq 1299（bash，`copy /Y ... E:\...\output\...`）返回「拒绝访问。［sandbox_denied: write］」；
  - seq 3361（17:44:56，`cwd=workspace` 的 `python output\_cleanup_drafts.py`）输出
    `MKDIR_FAIL PermissionError [WinError 5] 拒绝访问: '...\\output\\void_drafts'` / `DELETE_FAIL ... 拒绝访问`；
  - **seq 3460（17:45:59）**：callSeq 3368 的 `powershell Remove-Item '...\output\_cleanup_drafts.py'`
    已于 17:45:07 被用户 **approve**（inbox `543244a2`），执行结果仍是 `[FAILED:sandbox_write_denied]`；
  - seq 3441（17:45:46）与 seq 3487（17:47:25）的 Python 删除脚本都返回 `PermissionError [WinError 5]` /
    `MKDIR_FAIL、DELETE_FAIL、MOVE_FAIL`，但因脚本吞异常退出码 0，**工具结果标 `[OK]`**。
- 同一时间窗内 `file_write` 写 `E:\...\output\*`、`E:\...\01_work\*` 均成功（如 seq 3307/3330/3354）。
- ⇒ 已构成 **`INV-EC-A2`「批准即等价于可执行」**的违反：批准后被另一层（Windows 写沙箱）否决。

**根因（代码层）**

1. Windows Low IL 写授予以「`cwd` 本体 + 受管目录（`~/.pyapp/{output,downloads,temp,attachments}`）
   + 额外路径」为集合（[`bashLandlockExec.ts:1153-1165`](../../packages/tool-runtime/src/tool-runtime/bash/bashLandlockExec.ts#L1153-L1165)，
   [`bashLandlockExec.ts:201-289`](../../packages/tool-runtime/src/tool-runtime/bash/bashLandlockExec.ts#L201-L289)）。
   注释明确：既有子目录的生效标签不会随父目录授权而改变（`:291-299`）。
2. 为补这个洞，已有 `collectWorkspaceWriteTargetDirs(paths, cwd)`
   （[`bashLandlockExec.ts:301-333`](../../packages/tool-runtime/src/tool-runtime/bash/bashLandlockExec.ts#L301-L333)），
   但它只接收**命令文本里字面解析出的路径**（`BashTool.ts:728-734` 传入 `std.paths`）：
   - 脚本文件内部构造的路径（`open(dst,'w')`、`os.makedirs('output/void_drafts')`）不在命令文本里 ⇒ 推导不到；
   - `cd /d E:\...` 只改变子进程运行时 cwd，不改变以 `input.cwd` 计算的授权集合；
   - PowerShell 侧的 `writableDirs` 仅 `input.cwd + 受管目录 + extra`（
     [`powershellWindowsSandbox.ts:309-329`](../../packages/tool-runtime/src/tool-runtime/PowerShellTool/powershellWindowsSandbox.ts#L309-L329)），
     同样不含命令推导目录。
3. `file_write` 走工作区边界校验而非 Low IL 授权，因而同一工作区路径在两类工具下结论相反，
   且拒绝提示只写「仅授权 cwd 与受管目录；要改仓库文件请用 file_write」（`BashTool.ts:1006-1011`），
   模型在不理解原因的情况下反复改脚本/换工具。
4. 审批与沙箱未联动：批准缓存只决定是否放行审批层（`already approved`），但执行期写沙箱仍按原授权集合拒绝；
   `INV-EC-A2` 要求的「批准前预检（pinpointed）注定被沙箱拦的命令不得发卡」以及批准后不再被另一层否决，当前都未满足。

**修复方案**

1. **统一「工作区写边界」口径**（安全不扩面）：
   - 既然 `cwd`（工作区根）已整体授予写权限，并且 `file_write` 允许写整个工作区，则
     shell 沙箱应允许写 **`cwd` 子树**，而不是只依赖命令行字面路径逐目录推导。
   - 具体做法可选其一（实施前需验证 Low IL 的权限模型）：
     a. 对 `cwd` 下**实际存在的子目录**做一次性授权清单（按需/缓存，避免对整棵大树每次打标签的 9s 开销，
        仅在工作区范围、且只对写目标所在子树的最近已存在祖先授权）；
     b. 或以受控方式递归继承/降低工作区子目录标签；
     c. 或在沙箱启动器层面支持「运行时写目标授权」：对脚本执行场景明确告知可写根为工作区
        （仍由工作区边界约束兜底）。
2. **补 PowerShell 侧对称能力**：`PowerShellTool` 的 `writableDirs` 纳入与 bash 相同的
   `writeTargetDirs` / 工作区子树策略，避免两 shell 行为不同。
3. **提示可行动且真实**：`sandbox_write_denied` 提示要点名「本次拒绝的目标路径」与
   「在 cwd/工作区内可直接写；跨目录请改写到 cwd 或使用 file_write」，不要给出模型会反复撞的解释。
4. **安全边界不变**：只放开 `cwd` 子树内路径；工作区外、控制面（`~/.pyapp` 敏感目录）仍拒绝/需审批，
   与既有 Landlock / Low IL 规则同源。
5. **审批与沙箱预检对齐（EC-A2）**：
   - 发审批卡前，以与实际执行相同的沙箱写判定预检目标是否可写；注定被沙箱拒绝的命令不得发卡，
     或必须在审批卡上明确告知无法执行及原因；
   - 批准后的执行不得再被写沙箱否决（写授权集合在批准时已涵盖该目标）；
   - 对脚本执行类命令（路径在脚本内部构造）无法静态预检时，应把「可写根 = 工作区」作为执行期契约，
     并与 `file_write` 一致。
6. **验收 / 测试**：
   - Windows 真机（或对应 helper 行为测试）：`bash{command:"python output\\x.py", cwd:"<workspace>"}`
     中脚本写 `output/`、`01_work/` 成功；写工作区外路径仍被拒；
   - 与 `file_write` 对同一路径结论一致；批准删除 `output/` 内文件后执行成功；
   - 回归现有 sandbox 单测（不降低任何 fail-closed 行为）。

---

### P1-6 PowerShell 安全门误杀 / 口径不一致 + 清理路径死胡同（增量二，用户报告）

> **实施记录（2026-12-15）**：已按本节方案修复——
> ① `powerShellStatementParser.ts` 新增引号感知掩码 `maskPowerShellQuotedLiterals`、顶层块解析与
> `expandPowerShellTryBlocks`（`try/catch/finally` 内层语句逐条校验；不安全子表达式/畸形块回退控制流拒绝）；
> ② `findDisallowedMethodCall` / `findDisallowedStaticCall` 改为扫描掩码后的代码（引号内 Python 等字面量不再误杀；
> 含 `$(` 的字符串保留原文）；③ `evaluatePowerShellSecurity` 顺序调整为「分析器 deny → 白名单（未受信）→
> 沙箱危险命令 → 分析器 ask → 受信放行」，仅保留「分析器 ask + 全部未命中动词属可审批族（删除/下载）」历史 ask 通道；
> ④ 新增/更新 `toolSecurityGateWiring.test.ts` P1-6 用例 7 条，定向测试 128 pass / 0 fail；
> `bun run typecheck`、`lint:tool-runtime`、`lint:fn-size`、`lint:complexity` 通过。
> 清理路径复测：在受管临时目录经 `PowerShellTool` 实跑 `try/catch Move-Item`、`try/catch Remove-Item`、
> `python <script>` 清理均成功；**工作区 `output/` 内的删除仍被 Windows Low IL 写边界拒绝（P0-5，未在本批修复）**。

**现象与证据（seq 3947–4076，详见 §1.7）**

- 用户 17:50:24 发「请清理」（seq 3947），turn 15 尝试 6 种清理方式后，于 17:51:38
  以 `terminationReason:'environment_blocked'` 收口，前端文案为：
  「本轮无法继续：1 个工具调用被环境拦截（连续 2 轮）… powershell → safety_blocked：
  安全检查: PowerShell 命令被拒绝：控制流「try」不在支持范围…请按上述提示放行/修复后重新发送本条消息（本次不会自动重试）」。
- 两次导致「连续 2 轮」的拦截：
  1. **seq 4056（17:51:34）**：`powershell` 执行 `python -c "import os; p=r'...\_probe_py.txt'; open(p,'w').write('x'); os.remove(p); print(...)"`
     → `[FAILED:safety_blocked]`「检测到方法调用「.write(…)」不在只读白名单…」。
     `.write(` 位于**双引号内的 Python 代码**里，不是 PowerShell 方法调用。
  2. **seq 4065（17:51:36）**：`powershell $src="...压缩稿.docx"; $dst=Join-Path $env:TEMP "..."; try { Move-Item … } catch { "MOVE FAILED: …" }`
     → `[FAILED:safety_blocked]`「控制流「try」不在支持范围（安全门只判定单条命令）…｜等价单条写法：去掉 try/catch
     直接执行单条命令——失败时工具会原样返回错误文本供你处理…」。
- **同形 `try` 在本会话前面 5 次都执行了**（seq 3986/4012/4022/4035/4046 均 `[OK]`，内部输出 `FAILED: … denied`）：
  - 本地探针对源码复核（`explainPowerShellNotAllowed` / `evaluatePowerShellSecurity`）：
    - 对 seq 4012 形态（含 `Remove-Item`）：分析器先命中 `ask`（「检测到批量删除操作…」）→
      `evaluatePowerShellSecurity` 在 `ask` 处**提前返回**（不再跑白名单）；宿主侧 `sandboxCoversAsk=true`
      把 `preApproved` 置真 ⇒ `buildPowerShellSecurityBlock` 对 ask+preApproved 返回 `null` ⇒ 执行（白名单从未求值）。
    - 对 seq 4065 形态（仅 `Move-Item`）：分析器给 `allow` → 继续跑白名单 → `try` 命中控制流拒绝；
      因当前工作区 `trustLevel` 未命中受信（`permission.trustedWorkspaces`/`defaultTrustLevel` 未配置时返回
      `undefined`，见 [`SecurityIntegration.ts:217-247`](../../packages/infra/src/security/SecurityIntegration.ts#L217-L247)），
      走 `notAllowed && !trustedWorkspace` 硬拒。
  ⇒ **同一语法（`try { … }`）是否放行，取决于块内是否恰好含触发分析器 `ask` 的动词**：门禁顺序/短路导致策略不可预测。
- 同一 turn 的其它清理尝试也全部失败：
  - `bash del /f /q ...` → `safety_blocked`，替代写法却是 HTTP（seq 4004，同 P2-4）；
  - `powershell` 的 `Out-File/Remove-Item` 组合（try 包裹）执行后均被 Windows 写沙箱拒绝
    （`Access to the path … is denied.`，seq 3989/4013/4026/4049，同 P0-5）；
  - `tool_search "delete file remove"` 只返回 `media_delete/file_convert/knowledge_delete/...`，无工作区删除工具（seq 4027）。
  ⇒ 在“安全门拒绝 + 沙箱写拒绝 + 无审批/手动删除入口”叠加下，用户「清理」目标没有一条可走通的路径。
- **终态文案不可行动/不可回放**：
  - `_formatEnvironmentBlocked`（[`ReActLoop.ts:1293-1313`](../../packages/query/src/query/ReActLoop.ts#L1293-L1313)）写
    「请按上述提示放行/修复后重新发送本条消息」，但 `safety_blocked` 白名单拒绝**没有审批卡/放行入口**；
    用户只能回复「请继续」（seq 4073）开启 turn 16，根因仍在。
  - 该用户可见文案在 `events.jsonl` 中 **0 条**（只在 `messages.jsonl` / `session.json` 投影出现，`app.log` 也无），
    仅凭事件日志无法重建终态提示（`INV-EC-O4` 缺口）。

**根因（代码层）**

1. **引号内文本被当 PowerShell 代码扫描**：
   [`PowerShellTool.ts:242-248`](../../packages/tool-runtime/src/tool-runtime/PowerShellTool/PowerShellTool.ts#L242-L248)
   `findDisallowedMethodCall` 对整个 command 字符串正则 `\.([A-Za-z_]\w*)\s*\(`，不区分引号/子表达式；
   `python -c "… .write( …"` 的字符串字面量被误当成 PowerShell 方法调用（seq 4057）。
   `findDisallowedStaticCall`（`:217-239`）同理。
2. **块级语法解析缺失**：
   [`powerShellStatementParser.ts:18-44`](../../packages/tool-runtime/src/tool-runtime/PowerShellTool/powerShellStatementParser.ts#L18-L44)
   仅按引号外的 `;`/换行切分，不识别 `{}` 块；`try { A; B } catch { … }` 被切成以 `try` 开头的语句，
   [`extractPowerShellStatementVerb`](../../packages/tool-runtime/src/tool-runtime/PowerShellTool/powerShellStatementParser.ts#L89-L155)
   取到动词 `try`（或 `foreach` 等），
   [`PowerShellTool.ts:383-395`](../../packages/tool-runtime/src/tool-runtime/PowerShellTool/PowerShellTool.ts#L383-L395)
   直接按控制流关键字拒绝（seq 4066）。
3. **门禁短路顺序不一致**：
   [`PowerShellTool.ts:490-525`](../../packages/tool-runtime/src/tool-runtime/PowerShellTool/PowerShellTool.ts#L490-L525)
   在分析器 `ask`/`deny` 处提前返回，不计算白名单；而
   [`PowerShellTool.ts:1129-1148`](../../packages/tool-runtime/src/tool-runtime/PowerShellTool/PowerShellTool.ts#L1129-L1148)
   以 `preApproved: preApproved || sandboxCoversAsk` 传入，`buildPowerShellSecurityBlock`（`:613-616`）
   对 ask+preApproved 直接放行 ⇒ 含 `Remove-Item/Out-File` 的 `try` 脚本绕过白名单（被沙箱内侧拒绝），
   仅含 `Move-Item` 的同类脚本被白名单硬拒。
4. **提示与终态闭环缺失**：
   - `controlFlowSingleCommandHint('try')`（`:312-314`）建议「去掉 try/catch 直接执行单条命令」，
     但去掉后若仍落回沙箱/白名单/审批链，未必能通过（A4 要求「提示的写法真能通过」）；
   - `_formatEnvironmentBlocked` 对无用户操作入口的 `safety_blocked` 仍写「请按上述提示放行/修复」；
   - 终态文案未写入事件日志（仅存投影/内存）。
5. 旁证：本轮 `turn 15` 里 `Remove-Item` 类调用全部卡在 Windows 写沙箱（P0-5），说明即使去掉 `try` 单条
   `Move-Item` 也会落到写边界问题，模型在 4 种工具间反复试探才触发 2 轮阻塞。

**修复方案**

1. **安全扫描感知引号与子表达式（修误杀，不扩面）**：
   - `findDisallowedMethodCall` / `findDisallowedStaticCall` 先做轻量词法扫描：**普通引号字符串字面量**
     （不含 `$(` / 反引号转义的可执行子表达式）跳过；只扫描引号外的代码与 `$()`/`@()`/`@{}` 内部；
   - 对外部解释器调用（`python -c "…"`、`node -e "…"`）把引号内参数视为数据，不按 PowerShell 语法判定；
   - 增加用例：seq 4056 的 `python -c "... .write(...)"` 必须通过 PowerShell 白名单（由既有沙箱/审批约束），
     PowerShell 自身 `$x.ToString()` / 危险方法 `.Delete(...)` 等仍按原规则判定（负向对照不降级）。
2. **`try/catch`/控制流的确定性处理**：
   - 解析 `{}` 块：对 `try { <statements> } catch/finally { <statements> }` 递归校验块内每条**可执行语句**
     （跳过纯字符串/纯赋值）；内层全为允许动词则放行或按“去包裹”处理；内层含不允许动词/危险结构仍拒绝；
   - 或至少在拒绝时不要给出「去掉 try/catch 就能执行」的建议，除非把去包裹后的命令再过一遍完整门禁+沙箱预检，
     确认可行后才作为建议文案输出。
3. **统一门禁求值顺序**：
   - `evaluatePowerShellSecurity` 始终同时计算分析器结论与白名单结论（即使分析器为 `ask`）；
     「沙箱内执行 ⇒ 免审批」只应跳过 **ask**（人工确认），**不得跳过白名单/危险命令硬拒**；
   - 保证同一语法（`try { X }` 与 `try { Y }`）的判断只取决于内容，不取决于是否恰好触发 `ask`。
4. **为「清理/删除」给出真实可走通路径（A4）**：
   - 若产品允许在用户批准后删除工作区内文件，则提供显式工具/路径并保证批准后执行不被沙箱拒绝（与 P0-5 同修）；
   - 若不提供，则拦截提示必须明确「该操作只能由用户手动完成」，不要给出在 4 个工具间互相打架的替代写法
     （同时修 P2-4 的 `del` HTTP 提示）。
5. **终态文案与落盘**：
   - `safety_blocked` 场景的 `_formatEnvironmentBlocked` 改为如实说明：硬策略拒绝、用户无可“放行”入口、
     可用的下一步（如 `file_write`/`file_edit`/`glob`/手动删除或 `ask_user_question`）；
   - 将终态文案/`lastError` 以 `turn/end` 载荷或结构化事件（如 `turn/error_summary`）落 `events.jsonl`，
     满足 `INV-EC-O4` 可重建；
   - `environment_blocked` 触发前的 `steering` 应包含“本轮已尝试且不可行的工具路径”提示，避免模型再换壳重试。
6. **验收 / 测试**：
   - 单测（table-driven）：seq 4056 的 python -c 命令通过 PowerShell 白名单；seq 4065 的 `try + Move-Item`
     与 seq 4012 的 `try + Remove-Item` 得到**同一路径的判定**（白名单先判，不再因分析器 ask 而分叉）；
   - 负向对照：引号外的 `.Delete(`、`[System.IO.File]::Delete`、`del` 等仍被拒；
   - 回放/集成：`请清理` 类似任务有可执行路径（批准后删除成功，或明确告知仅用户可手动清理）；
   - 终态文案可从 `events.jsonl` 重建，且不再出现「请按上述提示放行」这类用户无法执行的话术。

---

### P1-7（新增，增量三）bash 带引号可执行文件路径的基命令误判

> **实施记录（2026-12-15）**：`deriveBaseCommand`（`commandNormalization.ts:282-306`）改为**引号感知首 token**：
> 双引号/单引号包裹的路径按整 token 取内容（支持含空格路径）、再剥残留引号/路径前缀/尾部分隔符/扩展名；
> 新增 `commandNormalization.test.ts` 用例（seq 4301 原命令 ⇒ `python`、`"C:\Program Files\nodejs\node.exe" -v` ⇒ `node`、
> `'node' -v` ⇒ `node`）。定向 173 pass / 0 fail，本地探针 `standardizeCommand` 输出 `python` / `node`；
> `bun run typecheck`、ESLint、`lint:fn-size`、`lint:complexity` 通过。P2-4 的无关 HTTP 回执提示仍未改（另列）。

**现象与证据**

- seq 4301（18:12:49）：`"D:\Python\Python313\python.exe" -X utf8 -c "import zipfile,glob,os;…"` 被
  `safety_blocked`：`命令 "python.exe"" 不在允许列表中`（seq 4302）；回执仍是 HTTP 替代写法。
- 同会话同样内容的命令加 `cd /d "E:\…" && "<python>" …` 时全部成功（seq 4304/4310/4316）——
  差别只在命令**是否以引号包住的可执行文件路径开头**。
- 本地复核源码（`standardizeCommand` / `deriveBaseCommand`）：

  ```text
  "D:\Python\Python313\python.exe" -X utf8 -c "…"    ⇒ baseCommand = 'python.exe"'
  cd /d "E:\…" && "D:\Python\Python313\python.exe" …  ⇒ baseCommand = 'cd'
  "C:\Program Files\nodejs\node.exe" -v               ⇒ baseCommand = 'program'（按空格切碎）
  ```

**根因（代码层）**

- [`commandNormalization.ts:282-291`](../../packages/tool-runtime/src/tool-runtime/bash/commandNormalization.ts#L282-L291)
  `deriveBaseCommand` 用 `trimmed.split(/\s+/)[0]` 取首词：
  1. 未剥离外层引号 ⇒ 去路径前缀后残留尾部 `"`，扩展名剥离失效；
  2. 带空格的引号路径（`"C:\Program Files\...\node.exe"`）被空格切碎成 `"C:\Program`。
- [`bashSecurityGate.ts:481-513`](../../packages/tool-runtime/src/tool-runtime/bash/bashSecurityGate.ts#L481-L513)
  基命令白名单用该 `baseCommand` 判定 ⇒ 合法 Python 命令被报成不在允许列表；报文里的 HTTP 替代提示
  沿用 P2-4 的通用模板（无相关性）。
- 相邻命令 `cd /d ... && ...` 正常，进一步证明不是权限/沙箱问题，而是首词解析分叉。

**修复方案**

1. `deriveBaseCommand` 改为**引号感知取首 token**（支持双引号/单引号包裹的路径、含空格路径），
   去引号后再做：去路径前缀 → 去粘尾分隔符 → 去扩展名；保持既有 `git&&dir` 等用例不被误改。
2. 增加回归用例（`commandNormalization.test.ts`）：
   - `"D:\Python\Python313\python.exe" -X utf8 -c "…"` ⇒ `python`；
   - `"C:\Program Files\nodejs\node.exe" -v` ⇒ `node`；
   - `'node' -v` ⇒ `node`；未加引号与既有用例零回归。
3. 与 P2-4 一并对拦截回执做相关性修正（不能对 `python.exe` 再给 HTTP 示例）。
4. **验收**：上述命令 `checkWhitelistAndSandbox` 不再报 `python.exe""`；有引号/无引号/带空格路径
   三种形态得到同一基命令；负向（真正未知命令）仍拒绝。

---

### P1-8（新增，增量三）`media_delete` 路径域与审批提示/工具发现矛盾

> **实施记录（2026-12-15，B19）**：`resolveManagedMediaAllowedDirs()` 单一事实源（infra）
> 供 `MediaPathGuard` 与审批提示共用；`formatManagedMediaRootsHint` 按工具路径域提示真实
> 允许目录；`mediaApprovalPreview.ts` 随模块加载注册 `media_delete`/`media_deleteBatch`
> 发卡前预检（`resolveSafePath`，越界 `safety_blocked` 不发卡）；移除 `file_delete` 系列
> 误导别名并收窄描述/`searchTips`；测试 `tests/tools/mediaDeletePathDomain.test.ts`。

**现象与证据**

- 17:53:58 `tool_search` 早前把 `media_delete` 作为「delete file remove 删除文件」首条返回（seq 4027），
  模型据此调用 `media_delete{filePath: "E:\...\PY_APP\output\_analyze.py"}`（seq 4215）。
- 审批卡（seq 4217）提示：
  「工具 'media_delete' 需要审批…（本会话可访问根：`E:\PY\Documents\CODES\PY_APP`；若你使用的是真实项目路径，
  请改用这些根内的路径）」。用户 18:10:22 批准（inbox `2b643b15`）。
- 18:11:22 真正执行（callSeq 4215）返回：
  `[FAILED:tool_error] 路径不在允许的目录范围内: E:\...\output\_analyze.py`
  `允许目录: C:\Users\csdnc\.pyapp\media、C:\Users\csdnc\.pyapp\output、C:\Users\csdnc\.pyapp\attachments`（seq 4252）。
- 同一 turn 的 `powershell Remove-Item output\_analyze.py` 已于 17:53:44 获批准但 17:53:51 被沙箱拒（P0-5 修复前）；
  之后 `media_delete` 又白等审批 16 分钟并必然失败。

**根因（代码层）**

1. **审批提示与工具实际路径域不一致**：
   - [`ToolExecutionService.ts:388-402`](../../app/src/chat/services/ToolExecutionService.ts#L388-L402)
     `_workspaceRootsHint` 仅按 `PATH_ARG_KEYS` 是否含路径字符串判断，对**所有**工具都拼
     `本会话可访问根：<workspace>`（由 [`permissionGate.ts:248-252`](../../app/src/chat/services/permissionGate.ts#L248-L252)
     写入 ask 文案；文案来自 [`workspaceBoundaryGuard.ts:101-107`](../../app/src/chat/services/workspaceBoundaryGuard.ts#L101-L107)）。
   - 而 [`MediaPathGuard.ts:20-25,107-126`](../../packages/tool-media/src/tool-media/MediaPathGuard.ts#L20-L25) 只允许
     `~/.pyapp/media|output|attachments`，**不包含**会话工作区根；两处“允许根”互相矛盾。
2. **发卡前未做工具自身预检（EC-A2）**：
   [`MediaDeleteTool.ts:58-70`](../../packages/tool-media/src/tool-media/MediaDeleteTool.ts#L58-L70) 只在执行期调用
   `resolveSafePath`；`ToolExecutionService` 的 `previewApprovalBlock`
   （[`ToolExecutionService.ts:937-939`](../../app/src/chat/services/ToolExecutionService.ts#L937-L939)）目前仅
   `bash` 注册了预检（[`BashTool.ts:158`](../../packages/tool-runtime/src/tool-runtime/bash/BashTool.ts#L158)），
   `media_delete` 未注册 ⇒ 注定被 `MediaPathGuard` 拒绝的路径仍发出审批卡。
3. **工具发现语义误导**：[`MediaDeleteTool.ts:31-42`](../../packages/tool-media/src/tool-media/MediaDeleteTool.ts#L31-L42)
   名为 `media_delete` 却带别名 `file_delete`、`searchTips: ['media','delete','remove']`；
   模型按「删除工作区文件」意图搜到的却是媒体目录工具。

**修复方案**

1. **审批提示按工具路径域派生**：
   - 为工具声明路径域（如 `pathScope: 'workspace' | 'managed-media' | 'unrestricted'`，或在 `ToolExecutionDeps`
     提供按工具名解析的 roots hint）；`_workspaceRootsHint` 只对 `workspace` 域工具返回工作区根；
   - `media_delete`/`media_deleteBatch` 等受管媒体工具返回其真实允许目录（或直接不追加“会话可访问根”提示），
     保证审批卡文案与执行期 `resolveSafePath` 同源。
2. **发卡前可执行性预检（EC-A2）**：
   - 为 `media_delete`（及批量变体）注册 `getApprovalPreview` 钩子：用 `resolveSafePath` 预检；
     路径越界直接返回硬失败（不创建 inbox 项、不发审批卡），文案给出真实允许目录；
   - 回归：越界路径 `requireApproval` 不出现；在允许目录内的路径批准后执行成功。
3. **工具契约/发现修正（二选一，建议同时）**：
   - 若产品需要“工作区内文件删除”：提供一等公民的 workspace `file_delete` 工具（受工作区边界 + 审批约束），
     复用 P0-5 的沙箱授权与 P1-8 的预检，而不是让模型借 `media_delete`；
   - 若暂不提供：移除 `media_delete` 的 `file_delete` 别名、把描述/`searchTips` 明确为「仅受管媒体目录」，
     并让 `tool_search` 对“删除文件”返回时显式标注其路径域或不给误导性首条（与 P1-6 A4 闭环）。
4. **验收**：
   - 审批卡提示不再出现与工具路径域冲突的根；越界调用不发审批卡；
   - 同一次批准后执行结论与发卡文案一致（EC-A2）；
   - `tool_search("delete file remove 删除文件")` 不再把模型导向无法处理工作区文件的工具，或新工具可处理。

---

### P2-5（新增，增量三）脚本级失败被 `[OK]` 掩盖

> **实施记录（2026-12-15，B20）**：在 zh/en `toolUse` 提示词段明确「清理/验收脚本部分失败
> 必须非 0 退出（`sys.exit(1)` / `process.exitCode = 1`），必要时写 stderr/结构化 JSON，
> 禁止吞异常退出 0」；`prompts:export` 已同步冻结资源与 manifest；测试断言该约定。
> 不引入 stdout 文本分类（CS02）。

**现象与证据**

- seq 4316/4318（18:13:14）：模型运行 `python 01_work\_do_cleanup.py`，stdout：
  `DELETED: 0`、`ALREADY_GONE: 4`、`FAILED: 55`（55 条均为 `PermissionError [WinError 5] 拒绝访问`），
  因脚本捕获异常未 `sys.exit(1)`，bash 工具结果仍为 `[OK]`。
- 同类现象此前已出现：seq 3441、3487 的清理脚本均输出 `FAILED: …` 但结果 `[OK]`。

**根因**

- 工具层按退出码与编码完整性分类结果；Python 脚本把错误捕获后只打印到 stdout，工具不可能从语义上
  区分“正常日志”与“失败记录”。此外当前缺少工作区文件删除的一等能力（P1-6/P1-8），模型只能写脚本来删文件，
  更容易出现吞异常退出 0 的形态。

**修复方案**

1. **不引入 stdout 文本正则分类**（CS02：状态判断不靠字符串匹配）；改为在产品能力侧收敛：
   - 优先落 P1-6/P1-8 的“正式删除路径/工具”，避免模型为此临时写脚本；
   - 在 `file_write`/运行脚本的提示词约定中明确：**清理/验收脚本部分失败必须以非 0 退出**（如
     `failed > 0 ⇒ sys.exit(1)`），使工具层 `[FAILED]` 分类如实生效；
   - 若仍需要脚本输出可读摘要，由脚本自身写入 `stderr` 或结构化 JSON 文件供后续 `file_read` 校验，
     而不是依赖工具解析 stdout。
2. **验收 / 测试**：
   - 回归脚本夹具：50% 目标失败时脚本以非 0 退出 ⇒ 工具结果 `isError=true`；
   - 不改变既有 `echo`/空输出等文本行为（无基于文案的误分类）。

---

### P2-6（全量复核补遗）`memory.md` 累计计数头为 0

**现象与证据**

- `memory.md` 头：`processedTokens: 0 | processedToolCalls: 0 | lastPromptTokens: 18115`，更新于 18:08:19；
  但正文已累积 48 条讨论要点、决策记录、文件变更、待办等（6,829 字），显然经过多轮更新。
- 代码路径：[`SessionMemoryManager.ts:104-109`](../../app/src/chat/services/SessionMemoryManager.ts#L104-L109)
  先 `accumulateTurn` 再 `saveProgress`；`rollupSummary`（`:214-233`）走 `loadMemory` + `appendToMemory`，
  未显式回写累计计数头。

**修复方案（待核对根因）**

1. 核对 `appendToMemory` / `writeRawMemory` 的落盘模板：若它们用默认 `processedTokens=0` 重新渲染头部，
   应保留内存/磁盘已有计数并在更新时合并；`rollupSummary` 与降级追写不得重置累计计数。
2. 增加单测：连续 `accumulate` 后触发 `rollupSummary`/降级追加，读回 `memory.md` 的累计计数单调不减。
3. 低优先级：不影响主流程正确性，但会导致记忆提炼阈值判定退化（每次重启/上卷后从 0 累计）。

---

### P2-1 重复调用、无效环境探测与熔断放大

**现象与证据**

- 同参重复调用 51 → **57 组**（`dir /s /b .../skills` ×7、`doc_inspect` ×6、`file_read` 同文件 ×6 等）；
  `tool/result` 同 `callSeq` 重复 12 → **13 组**。
- turn 5 / 6 / 7 以 `circuit_breaker` 结束，turn 10 以 `environment_blocked` 结束，turn 3 `no_progress`。
- 日志（增量）：`env_unavailable` 36 行、`all-tools-failed` 20 → **21 行**、`environment_blocked_steering` 16 → **19 行**、
  `turn_blocked` 17 → **20 行**、`policy_auto_skip_ask` 218 → **231 行**；`python -c` 复合命令多次因沙箱/环境失败
  （如 seq 3299、3402）；`attrib` 被安全拦截且给错替代写法（seq 3495，另列 P2-4）。
- 增量中还有「脚本打印 FAILED 但退出码 0 ⇒ tool/result 为 `[OK]`」（seq 3441/3487），使模型与统计都难以识别实际失败。
- 已有方案 `.trae/specs/circuit-breaker-classification.md` / `session-mxbt7dyl9a56812e89` 的「环境能力快照」
  「去重短路」「熔断分类」面未完全覆盖本会话的脚本内写路径与重复探针。

**修复方案（建议与 P0/P1 同批收尾，不单独扩张）**

1. 复用既有环境能力快照/失效机制：把本会话实测的「shell 内脚本写工作区失败」与「`python -c` 被安全/环境拦截」
   作为结构化原因进入环境快照；同一失败模式下 steering 给出明确改道（用 `file_write` 写脚本 + `python <file>`），
   避免反复换写法。
2. 去重短路提示补结构化标记：明确「结果已在上文，直接引用；不要改参数绕过」，与计划步骤验收判据解耦。
3. `all-tools-failed` 计数排除「等待用户输入超时/中止」类结算（见 P0-3），避免交互超时把轮次打熔断。
4. 验收：回放本会话或同类 fixture，重复同参调用组数下降；`circuit_breaker` 不再由环境/交互类结算触发。

---

### P2-2 会话元数据与用量口径不一致

> **复核记录（2026-12-15，B20）**：`messageCount/roundCount` 已由 `resolveSessionCounts`
> （持久层优先）+ 打开会话回写校正 + 列表持久层优先统一（P1-5，`tests/runtime/sessionCounts.test.ts`）；
> `totalMessages` 随压缩替换消息数变化（非单调，既有语义）。
> **补充修复（2026-12-16）**：TAOR 工具轮补走主链 `recordChatResponseUsage`（会话
> `metadata.totalTokens/totalCost`、预算/成本、用量 `metric/timing` 一次记全；延迟条只带
> duration 共享 requestId），修复 `totalTokens` 漏计 TAOR 工具轮；`tests/chat/taorUsageAccounting.test.ts`。
> 口径保持：会话 metadata 只累计对话主链用量，compaction 摘要请求只入 `metric/timing`。

**现象与证据**

- 基线：`session.json` `totalMessages=404`、`messageCount=14`、`roundCount=4`、`roundCounter=299`、`totalTokens=13,754,731`；
- 增量：`totalMessages=389`（反而减少）、`messageCount=25`、`roundCount=7`、`roundCounter=381`、
  `totalTokens=14,708,207`、`totalCost=7.342108`（17:48:54）；而 `metric/timing{stage:'request'}` 合计 22,865,447；
- 事件日志 3,536 条（`messages.jsonl` 在压缩投影重写时出现 395 → 454 → 395 波动）；
  `trajectoryCompactions` 现为 3 段（1–766、769–2016、2275–2788），第三段**无 `summaryMessageId`**，
  而 `context/compaction done` 有 4 次（其中 2 次 summary 空串）——口径仍不一致。

**修复方案（低优先，先对账再定改法）**

1. 明确各字段定义与更新点（一次会话口径表：user/assistant/tool 消息数、round 定义、token 统计是否含 compaction 的
   `Qwen` 请求与缓存 token）；在文档/类型注释中固化，避免同名异义。
2. 为 `session.json` 统计与 `metric/timing` 增一条对账脚本/测试，发现漂移即日志告警。
3. 本项不建议在修复批次前段动，避免干扰 P0/P1 验证。

---

### P2-3（观察）计划失败与主回合并行

> **复核记录（2026-12-15，B20）**：计划失败原因/步数已由 `lro/terminalReceipt.ts`（唯一终态
> 回执：completed/failed/挂起/中止 + 失败分类）与 `plan/planStatusAudit.ts`（状态转移审计）
> 回流会话，覆盖见 `tests/http/pdca-receipt.test.ts` 等；回合所有权重叠面已随 B15/B16 收口。

- `plan_mxofn4a3_6032`：16:21:28 创建，16:32:48 `failed`，step 2/3 `cancelled`；期间会话同时有 turn 5/6/7
  的重叠与 `circuit_breaker`。
- 与 P0-1 的「回合所有权」同源；计划失败原因是否回流用户可见，需单独核对（本次未继续深挖，避免超出会话证据）。

---

### P2-4 安全拦截回执的替代写法不相关（增量新发现）

> **实施记录（2026-12-15，B20）**：`bashSecurityGate.buildWhitelistAlternativesHint`
> 按被拦基命令语义生成替代提示（`attrib`/文件查询→glob/file_read/powershell 只读查询、
> `del`→ask_user_question/file_write、`icacls`→只能用户执行；仅网络类/`for` 才出现 HTTP 示例，
> 未知命令给 tool_search 入口）；新增 `tests/tools/interceptionHintsRelevance.test.ts`。

**现象与证据**

- seq 3494/3495（17:47:42）：`bash{command:"attrib output\\*县级供电局*.docx output\\_cleanup_drafts.py", cwd:workspace}`
  被 `safety_blocked`（「命令 \"attrib\" 不在允许列表中」）；回执给出的「可照抄的替代写法」却全是 HTTP 相关：
  `web_fetch` / `http_probe`（含 JSON 参数示例），与查询文件属性的命令毫无关系。

**根因（推断，需复核）**

- 安全拦截的替代建议由通用固定文案/无关分支拼装，没有按被拦命令的语义（文件属性查询/目录列举等）匹配替代工具。

**修复方案**

- 拦截回执的替代写法按命令语义/工具族匹配（如 `attrib` → `glob`/`file_read`/`powershell Get-ChildItem`），
  匹配不到时**不要**塞无关 HTTP 示例，只说明「该命令不在允许列表」并给出查可用工具的入口；
- 回归：对 `attrib` 等常见被拦命令的提示做可读性/相关性快照断言（A4：可照抄且真能通过）。

---

## 4. 实施分组与顺序（建议）

| 批次 | 内容 | 主要改动面（预估） | 依赖 |
|---|---|---|---|
| B1 | P0-2 compaction 请求边界闭合（reporter outcome + hostWiring 双写） | `CompactionOrchestrator.ts`、`hostWiring.ts`、`requestBoundary.ts` 类型/单测 | 无 |
| B2 | P0-1 回合所有权（未闭合/挂起轮收口 + `startStreamTurn` 守卫 + 投影扫描未闭合轮）**并 P0-4 审批—回合—调用绑定（按 `(turn, toolCallId)` 恢复、结果归属校验、单挂起约束）** | `streamMessageTurnStart.ts`、`streamResume.ts` 共用 helper/审批映射、`pendingSuspensions.ts`、`EventLogRepair.ts`、inboxApproval 恢复入口 | 可与 B1 并行 |
| B3 | P0-3 提问超时不再执行工具、归因文案、提问/结算事件必落盘 | `agentInteraction.ts`、`toolActRound.ts`、`AskUserQuestionTool.ts`、`streamingLlm.ts`、`eventSanitize` 相关 | B2（避免重叠 turn 干扰验证） |
| B4 | P1-1 压缩收敛/估算口径/Tier3 预算/后台锁不阻断主请求/事件口径同源（**主体已实施 2026-12-15**） | `CompactionOrchestrator.ts`、`agentPreReasoning.ts`、token tracker 判定链 | 无 |
| B5 | P1-2 摘要单模板合并 + fallback 校验 + 历史摘要剥离 | `CompactionOrchestrator.ts`、`StructuredCompactionPrompt.ts` | B4 可并行 |
| B6 | P1-3 空 assistant 源头消除（**已实施 2026-12-15**） | `messagePersistence.ts` 谓词复用、流式收口/工具轮消息构造点 | 无 |
| B7 | P0-5（原 P1-4）Windows shell 写授权与工作区边界对齐（含 PowerShell）+ 审批前沙箱预检（**已实施 2026-12-15**） | `bashLandlockExec.ts`、`bashWindowsSandbox.ts`、`powershellWindowsSandbox.ts`、`BashTool.ts` 提示、权限/审批预检处 | 需先在 Windows 真机验证 Low IL 授权方案 |
| B8 | P2 项（环境快照/去重提示/口径对账/计划状态/**P2-4 拦截提示相关性**）（**P2-4/去重提示文案已实施 2026-12-15；环境快照/口径对账/计划状态待复核**） | 按既有 specs 增补 | B1–B7 之后 |
| B9 | **P1-6 PowerShell 安全门解析与口径**（引号感知、`try/catch` 块处理、门禁求值顺序统一、清理路径可行动、终态文案落盘）（**已实施 2026-12-15**，终态文案落盘仍待补） | `PowerShellTool.ts`（`:242-248`、`:490-525`、`:1129-1148`）、`powerShellStatementParser.ts`、`bashSecurityGate.ts` 提示、`ReActLoop.ts`（`:1293-1313`）、事件落盘 | 可与 B7 并行；清理路径需与 B7 对齐 |
| B10 | **P1-7 bash 引号可执行文件路径基命令解析**（引号感知首 token、含空格路径、回归用例）（**已实施 2026-12-15，提交 `19275bc87`**） | `commandNormalization.ts`（`:282-307`）、`commandNormalization.test.ts`、`bashSecurityGate.ts` 提示 | 可独立实施 |
| B11 | **P1-8 `media_delete` 路径域与审批提示对齐**（按工具路径域生成 roots hint、注册发卡前预检、工具发现/别名修正或补一等 workspace 删除能力）（**已实施 2026-12-15**） | `ToolExecutionService.ts`（`:388-402`、`:937-939`）、`permissionGate.ts`、`MediaPathGuard.ts`、`MediaDeleteTool.ts`、`approvalPreviewRegistry` | 依赖 P1-6/P0-5 清理路径决策；可与 B10 并行 |
| B12 | **P2-5 脚本级失败被 `[OK]` 掩盖**（脚本退出码规范 + 清理工具化，不做 stdout 文案分类）（**已实施 2026-12-15**） | 提示词/脚本模板、`BashTool`/`PowerShellTool` 结果说明、P1-8 工具方案 | 与 B11 联动 |
| B13 | **P0-6 审批过期收口**（过期时结案挂起轮/调用 + 事件日志 sessionState 迁移，与 B2 原语共用）（**已实施 2026-12-15**） | `inboxApproval.ts`（`convergeSessionAfterApprovalExpiry`）、`approvalExpiryCloseout.ts`、`facadeWiring.ts`、`SessionSuspensionRegistry` / turn 登记、状态机审计 sink | 与 B2 同批实施 |
| B14 | **P0-4 历史孤儿审批调用收割**（启动/加载/下一轮前扫描仅占位调用，对照 inbox `expired`/`replied` 状态收口，多挂起轮处置；幂等）（**已实施 2026-12-15**） | 复用 `approvalExpiryCloseout` 原语、事件日志扫描、`inboxManager` 只读查询、启动对账/会话加载钩子 | 依赖 B2/P0-4 绑定修复；优先回收本会话 3 条已批准未执行 + turn 4/16 |

**规范关联（避免重复造轮子）**：

- `.trae/rules/execution-contract.md`（`INV-EC-C1/C3/O6/B2/B4/O2`）
- `.trae/specs/request-boundary-events.md`（请求边界事件口径）
- `.trae/specs/compaction-retention-probe.md`（低保留探针，P1-1/P1-2 复用）
- `.trae/specs/long-task-suspend-resume.md`（挂起续跑，P0-1 复用）
- `.trae/specs/circuit-breaker-classification.md`（P2-1 复用）
- `.trae/specs/a1-fail-closed-pending-queue.md`（提问挂起投影与 `assistant/question`，P0-3 复用）
- 历史同类方案：`.trae/specs/session-mxaxhbevc6e723c708-root-cause-plan.md`（压缩收敛 R1）、
  `.trae/specs/session-mxbt7dyl9a56812e89-root-cause-plan.md`（回合/环境快照/去重）

---

## 5. 验收标准（总体）

1. **事件不变量（可用 fixture/回放脚本断言）**：
   - 每个已启动回合（除测试当时在途轮）均应有唯一 `turn/end`，无重叠启动、无孤儿未闭合 turn
     （本会话实际 14 个 `turn/start` / 12 个 `turn/end` / 10 次重叠，且 turn 4 永久未闭合）；
   - 按 `reason` 统计 `request/start` 与 `request/end` 1:1 配对（chat 与 compaction 均 0 缺口；本会话 83 条 compaction 缺 end）；
   - 审批项 ↔ `(turn, toolCallId)` 可回放绑定：审批批准后只能恢复所属回合的对应调用，且该调用必有最终 `tool/result`
     （本会话 callSeq 3452 批准后无最终结果）；
   - `assistant/question` 与结算状态在提问/超时路径各恰有 1 条事件（且 `pendingSuspensions` 投影能对账）。
2. **交互行为**：`ask_user_question` 600s 超时不再执行工具、不产生 `tool_error`、不触发 `all-tools-failed`；
   用户下一条输入不隐式开新回合并导致旧轮悬空；审批恢复不跨回合串线（P0-4）。
3. **压缩质量**：同规模会话中 Tier3 累计耗时与 60s 超时次数显著下降；`low_retention`、`still_over_budget`、
   `token_estimate_mismatch`、`rejected_no_reduction` 不再反复出现；摘要消息仅 1 个 `<system-info>` 且字段完整；
   `applied:true` 事件满足同口径 `after < before`（本会话出现 `before=138,337 < after=222,098` 却 applied 的反例）。
4. **历史清洗**：修复后同类会话 `history_sanitize` 丢弃空 assistant 趋近 0；仍丢弃时必须落事件（EC-B3）。
5. **工具写边界与审批**：同一工作区路径在 `file_write` 与 `bash`/`powershell` 下结论一致（`output/`、`01_work/` 可写，
   工作区外仍拒）；用户批准的 `output/` 内写/删命令执行成功（不得再被沙箱否决）；无新增安全面放宽的回归。
6. **PowerShell 安全门与清理路径（P1-6）**：
   - `python -c "... .write(...)"` 不再被 PowerShell 方法白名单误杀；引号外危险方法仍拒绝；
   - `try { … }` 的判定不因块内是否含 `Remove-Item`（分析器 ask）而分叉；同形语法结果一致；
   - 用户「清理」有可执行路径（批准后可删或明确告知仅用户手动）；终态「本轮无法继续…」可行动且可从事件日志重建。
7. **bash 引号路径与 `media_delete` 契约（P1-7 / P1-8）**：
   - `"D:\Python\Python313\python.exe" -X utf8 -c "…"` 的 `baseCommand` 为 `python`，不再出现 `python.exe""`；
     `"C:\Program Files\nodejs\node.exe" -v` 同样得到 `node`；
   - `media_delete` 的审批提示与 `MediaPathGuard` 允许目录同源（不得宣称会话工作区根可删）；
     越界路径不发审批卡（发卡前预检），允许目录内批准后执行成功；
   - `tool_search("delete file remove 删除文件")` 不再把工作区删除导向媒体目录工具（或新的一等删除工具可处理）。
8. **脚本失败可见性（P2-5）**：清理/验收脚本部分失败时以非 0 退出并触发工具 `[FAILED]`；
   不以 stdout 文案正则做状态判断；回归夹具覆盖“部分失败仍退出 0 的脚本”。
9. **审批过期收口（P0-6）**：审批 TTL 过期后事件日志包含 `inboxApproval expired` + `sessionState` 迁移 +
   挂起轮/调用结案 + 对应最终 `tool/result`；`pendingSuspensions` 投影为空；后续用户输入不产生重叠 turn。
10. **历史孤儿审批调用收割（P0-4 / B14）**：本会话 4 条仅有 `awaiting_approval` 占位的调用（491/1386/3452/4326）
    在启动/加载对账后均获得唯一最终 `tool/result`（3 条 `replied` 未续跑 → 未执行归因；1 条 `expired` → 过期归因）；
    未闭合 turn 4/16 按规则收口；二次运行幂等零新增；pending 卡不被误收。
11. **记忆摘要清洗与计数（P1-2 补遗 / P2-6）**：`rollupSummary` 写入 `memory.md` 前剥离 `<system-info>`/重复模板；
    连续累计 + 上卷/降级追加后 `processedTokens`/`processedToolCalls` 单调不减。
12. **门禁**：`bun run typecheck`（app/client）、相关单测、契约/回放测试通过；不改动既有行为等价测试的既有断言。

---

## 6. 诚实边界与待复核项

1. **本方案基于只读取证与源码复核；P1-6 / P0-5 / P1-7 / P0-6 / P0-4（B14）已实施并验证（见 §3 各节实施记录），其余批次（含 P1-8、P2-5、P2-6、`rollupSummary` 清洗）尚未实施。**
2. `assistant/question` 0 条落盘的两个候选原因（`messageId: undefined` 被 `sanitizeEvent` 整条拒绝，
   或 `ctx.appendStreamEvent` 未注入）**尚未单独复现**，需在 B3 中通过最小单测确认后再改。
3. Windows Low IL 下「工作区子树授权」的可行性/性能已由 P0-5 实施验证（按命令/脚本字面目标 + 既有文件+父目录授权，真机探针成功）；仍保留临时 WO ACE 直到下次启动清理的既有机制。
4. P1-1 的触发阈值/冷却参数（X% / K 次 / Y tokens）为建议值，应在回放本会话与既有基准样本上校准。
5. P2-2 的统计口径差异只确认了数值不一致，尚未完成字段定义核对；本项不应阻塞 P0/P1。
6. 会话事件流已停在 **seq 4337（18:44:19：审批 inbox `42702cbe` 过期 `inbox_expired_ttl`，会话元数据
   回写 `active` + `approvalExpiredAt/InboxId`；turn 16 仍无 `turn/end`、callSeq 4326 无最终结果）**；
   文中数字是固定快照。增量三/四（17:52–18:44）来自修复提交前的旧运行实例，需在重启应用后复测 P0-5/P1-6 路径。
7. 增量新增的 P0-4（审批—回合错配）与 P0-5 的「批准后被沙箱否决」已由事件/日志确证；
   P0-5 已实施，P0-4 的精确代码缺陷位置（例如 `findSuspendedTurn` 与 inbox 恢复项的数据结构）尚未逐行复核，
   需在 B2 实施前补一次源码走读。
8. P1-8 的 `media_delete` 路径域/审批提示/预检已定位到具体代码位置；修复方向（是否新增工作区删除工具 vs 仅收窄媒体工具）需产品取舍后再实施。
9. P1-7 已实施（`deriveBaseCommand` 引号感知首 token；回归用例通过，提交 `19275bc87`）；P2-4 的无关 HTTP 回执提示仍未改。
10. P0-6（审批 TTL 过期收口）已实施并提交 **`e46bfd3a4`**（最终 `tool/result` + `session/suspension{expired}` + 非合成 `turn/end` + `sessionState` 审计）；**仅覆盖未来过期**。P0-4 / B14 历史孤儿收割已实施（`approvalOrphanReaper.ts` + 启动/会话加载触发；本会话 4 条占位与 turn 4/16 可由收割器按 `replied`→未执行、`expired`→过期归因收口；pending 保留），**尚未在本会话真实事件上执行**（待重启应用/触发加载时生效）。
11. 全量复核（§1.10）已确认 3 条 `replied` 审批未执行（491/1386/3452）、`memory.md` 模板污染来自 `rollupSummary` 直拼；`processedTokens:0` 计数头根因待核对（P2-6）。事件流自 seq 4337 后无新增。
