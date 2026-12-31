# session_my4y4ezt932923542e 会话分析与问题修复（2026-12-31）

## 1. 分析范围与证据

- 目标会话：`session_my4y4ezt932923542e`（legacy 会话，`C:\Users\csdnc\.pyapp\data\sessions\57971aa3\session_my4y4ezt932923542e`）。
- 只读分析：会话事件（~6,150 事件 / 17 turn）、`session.json`、`messages.jsonl`、daemon 日志及会话产出的复核报告 `output/session-pain-points-recheck-20261231.md`；未改写用户会话数据。
- 真机目录佐证：`session_my28dbtof392e026fc` 的 `events.jsonl` 4,444,547 B（5349 行，seq 唯一空洞 5329→5332）、`events.idx` 19 条；隔离产物 78.82 MB `.bak-oversized-*` + 74.58 MB `.oversized-*.jsonl`；`session_my6pksam3f71d141f2` 残留 10.87 MB `events.jsonl.quarantine-*.tmp`。

## 2. 已确认并修复的问题

### #2786 隔离产物无回收路径（含残留 `.tmp`）

- 根因：`oversizedEventLineQuarantine` 只写 `<file>.bak-oversized-<ts>` / `<file>.oversized-<ts>.jsonl`，失败路径不清理 `<file>.quarantine-<ts>.tmp`；全仓无 TTL/目录清扫。
- 修复：
  - 新增 `cleanupQuarantinedEventArtifactsForFile` / `cleanupQuarantinedEventArtifactsInSessionsRoot`，按 mtime 清理过期产物（备份/外置行 7 天，残留 tmp 1 小时），失败路径同时回收临时文件；
  - `EventLogRepair.ensureRepairChecked` 会话修复时顺手清扫；
  - `SessionGateway.initialize` 启动时异步清扫 sessions 根（不阻塞启动）。
  - 单测：`app/tests/session/oversizedQuarantineCleanup.test.ts`。

### #2788 已中止回合仍触发长任务信号自动接管

- 根因：`streamMessageToolLoop` 在工具轮收尾时仅排除 `awaiting_approval`，未排除 `aborted` / `system_aborted`；会话 11:32:13Z 的请求关闭触发系统中止后，仍执行 `onLongTaskSignal`（pendingTodo=3/consumed=15），关闭 turn 16（`superseded_by_auto_takeover`）并在关闭中的 daemon 上启动 turn 17。
- 修复：`terminationOutputCore` 新增 `isAbortTerminationReason()`（复用既有状态词汇）；`streamMessageToolLoop` 排除中止类终止原因后再分流长任务信号。
- 单测：`app/tests/chat/orchestrator/streamMessageToolLoop.test.ts` 新增 `aborted` / `system_aborted` 两例；相关 4 文件 34 pass / 0 fail。

### #2787 隔离重写后不失效 events.idx + idx seek 缺行首校验

- 根因：`EventLogRepair` 隔离分支仅 `resetTailState + clearSnapshotCache`，不删除 `events.idx` 也不重置内存索引；`clearSnapshotCache` 不触碰 idx；`findIdxStartOffset` 直接返回 `byteOffset`，未校验行首。
- 修复：
  - 新增 `eventLogRepairState.ts`：`resetTailState` 同步重置 tail/idx 内存状态（`idxEntries/idxLoaded/idxEntriesLoaded/idxTailSeq/idxBytesTotal/idxBatch*/readBoundary` 等）并删除 `events.idx`；
  - `findIdxStartOffset` 增加 `isLineStart(byteOffset)` 校验，失败回退全扫；
  - `EventLogRepairDeps.resetTailState` 支持异步并 await。
  - 单测：`app/tests/session/quarantineIdxInvalidation.test.ts`（覆盖隔离行位于索引区间之前、非法 byteOffset 两种场景）。

### #2789 隔离产物清理缺少周期调度

- 根因：仅 `SessionGateway.initialize` 启动一次 + `EventLogRepair` 单会话读取时清扫，常驻 daemon 中超期产物没有释放上限。
- 修复：`runArtifactRetention()` 纳入 `cleanupQuarantinedEventArtifactsInSessionsRoot`（复用既有 5 分钟 `ensureArtifactRetentionScheduler` 节拍），新增报告字段 `quarantineArtifacts`；测试注入 `dirs` 时须显式注入 `sessions` 避免误扫生产。
- 单测：`oversizedQuarantineCleanup.test.ts` 新增 `runArtifactRetention` 周期路径清理断言。

### #2790 events.idx 因重启丢失部分批而永久断档

- 证据：目标会话 `events.jsonl` 8126 行 seq 1–8126 完全连续，但 `events.idx` 存在 `4711→5478`、`5733→6136`、`7159→7168` 三处断档；根因是批量计数仅在内存、进程退出丢弃部分批，重启后新批从当前 seq 起，旧未索引尾部永久成空洞。
- 修复：新增 `eventLogIdxRepair.ts`：
  - 加载 idx 时校验首段/连续性/尾部；连续但落后于事件尾时把未索引尾部重新装回内存批（`idxBatchStartSeq/Offset/Count`），续满 256 后自然合并落盘（保持既有 `readBySeq`/锚点契约）；
  - 首段缺失/中间断档/索引超前时原子重建完整 idx；
  - idx 完全缺失保持既有"续页锚点/逐行"降级语义，不在读路径重建整表。
- 单测：`eventIdxGapRepair.test.ts` 覆盖跨重启部分批续折与历史中间断档重建；`tests/session` 全量通过。

### #2791 大仓库根 Windows 写隔离 icacls 整树传播超时

- 证：目标会话在 `E:\PY\Documents\CODES\PY_APP`（约 48 万文件）下 `bash`/`powershell` 全部 `sandbox_denied: init`（`icacls 超时 120s`），会话只能退回 file_read/grep。
- 修复：新增 `windowsGrantTargetFilter.ts`（有界 BFS 扫描，默认阈值 10,000 条目，仅缓存超大判定）；`runWithWindowsWriteIsolation` 在授权前过滤超大目标，仅保留命令推导写目标/受管落点，跳过项记录日志；未覆盖写由 MIC fail-closed 拒绝。
- 单测：`windowsGrantTargetFilter.test.ts` 覆盖有界扫描与 PowerShell 写隔离过滤超大 cwd；真机主仓扫描 root 判定为超大并仅保留 `output`/`app/src` 等具体目标。

### #2792 长任务提示重启后重复且覆盖正文

- 证据：模板提示在目标会话出现 3 次（seq 4742/7164/8120），且 `isTaskMessage:false` 覆盖默认任务标记 ⇒ 进入模型上下文/与正文答案混淆；`_longTaskHinted` 仅为进程内 `Set<sessionId>`。
- 修复：`SessionMetadata` 增加 `longTaskHinted`（模型/类/`UnifiedSession` 同步 + `fromJSON` 显式保留）；`onLongTaskSignal` 跳过已提示会话、持久化 metadata，提示以 `{ taskType:'pdca-mode', isTaskMessage:true, longTaskHint:true }` 投递。
- 单测：`longTaskRoutingHint.test.ts` 新增跨重启不重复与任务消息标记两例。

### #2793 确定性摘要把最后一条短追问当任务目标

- 根因：`buildExtractiveSummary` 取折叠区间最后一条用户消息；长会话中常是「请继续/你中断了？」。
- 修复：改取折叠区间内信息量最大的用户消息作为任务目标，避免短追问覆盖真实目标。
- 单测：`compactionExtractiveSummary.test.ts` 新增「真实目标 + 短追问」回归；区间重叠经 `mergeCompactionRanges` 归一（最新区间优先）确认非重复计入缺陷。

### #2794 readMarkdownDetail 无大小上限

- 修复：`notebook-store.ts` 增加 `MAX_MARKDOWN_DETAIL_BYTES = 10MB`，超限抛 413 `MarkdownNoteError`；列表扫描命中超限文件时按既有单文件跳过语义处理。
- 单测：新增 `notebookReadMarkdownSize.test.ts`。

## 3. 复核后未作为缺陷提交的项

- **报告堵点 B（seq 空洞导致 kernel 读链硬报错）**：实测当前 `migrateLegacyEventsToKernel` 写入时省略旧 seq、由 `JsonlSessionPersistence` 重新连续分配（`nextSeq`）；对 `session_my28` 5349 事件迁移后 kernel 读链 `count=5349, lastSeq=5349, gaps=[]`，**未复现**该问题，不提交缺陷 issue。
- **报告堵点 D（元层面运行观察）**：全盘递归扫描、轮次预算偏紧、依赖阻断降级、探针脚本预算属体验/编排策略建议（当前 `MAX_PROBE_SCRIPTS_PER_SESSION` 已为 30）；记录为后续独立评估项。
- **第三轮元层面项**：探索预算偏紧（STEERING）属编排策略；Windows `findstr` 对 UTF-8 中文失效属平台工具/环境限制（`grep/rg` 不可用时可用 node 脚本或内置 grep 工具）；均不改代码。
- **会话尾部中断**：11:32:13Z 的外部请求关闭 + 11:32:16Z graceful shutdown 导致 turn 16/17 收口与 PDCA `pdca_mybhi228` 重启回执；其中“中止后仍自动接管”已作为 #2788 修复，其余为重启运行态收尾。

## 4. 验证

- 相关回归：`app/tests/session` 中隔离/索引/修复/存储/迁移 8 文件共 **54 pass / 0 fail**；`tests/session` 全量 **1063 pass / 0 fail**（227 files）；
- 第三轮定向回归：longTaskRouting/pdcaLaunch/manualCompaction/compactionExtractiveSummary/notebook 相关 9 文件 **55 pass / 0 fail**；
- 中止升级回归：`streamMessageToolLoop` + longTask 相关 4 文件 **34 pass / 0 fail**；
- 工具侧回归：`windowsGrantTargetFilter` / `bashWindowsSandbox` / `powershellWindowsSandbox` / `worktreeGitSandboxTargets` 等定向通过；全 `tests/tools` 存在与本次无关的存量失败（媒体/ffmpeg/工具 schema 等）；
- `service` / `tool-runtime` / `app` typecheck 通过；`lint-architecture` 通过（R04 文件行数合规）。
