# 重复导出类分类清单（DC-0 初版，2027-01-02）

- 状态：DC-0 分类完成（48 组全覆盖；按包边界/活跃消费者分类）；同包 5 组已逐项补齐 owner/reason/reviewBy=2027-06-30（2027-01-02）
- owner：core-skeleton-governance；复审：2027-06-30
- 依据：生产源码扫描（app/src + client/src + packages/*/src，6092 文件，48 组同名导出类；2027-01-02）
- 门禁：`duplicateExportClasses.test.ts` 只拦“同包新增同名”；跨包同名当前允许

## 1. 同包重复 5 组（已进基线；逐项 owner/reason/reviewBy=2027-06-30）

| 类名 | 文件 | 结论/下一步 |
|---|---|---|
| `PerformanceAnalyzer` | packages/infra/src/monitoring/performance、packages/infra/src/performance | 旧实现 @deprecated 但仍被 CLI/DataArchivalStrategy 引用；DC-1 迁移消费者后删除旧实现 |
| `CacheManager` | packages/infra/src/performance/CacheAndLazyLoading.ts、packages/infra/src/utils/cache.ts | 两套缓存实现；utils 被广泛引用，DC-1 评估合并/删除 |
| `KeybindingManager` | app/src/keybindings/keybindingManager.ts、keybindings.ts | V1/V2 双实现均活跃（actions.ts 用 V1，index 导出 V1/V2 别名）；DC-1 合并或明确命名 |
| `ToolManager` | app/src/tools/ToolManager.ts、app/src/tools/core/ToolManager.ts | 主管理器 + CC 兼容包装，均活跃；DC-1 评估收敛 |
| `ErrorBoundary` | client/src/components/views/image、client/src/components/views/office/components | 两个 UI 本地错误边界，按 UI 域隔离；可保留，DC-1 仅复核命名 |

> 2027-01-02：5 组均已登记逐项 `owner` / `reason` / `reviewBy=2027-06-30`，`duplicateExportClasses.test.ts` 强制校验；`reviewBy` 到期前完成 DC-1 内容比对/合并或评审续期。

## 2. office 系列跨包同源候选 28 组（DC-1 待内容比对）

- office vs office-calendar（6）：`AIScheduleIndex`、`CalendarError`、`CalendarMerger`、`CalendarTool`、`ICalParser`、`ScheduleHook`
- office vs office-doc（16）：`OfficeAuditLogger`、`DocChannelHandler`、`MCPRequestQueue`、`DocError`、`DocLifecycleService`、`DocumentGraph`、`ExecutionGuardian`、`OfficeFileChangedError`、`OfficeCliInstallServiceImpl`、`DocOrchestrator`、`DocOrchestratorProvider`、`RemoteTemplateRegistry`、`TemplateEngine`、`TemplateMarketplace`、`DocWorkflowProgressEmitter`、`DocWorkflowProvider`
- office vs office-mail（6）：`EmailConfigService`、`EmailReader`、`EmailSender`、`EmailTool`、`MailChannelHandler`、`MailError`
- 结论：office 拆分后的旧包同源候选；当前跨包门禁允许。DC-1 优先逐组比对内容，合并/改名/标记领域隔离（owner：office 系列各包）。

## 3. 跨领域同名 15 组（DC-2 待复核）

- `SessionMemoryManager`、`CommandManager`、`HeartbeatManager`、`FileTypeDetector`、`ToolFactory`、`AppError`、`OTelTracing`、`SessionMetadataConflictError`、`FileReadTool`、`FileWriteTool`、`ContextEngine`、`CircuitBreaker`、`UnifiedSearchService`、`StreamingContextScrubber`、`MemoryCache`
- 结论：跨包同名、疑似领域/兼容实现（如 app vs service、client vs kernel、agent vs tool-workspace、infra vs knowledge）；
  当前按领域隔离保留，DC-2 逐组确认是否共享契约、改名或合并（owner：各自包的 owner）。

## 4. 待续

- DC-1：先处理 `PerformanceAnalyzer`（旧实现 @deprecated）与 office 系列 28 组；每次合并/删除需更新基线（数量下降）并跑相关测试/typecheck。
- DC-2：复核 5 组跨领域同名（`CommandManager`×3 等）。
- DC-4：同包重复基线数量下降后同步 `duplicate-export-classes-baseline.json` 与测试。
