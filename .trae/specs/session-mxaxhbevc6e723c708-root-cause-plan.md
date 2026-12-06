# 方案：`session_mxaxhbevc6e723c708` 根因治理（已实施）

> 状态：**P0–P2 已实施（2026-12-06）** —— P0 `267b97c0f`、P1 `67df31cb2`、P2 `22d36c7f0`；
> 后续收口 `946019765` / `959440913` / `f1def027c` / `d4d1920c5` / `f44133342`（见 §8）。
> 数据来源：会话 `C:\Users\csdnc\.pyapp\data\sessions\57971aa3\session_mxaxhbevc6e723c708`
> （`events.jsonl` / `messages.jsonl` / `session.json` / `memory.md`）+ 同进程运行日志 + 当前源码
> 复核口径：所有数字均可由上述两个文件重新统计；代码位置以当前分支为准。

---

## 0. 结论摘要（先看这三条）

1. **压缩策略不收敛**是本会话所有"卡住/变慢/丢上下文"的主放大器：
   一条 2 小时的会话里发生 **182 次压缩决策、161 次 trigger、150 次 applied（全是 Tier2）**、
   **182 次压缩锁获取**（日志每次双行）；而 Tier3（LLM 摘要）**0 次成功、5 次 60s 超时**。
   触发原因不是上下文真的满了，而是 **"消息数 > 50" 的兜底规则**在 token 仅占窗口 **30%–39%** 时强制 trigger。
2. **首包前完全没有用户可见反馈**：`ChatOrchestrator` 的心跳依赖 `sessionId`，而 `sessionId` 只在
   **第一个 chunk 到达后**才被赋值；看门狗也只在首包后启动。首个模型请求慢/挂起时（本会话 turn 2
   **turn/start → turn/end 约 300 秒**，用户消息到错误文案 332 秒），前端与聊天区都拿不到任何进度
   → 用户 4 次问"挂了没 / 请继续"。
3. **编排误触发**：用户说"可以了，仅仅是测试验证。"之后，系统仍启动了经典 PDCA 阶段链
   （`decision=stage-chain`）。根因是分流用的是 `recentUserText(session, 3)`（最近 3 条 user 文本拼接），
   被前一条 979 字的长提示词污染，判定为"复杂任务"；随后两次约 10 分钟的 PDCA 与主链路并行，
   最终只给出一句"阶段执行失败"。

> 今天已提交的 2 个修复（`85f9e9e6f` 推理错误归因、`c55c63e73` 压缩失败归因）只是**止血**，
> 本方案处理的是产生这些症状的**上游根因**。

---

## 1. 会话事实快照（可复核）

### 1.1 规模与模型

| 指标 | 值 |
|---|---|
| user 消息 / turn / tool 结果 | 12 / 17 / 501 |
| 工具数（本轮注入） | 63 |
| 主模型 | `deepseek-v4-flash`（DB `context_window=128000`） |
| 压缩模型 | 与主模型相同（`request/start reason=compaction` 未单独路由） |
| 会话时长 | 约 2 小时 |

### 1.2 失败与静默

| 现象 | 次数/时长 | 证据 |
|---|---|---|
| `reasoning_error` 收尾 | 5 次（用户可见同一文案 6 条） | seq 57/1407/2018/2342/2466；文案见 58/67/1408/2019/2343/2467 |
| 首轮 turn 2 静默 | turn/start→end **300s**；用户消息→错误文案 **332s** | seq 54 → 57；seq 1 → 58 |
| agent 工具审批等待 + 执行超时 | 约 454s + **300s**（无部分结果） | seq 1389/1390/1395/1404 |
| 用户催问 | "看着是执行的…"、"挂了没"、"好像挂了"、"继续"×3 | seq 59/2020/2056/2468/2423/3020 |
| 通用失败文案 | "编排任务执行失败：阶段执行失败" | seq 2017/2422 |

### 1.3 压缩（核心）

| 指标 | 值 |
|---|---|
| 压缩决策 | 182（trigger 161 / skip 20 / warn 1） |
| `compaction:applied` | 151（Tier1 1 / Tier2 **150** / Tier3 **0**） |
| 压缩锁获取 | **182 次**（每次日志双行：lock + orchestrator） |
| Tier3 超时 | 5 次（`COMPACTION_TIMEOUT_MS=60s`） |
| `context/compaction phase=failed reason=no_effect` | 4 次（seq 288/1411/1509/1571） |
| `session/summary` 事件 | 5 条，**content 全为空**（seq 1665/2325/2426/2471/3023） |
| `memory.md` | 全空（`processedTokens: 0`） |

触发样本（可直接对照日志）：

```text
decision=trigger ratio=0.337 rawInputTokens=23073 calibratedTotal=43184 maxTokens=128000
reason="message count 51 > 50 (token ratio 33.7% below warn, estimation may be off — forcing trigger for safety)"
```

即：**只用了 128k 窗口的三成，就因为"消息 51 条"被强制压缩**；每次 Tier2 只省 2%–22%，
下一轮工具结果又把消息数推回 50+ → 再触发 → 再压缩。工具型会话必然进入这个循环。

### 1.4 工具与能力暴露

| 现象 | 证据 |
|---|---|
| 同一 PDF 被 `file_read` 16 次（大量不同 offset/limit） | seq 363/2097/2263/2298/2448/2493/2550/2787/2936/3037/3069/3087/3095/3096/5222/5339 |
| loop-guard 误判"累计 5 次未获得新结论" | seq 3099（读取 offset 实际不同） |
| `tool_search "pdf 读取 解析 提取文本"` 未命中真正的读取工具 | seq 356：matches=`file_read, read_project_file, pdf, file_write, clipboard` |
| `pdf` 工具描述含"Reading an existing PDF is NOT supported here"却排在前列 | `PDFTool.ts` / `pdf.md` |
| `media_pdf_extract` 名不副实（只把页面转图片） | `PdfExtractTool.ts:26,184` |
| Windows 绝对路径被安全规则吃掉反斜杠 | seq 348：`非常规命令名（D:PythonPython313python.exe）` |
| 生图 400：`size 1088x1920` = 2,088,960 > 2,073,600 | seq 1446 |
| `aspectRatio: 9:16` 被忽略，返回 1024×1024 | seq 1446 之前、assistant 自述 seq 1561 |
| `n: 2` 只返 1 张，工具仍 success | seq 1561/1671 |

---

## 2. 问题 → 根因映射（总表）

| # | 症状 | 根因（代码层） | 优先级 |
|---|---|---|---|
| R1 | 每轮都在压缩、越压越碎、Tier3 永远超时 | `MESSAGE_COUNT_FALLBACK=50` 强制 trigger；反抖动未覆盖该分支；无收敛/降级态；无单飞 | **P0** |
| R2 | 首包/长等待"看着在执行但没反应" | 心跳与看门狗依赖首包后才有的 `sessionId`；无 `upstream_wait` 阶段事件 | **P0** |
| R3 | "可以了，仅仅是测试验证"仍启动 PDCA | 分流取最近 3 条 user 文本拼接，被历史长提示词污染 | **P0** |
| R4 | PDCA 失败只说"阶段执行失败" | 终态回执丢阶段名/错误/失败阶段；阶段迁移未事件化 | P1 |
| R5 | 读 PDF 要写 Python | 无"PDF→文本/章节"一等能力；`pdf` 工具描述误导；`tool_search` 排序偏向否定句 | P1 |
| R6 | 分页读取被判"重复空转" | 重读守卫 key 只含路径，不含 offset/limit | P1 |
| R7 | 合法 Windows 路径命令被安全拦截 | `splitSafely` 无条件把 `\` 当转义符 | P1 |
| R8 | 生图参数"声明了但没实现" | `aspectRatio` 仅透传、provider 未消费；`n` 不生效无补偿；`size` 无像素上限预检 | P2 |
| R9 | 压缩摘要/长期记忆永远为空 | Tier2 无摘要却仍写 `session/summary`；Tier3 无 fallback 摘要 | P2 |

---

## 3. 根因详述与修复方案

### R1（P0）压缩策略不收敛：把"消息数"当成"上下文超窗"

**证据**

- 决策理由逐字见 §1.3：`message count 51 > 50 ... token ratio 33.7% below warn`。
- `applied` 150 次全是 Tier2，节省率样本 2%/3.7%/8%/12.8%/22% —— 永远到不了目标窗口。
- Tier3 5 次 60s 超时、0 次成功；同一时段 `session_mxaxhbevc6e723c708` 有 13 次后台压缩启动、182 次锁获取。

**根因**

1. [`UnifiedTokenTracker.ts:152`](../../packages/tokenBudget/src/tokenBudget/UnifiedTokenTracker.ts#L152) `MESSAGE_COUNT_FALLBACK = 50`；
   [`UnifiedTokenTracker.ts:226-237`](../../packages/tokenBudget/src/tokenBudget/UnifiedTokenTracker.ts#L226-L237) 在 **ratio 30%–50%** 且消息数 > 50 时强制 `trigger`。
2. 同一文件 `antiFlapping` 只覆盖 `overWindow`（:209）与 `compact`（:239）两个分支，
   **没有覆盖 50 条兜底分支** → 连续压不动也会继续触发。
3. 压缩没有"收敛/降级"状态：Tier2 应用后如果仍超预算，下一轮继续 trigger，
   没有冷却、没有一次性硬截断、没有"已降级"提示。
4. 后台压缩无单飞：每次 turn finalize 都 fire-and-forget（[`streamMessageFlow.ts:1728`](../../app/src/chat/orchestrator/streamMessageFlow.ts#L1728)），
   上一轮未结束时下一轮可再启动；`compact()` 只有文件锁（TTL 120s），没有进程内 in-flight 去重。
5. 压缩模型与主模型相同，`COMPACTION_TIMEOUT_MS=60s`（[`CompactionOrchestrator.ts:119`](../../app/src/context/compaction/CompactionOrchestrator.ts#L119)）；
   慢模型上 Tier3 必然超时，且没有备用摘要模型/确定性降级摘要。

**根治方案（建议按 1→5 顺序）**

1. **改判据**：删除 `messageCount > 50` 的硬 trigger，改为：
   - 仅在 `estimateLowerBound === true`（估算不可信）时使用消息数作为**软信号**；
   - 软信号最多升级到 Tier1/2（毫秒级、无 LLM），**不得**直接触发 Tier3；
   - `antiFlapping` 覆盖所有 trigger 分支。
2. **加收敛态**：引入 `compactionState: normal | degraded`：
   - 连续 K 次（建议 2）`no_effect`/失败 → 进入 degraded，冷却 N 轮或 T 分钟；
   - degraded 期间：只做一次确定性截断到目标窗口（落 `context/compaction{phase:'truncated'}`），
     不再每轮跑 Tier3；给用户一次可见说明（含可换模型的建议）。
3. **单飞与优先级**：`compactSessionInBackground` 增加 per-session in-flight 标记；
   新用户输入到达时，若后台压缩仍在跑，**取消或跳过**（后台压缩永远不得阻塞/竞争主请求）。
4. **摘要模型独立路由**：给"压缩/摘要"单独的任务路由（用户可在模型管理配置），
   超时可配置；失败时按顺序 fallback（摘要模型 → 主模型 → 确定性提取式摘要）。
5. **Tier2 不再写空摘要事件**：只在摘要非空时写 `session/summary`（见 R9）。

**验收**

- 单测：`decideCompaction` 在 `ratio=0.33, messageCount=80` 时返回 **skip/非 Tier3**；
  `antiFlapping=true` 时任何分支都 skip。
- 回放本会话事件，压缩 trigger 次数从 161 降到"窗口真实超限次数"量级（建议 fixture 断言 ≤ 10）。
- 不再出现同一 session 连续 60s Tier3 超时；`session/summary` 空事件为 0。

---

### R2（P0）首包前零反馈：心跳与看门狗都"等第一个 chunk"

**证据**

- 首轮：user → 审批 → turn 2 start（+32s）→ **+332s 才出现 turn/end**；中间只有 title 事件。
- 用户在同一条错误出现后 4 秒问"看着是执行的，但前端好像没有反应"。

**根因**

1. [`ChatOrchestrator.ts:1486-1515`](../../app/src/chat/orchestrator/ChatOrchestrator.ts#L1486-L1515)：
   `let sessionId: string | undefined;` 只在第一个 chunk 到达后赋值；心跳分支 `if (sessionId !== undefined)`，
   所以**首包前永不补发**。
2. 同一段 `watchdog.start(sessionId)` 也只在首包后调用（:1527）⇒ 首包挂起时看门狗根本没启动。
3. 聊天区没有 `upstream_wait` 阶段事件；SSE `: heartbeat` 只证明"连接活着"，不说明"在等哪个模型"。

**根治方案**

1. `sessionId` 用 `options?.sessionId`（或 turn 上下文）**在 turn 开始时初始化**，首包到达后再校准。
2. `watchdog.start()` 移到 turn 开始（有 sessionId 即可），首包不再决定安全网是否存在。
3. 请求发出即发一条用户可见 status：`⏳ 正在请求模型（provider/model），已等待 Ns`；
   此后心跳文案区分"仍在等模型响应"与"工具执行中"。
4. 阶段事件补齐：`request/start` 已存在但只落库；增加前端可见的 `upstream_wait` / `compaction` 阶段
   （不落模型请求、不占上下文）。
5. agent 类长工具：透传子代理进度；超时返回**部分结果 + failureKind**，而不是空失败（见 R2-b）。

**验收**

- 用"首包延迟 90s"的 stub provider 跑集成测试：断言至少出现 2 条 status chunk，且 watchdog 已启动。
- 回放本会话：首轮 332s 静默窗口内应有 ≥6 条可见心跳（45s 间隔）。
- 现有 `TurnLivenessWatchdog` 单测零改动仍绿。

---

### R3（P0）PDCA 误触发：用"最近 3 条 user 文本"做复杂度分流

**证据**

- 用户 seq 1662："可以了，仅仅是测试验证。"（12 字）
- 紧接着 seq 1678：`assistant/pdca_workflow decision=stage-chain stage=plan status=started reasons=[complex-or-dangerous]`。
- 之后 1681–1685 连续出现"我执行…""我重新执行一次…"的阶段步骤文本；用户 seq 1703 问"你现在在 liri 中跑，你觉得还有痛点？"，seq 2020 问"哥们，你是挂了没？"。

**根因**

- [`pdcaLaunch.ts:247`](../../app/src/chat/manager/pdcaLaunch.ts#L247) `lastUserContent = recentUserText(session, 3)`；
- [`sessionAccessors.ts:135-144`](../../app/src/chat/manager/sessionAccessors.ts#L135-L144) 把最近 3 条 user 消息**换行拼接**；
- 前一条是 979 字的生图提示词 ⇒ 拼接结果 > `maxSimpleTaskLength=60` ⇒ `classifyTaskComplexity` 判为 complex
  ⇒ 不走 fastPath ⇒ 启动经典阶段链。
- 同理，`streamFinalize.ts:245` 也用 3 条拼接做"裸会话升级"，存在同类误判。

**根治方案**

1. **分流只读本轮**：复杂度/危险意图判定改为"最后一条 user 消息"（`recentUserText(session, 1)`）；
   3 条拼接只用于 `description`/goal 上下文，不参与准入。
2. 对"确认/收尾/提问"类短句增加**显式否定**：含"可以了/就这样/仅仅是测试/继续/为什么"等收尾或问答意图时，
   不启动 PDCA（结构化意图标记，不用标题字符串判状态）。
3. PDCA 启动前先做**互斥检查**：同一会话已有活动编排（PDCA/研究模式/子代理）时，新输入按
   `steer/queue/abort` 显式归类（对齐 INV-EC-C1），不得并行再起一条链。
4. `streamFinalize` 的裸会话升级同样改为本轮消息，并补测试。

**验收**

- 单测：`recentUserText` 前一条 1000 字 + 当前"可以了" ⇒ `shouldUsePlanDrivenLoop` 判 simple / 不启动 PDCA。
- 回放 fixture：seq 1662 之后不再出现 `pdca_workflow decision=stage-chain`。
- 已有 `routing` / `fastPath` 用例零改动仍绿。

---

### R4（P1）PDCA 终态回执丢失失败原因

**证据**

- seq 2017 / 2422：`❌ 编排任务执行失败：阶段执行失败。可重新发送需求重试。`
- 两次 `assistant/pdca_workflow` 都只有 `stage=plan started`，没有阶段失败明细事件。

**根因**

- [`PdcaLauncher.ts:1192`](../../app/src/chat/launchers/PdcaLauncher.ts#L1192) 在 `s.phase==='failed'` 时固定塞 `error: '阶段执行失败'`，
  没有从 `s.stages` 取第一个 failed 阶段的 `id/name/error/lastError`。
- 阶段迁移只落 `state/transition(machine=plan)`，用户可见事件里没有失败阶段。

**方案**

1. 终态回执：`error` 改为"失败阶段 <name>：<真实错误首行>"，并附 `taskId` + 可恢复入口。
2. 阶段失败时落 `assistant/pdca_workflow`（`status=failed, stage=<name>, error`），与终态回执同源。
3. 不做"重发需求"这种无信息提示；若可重试，给出明确命令/按钮。

**验收**：失败 fixture 断言回执包含阶段名与错误；前端不再出现无原因的"阶段执行失败"。

---

### R5（P1）文档读取能力缺失：读 PDF 必须写 Python

**证据**

- 用户 seq 2039 直接问："为什么你在读取 pdf 这类的文件时，会需要写代码来解析？而不是直接读取？"
- 模型先 `bash + pypdf` 写脚本、又尝试 `python -c`（seq 26/36/46/322/337/370/377/386）。
- `tool_search "pdf 读取 解析 提取文本"`（seq 354/356）返回
  `["file_read","read_project_file","pdf","file_write","clipboard"]`，**没有 `media_pdf_extract`**。
- `pdf` 工具描述逐字："Reading an existing PDF is NOT supported here: use file_read…"
  （[`PDFTool.ts:443-451`](../../packages/tool-office/src/tool-office/PDFTool.ts#L443-L451)）。
- `media_pdf_extract` 实际只做"页面转图片"（[`PdfExtractTool.ts:26,184`](../../packages/tool-media/src/tool-media/PdfExtractTool.ts#L26)），
  不能给文本；`file_read` 能把 PDF 转文本（seq 364 返回正文），但没有页/章节契约。

**根因**

1. **能力缺口**：没有"PDF → 文本/Markdown（带页/章节/分页）"的一等工具；
   现有两个工具一个"只出图"，一个"只说不支持读取"。
2. **发现链路**：
   - `tool_search` 按"覆盖率优先 + 名称/描述命中"打分（[`ToolSearchTool.ts:117-144`](../../app/src/tools/ToolSearchTool/ToolSearchTool.ts#L117-L144)），
     `pdf` 的描述里含 "read" 与 "PDF"，反而比真正的读取工具得分高；
   - 中文桥只把 `pdf→pdf`、`读取→read`，没有 `提取/解析/章节/页码`（[`keywordBridge.ts:20-102`](../../app/src/tools/ToolSearchTool/keywordBridge.ts#L20-L102)）。
3. **读取工具无分页语义**：模型只能用行 offset 试探，反复读同一 PDF（17 次），触发 loop-guard。

**方案（分两步）**

1. **先修发现与描述（小改动）**
   - `media_pdf_extract` 更名/别名区分为 `pdf_render_pages`（语义 = 页面转图片），
     避免"extract"被理解为"提取文本"；
   - `file_read` 描述明确写"支持 PDF 自动转文本；可用 page/pageRange 分页"；
   - `tool_search` 对**否定句**降权（`NOT supported` 之后的词不计正向命中），
     并补中文词表：提取、解析、章节、页码、目录。
2. **再补一等能力（核心）**
   - 新工具 `doc_read`（或扩展 `file_read`）：
     - 输入：`path` + `page`/`pageRange`/`chapter`；
     - 输出：`text` + `pageRange` + `totalPages` + `toc`（章节名/起始页）+ `truncated`；
     - 支持 **map-reduce**：超长文档按章节切块 → 逐块摘要/要点 → 全局摘要，带原文页码引用。
   - 系统提示词增加"长文档优先 doc_read，禁止 bash+python 造轮子"。

**验收**

- 用本会话的 458 页 PDF 做基准：模型无需写 Python，`doc_read` 在 ≤5 次调用内拿到目录 + 指定章节正文。
- `tool_search "pdf 读取 提取 章节"` 第一条是读取工具。
- `pdf` 工具仍只负责生成，不再出现在"读取"检索首位。

---

### R6（P1）重读守卫把"分页读取"判成"空转"

**证据**

- seq 3099：`你已反复读取/搜索同一资源（file_read: ...Agentic_Design_Patterns_Complete.pdf，累计 5 次）未获得新结论`
- 实际调用 offset/limit：`{limit:200}`、`{limit:60}`、`{offset:1,limit:40}`、`{limit:30,offset:41}`、
  `{limit:40}`、`{limit:25,offset:1}`、`{offset:120,limit:45}`、`{offset:1600,limit:8}`、`{offset:300,limit:6}`、`{offset:600,limit:6}`。

**根因**

- [`toolResultPostProcess.ts:318-327`](../../app/src/chat/toolResultPostProcess.ts#L318-L327)：
  `resource` 只取 `file_path` / `path` / `pattern` / `query`，**不含 offset/limit**；
  `key = name:resource` ⇒ 任何分页读取都累计到同一计数器。

**方案**

1. key 纳入分页/检索参数：`offset`、`limit`、`page`、`pageRange`、`outputMode`、`include`。
2. 更稳妥：以"参数签名"（JSON 稳定序列化）为 key，只有**完全相同**的读取才算重读。
3. 保留现有"有新产物即重置"的 F8 逻辑；补充单测：不同 offset 的 6 次读取不得触发 steering。

**验收**：新增用例覆盖"同路径不同 offset ⇒ 不触发"；"同路径同参数 5 次 ⇒ 触发一次"。

---

### R7（P1）Windows 路径被安全规则误伤

**证据**

- seq 348 的 steering 原文：`非常规命令名（D:PythonPython313python.exe）`，
  而真实命令是 `D:\Python\Python313\python.exe "<script>"`（seq 322/337/355）。
- 同时 seq 103（只读 `Select-String ... $($_.LineNumber)`）被 `$()` 规则拦截，模型改用 grep。

**根因**

- [`compoundReadOnly.ts:166-174`](../../packages/infra/src/security/compoundReadOnly.ts#L166-L174)：
  普通态遇到 `\` 无条件"转义下一个字符"（POSIX 语义），在 Windows 上把 `\P`、`\2` 吃掉，
  导致命令名变成 `D:PythonPython313...`，再被 :286 的"裸命令名"规则判为非常规。
- `$` 分支（:184-191）只放行白名单变量，PowerShell 的 `$()` 一律拒绝；对只读命令来说是额外摩擦
  （不过本轮已给出可照抄替代写法，属可接受，降到 P2）。

**方案**

1. `splitSafely` 增加平台分支：`win32` 下 `\` 视为字面字符（除非在引号内且显式转义），
   `linux/mac` 保持现有语义。
2. 命令名校验只取**basename**（`D:\...\python.exe` → `python`），路径前缀不参与"非常规"判定；
   仍保留"带路径的命令需审批"的安全语义（审批而非硬拒）。
3. 补 Windows 路径用例：`D:\Python\Python313\python.exe script.py`、`C:\Program Files\nodejs\node.exe -v`。

**验收**：上述命令不再 `safety_blocked`；Linux 转义语义用例零改动仍绿。

---

### R8（P2）生图参数契约"声明了但没实现"

**证据**

- `AIProvider.ts:46-47` / `ImageGenerateTool.ts:51-55` 都写 `aspectRatio` "优先级高于 size"；
- `OpenAIProvider.generateImage`（:716-721）只发送 `size`，**完全没有 aspectRatio 分支**；
- 会话实测：`aspectRatio:"9:16"` + 无 size → 返回 1024×1024（方形）；
- `size:"1088x1920"`（2,088,960 像素）→ 服务端 400 `width * height must not exceed 2073600`；
- `n:2` → 只返回 1 张，工具 success（B2 已补"请求 2 实际 1"的回显，但没解决行为）。

**方案**

1. **参数归一化层**（建议放在 `ImageGenerationRouter`，provider 无关）：
   - `aspectRatio → size`：按基准面积计算并对齐到 64 的倍数；
   - 提供可选 `imageCapabilities`（支持尺寸/最大像素），有则按能力收敛，无则不臆造；
   - 调用前校验像素上限，超限直接返回可行动错误，不浪费一次计费调用。
2. **`n` 语义**：
   - 方案 A（建议）：provider 返回少于 n 时，在**明确告知用户会产生额外费用**的前提下补足；
   - 方案 B：不补足，但返回 `degraded:true` + 明确建议（当前 B2 的加强版）。
   - 二选一需要产品决策（见 §5）。
3. provider 契约测试：对 `aspectRatio/size/n` 的映射做表驱动单测，避免"接口声明 ≠ 实现"再次发生。

**验收**：`aspectRatio:9:16` 在支持该比例的 provider 上得到竖幅；`size` 超限在本地即被拒；
`n` 行为与产品决策一致，且回执不再出现"静默降级"。

---

### R9（P2）压缩摘要/长期记忆永远为空

**证据**

- 5 条 `session/summary`，`content=""`（seq 1665/2325/2426/2471/3023）；
- `memory.md` 全空；
- Tier3 0 次成功（全部 60s 超时）。

**根因**

- [`compactionCommit.ts:125-141`](../../app/src/chat/orchestrator/compactionCommit.ts#L125-L141)：
  只要 `deriveCompactionFold` 返回（Tier2 的 summary 本来就是空串），就写 `session/summary`；
- Tier3 失败后没有确定性摘要 fallback ⇒ 长会话没有任何语义摘要。

**方案**

1. 仅当 `summary.trim()` 非空时写 `session/summary`（Tier2 只写 `context/compaction` 区间）。
2. Tier3 失败 fallback：生成**确定性提取式摘要**（关键路径/命令/决策/待办，带区间），
   标注 `summaryKind: 'extractive'`，让重启后可恢复语义而不造假。
3. 补测试：Tier2 不产生空 summary 事件；Tier3 失败时 memory 仍有非空摘要。

---

## 4. 实施批次与依赖

| 批次 | 内容 | 依赖 | 风险 |
|---|---|---|---|
| **P0-A** | R1 压缩收敛（判据 + 反抖动 + 收敛态） | 无 | 中：改动压缩策略，需 fixture 回放 |
| **P0-B** | R2 首包前反馈（sessionId 初始化 + 看门狗前移 + status） | 无 | 低：纯观测/状态 |
| **P0-C** | R3 PDCA 分流只读本轮 + 互斥 | 无 | 低：单函数判定 |
| P1-A | R4 PDCA 终态 + 阶段事件 | P0-C | 低 |
| P1-B | R6 重读守卫 key | 无 | 低 |
| P1-C | R7 Windows 路径安全 | 无 | 中：安全规则，必须补负向用例 |
| P1-D | R5 文档读取（先发现/描述，后 doc_read） | 无 | 中：新工具/提示词 |
| P2-A | R8 生图参数归一化 | 产品决策 | 中 |
| P2-B | R9 摘要事件与 fallback | P0-A | 低 |

建议先做 **P0-A / P0-B / P0-C**：三者互不依赖，且直接决定"慢、卡、误触发"三个用户感受。

---

## 5. 需要产品决策的 3 个选项（2026-12-06 已按建议裁定并落地）

1. **`n` 不生效时是否自动补足**：**不补足 + 明确告知**为默认；自动补足由 `IMAGE_GEN_AUTO_TOPUP=true` 显式开启（`946019765` → `d4d1920c5` 默认关）。
2. **压缩降级后的行为**：**硬截断一次到目标窗口 + 提示**（degraded 冷却，不再每轮跑 Tier3）（`267b97c0f`）。
3. **PDCA 自动启动范围**：**仅显式任务型指令**；收尾/确认/问答类短句一律不启动（`267b97c0f`）。

---

## 6. 已修复 / 不重复处理（避免重复劳动）

| 项 | 状态 |
|---|---|
| 推理错误统一"网络异常"、缺 provider | 已修（`85f9e9e6f`） |
| 压缩失败误报"Tier1/2/3 均无效果" | 已修（`c55c63e73`） |
| `image_analysis` 空描述当成功 | 已修（B2，`isEmptyVisionDescription`） |
| `file_read` 不存在时 `isError=false` | **设计如此**（`failureKind=not_found` 已是如实归因，不改） |
| `image_generate` 空产出归因 | 已修（B2） |

---

## 7. 验证矩阵

| 层 | 手段 | 覆盖 |
|---|---|---|
| 单测 | `decideCompaction` / 心跳首包前 / PDCA 分流 / 重读 key / Windows 路径 / 生图归一化 | 每个根因至少 1 个"修复前必失败"用例 |
| 集成 | stub provider（首包延迟 90s、Tier3 超时）+ 会话回放 | 可见心跳、压缩触发次数、无空摘要 |
| Golden | `bun run contract:golden` | 四标本读数不退化 |
| 真机 | 用本会话同型 PDF + 同模型重跑 | 不再写 Python 读 PDF；无 5 分钟静默；无 PDCA 误触发 |

## 8. 实施记录（2026-12-06）

| 根因 | 状态 | 落地提交 / 证据 |
|---|---|---|
| R1 压缩收敛（消息数软信号 + degraded 硬截断 + 单飞 + 摘要模型路由） | ✅ | `267b97c0f`（P0）、`f1def027c`（summary 路由）、`app/tests/context/compactionConvergence.test.ts` |
| R2 首包前反馈（sessionId 先播种 + 看门狗前移 + 准备/等待心跳） | ✅ | `267b97c0f`、`f44133342`（Agent 长工具部分进度回传）、`app/tests/chat/orchestrator/streamHeartbeat.test.ts` |
| R3 PDCA 分流只读本轮 + 收尾短句不编排 | ✅ | `267b97c0f`（`routingUserContent` / `isConversationalClosing`）、`app/tests/chat/taskIntent.test.ts` |
| R4 PDCA 失败归因点名阶段 | ✅ | `67df31cb2`（P1） |
| R5 PDF 读取链（file_read 分页 + 描述正名 + tool_search 否定句/中文词表） | ✅（一等 `doc_read` 未单列，按"扩展 file_read"落地） | `67df31cb2`（P1） |
| R6 重读守卫 key 纳入分页参数 | ✅ | `67df31cb2`（P1） |
| R7 Windows 路径安全（反斜杠字面量 + basename 判定） | ✅ | `67df31cb2`（P1） |
| R8 生图参数（aspectRatio 归一化 + 像素上限预检 + n 默认不补足） | ✅ | `22d36c7f0`（P2）、`959440913`（max_pixels）、`946019765`/`d4d1920c5`（n 语义） |
| R9 空摘要事件 + 提取式摘要兜底 | ✅ | `22d36c7f0`（P2） |

> 原"只出方案、不实施"的边界已失效：本轮（以及同日更早批次）已按 §4 批次全部落地。
