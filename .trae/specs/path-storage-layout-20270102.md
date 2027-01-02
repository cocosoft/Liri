# StorageLayout 首版（PATH-0，2027-01-02）

- 状态：PATH-5 direct join 棘轮已落地（基线 137 文件/137 处，`paths.ts` 排除）；PATH-2 前十三批完成（112 resolver；direct join 当前 138 文件/221 处，skills-handlers 14→2、PromptVersionManager 11→0、PersonalityReflector 6→0、MCP 配置 13→0、agentMemory 4→0、coreApiAppDepsFacades 6→0、runtime/diagnostics 4→0、notebook/quick-notes 9→0、第十一批 7 文件 15→0、第十二批 4 文件 10 处迁移、第十三批 3 文件 13→0）；typed API/硬编码目录门禁/其余迁移待续
- owner：core-skeleton-governance；复审：2027-06-30
- 依据：`packages/infra/src/environment/paths.ts` 导出、`.trae/docs/路径使用规范.md`、ST-0 `data-retention-inventory-20270102.md`
- 说明：以下按职责分组；每行列出该类 resolver（全部 94 个均在表内）。retention 细节与缺口见 ST-0/ST-1。

| 类别 | resolver（paths.ts） | 层级/scope | owner / retention |
|---|---|---|---|
| 根与项目/工作区 | `resolvePyappHome` `resolveBuiltinPyappHome` `resolveDataDir` `resolveProjectRoot` `resolveWorkspaceDataRoot` `resolveSessionWorkspaceDir` `resolveBareSessionWorkspace` `resolveDefaultProjectWorkspaceRoot` `resolveScopedWorkspaceRoot` `resolveWorktreeHash` `getUserDataDirOverride` `getProjectWorkspaceEnvOverride` | L1/L2/L3；tenant/session/worktree | infra/environment；retention 见 ST-0/各 owner |
| 主库/租户库/项目配置 | `resolveDbPath` `resolveDataSubDir` `resolveScopedDataDir` `resolveScopedDbPath` `resolveTenantDataRoot` `resolveTenantDbPath` `resolveProjectConfigPath` `resolveProjectSettingsPath` | L2/tenant | infra/environment + store owners；ST-1/BackupManager |
| 会话与记忆 | `resolveSessionsDir` `resolveMemoryDir` `resolveGlobalMemoryDir` `resolveTeamMemoryDir` `resolvePromptEvolutionDir` `resolveSoulDir` `resolveScopedLogsDir` | L2/tenant/session | service/session、infra/memory；SessionPruner/ArtifactRetention |
| 日志/安全/治理/定时 | `resolveLogsDir` `resolveAppLogPath` `resolveSecurityDir` `resolveOAuthDir` `resolvePermissionsDir` `resolveUserPermissionsDir` `resolveChronosDir` `resolveGovernanceDir` | L2/tenant/L3 | monitoring/security/permissions/chronos；LogRetentionPolicy/SecurityAuditLogger/ST-0 |
| 缓存/临时/附件/输出 | `resolveCacheDir` `resolveTempDir` `resolveSessionTempDir` `resolveAttachmentsDir` `resolveAttachmentsDateDir` `resolvePairingsDir` `resolveMediaDir` `resolveDownloadsDir` `resolveOutputDir` `resolveOutputNotebooksDir` `resolveDiagnosticsDir` `resolveTaskDeliveryPath` `resolveSnapshotsDir` `resolveArtifactsDir` | L2/tenant/session/L3 | infra/environment + owners；ArtifactRetention/ST-0；诊断包用户手动导出 |
| 知识/技能/插件/模型 | `resolveDocsDir` `resolveKnowledgeBaseDir` `resolveConfigDir` `resolveKnowledgeDir` `resolveKnowledgeRawDir` `resolveQuickNotesDir` `resolveDomainsRoot` `resolveDomainDir` `resolveDomainSchemaDir` `resolveInboundBaseDir` `resolveInboundDir` `resolveUserSkillsDir` `resolveVendorSkillsDir` `resolveExecutableSkillsDir` `resolvePluginsDir` `resolvePluginsInstalledDir` `resolvePluginsCacheDir` `resolvePluginsConfigDir` `resolvePluginDataDir` `resolveExtensionFeedbackDir` `resolveModelsDir` `resolveLlamaDir` `resolveLlamaBinaryPath` `resolveLlamaModelsDir` `resolveDocTemplatesDir` | L1/L3/tenant | knowledge/skills/plugins/ai；`plugin-data` 按扩展隔离、卸载时宿主可 purge；`extension-feedback` 无自动 aging（用户手动删除）；无常驻自动 aging（semantic-index 待补） |
| 用户配置/身份文件 | `resolveUserConfigPath` `resolveFeatureFlagsPath` `resolveUserSettingsPath` `resolveUserPromptsDir` `resolveProjectPromptsDir` `resolveMcpGlobalConfigPath` `resolveMcpUserConfigPath` `resolveMcpProjectConfigPath` `resolveUserEnvPath` `resolveBundledEnvPath` `resolveEnvExamplePath` `resolveBundledTrustedKeysDir` `resolveSoulPath` `resolveUserProfilePath` `resolveUserMemoryDir` `resolveOnboardedFlagPath` | L1/L3 | config/identity；用户维护，无自动删除 |
| 路径校验/展示工具 | `resolveContainedRealPath` `validatePathSafe` `getDisplayPath` `validatePathConsistency` | 校验/展示（非目录） | infra/environment；PATH-5 门禁继续扩展 |

## direct join 扫描快照（2027-01-02，PATH-0 续）

- 口径：生产源码（app/src + client/src + packages/*/src，排除测试/`__tests__`/d.ts）；匹配 `join(resolve<根/目录>(...))` 形式。
- 最新结果（PATH-2 第十七批后重扫）：**138 个文件 / 221 处**命中；其中 `paths.ts` 自身 84 处（内部实现），其余 **137 个文件 / 137 处**为 PATH-2 迁移候选（原 343/289）。
- 当前 Top 均为 1 处：CredentialStore、preflight、currentSessionPointer、cli/history、versionedUpdate、BackupCommand、Memory、resume、Share、CommandHistoryManager、ProjectFileReader、builtinSections 等；本批 12 个文件各 1→0，历史批次记录见下方。
- PATH-2 首批（2027-01-02）：`app/src/infrastructure/http/handlers/skills-handlers.ts` 的 12 处 `resolvePyappHome()` + `'skills'` 拼接改为既有 `resolveUserSkillsDir()`（含动态 import 同步），skills 相关路径语义不变。
- PATH-2 第二批（2027-01-02）：`packages/infra/src/environment/paths.ts` 新增 `resolveUserPromptsDir()`（等价 `~/.pyapp/prompts`，resolver 81→82）；`packages/service/src/services/prompt/PromptVersionManager.ts` 6 处用户 prompts 根拼接改为该 resolver；paths resolver 单测补 `resolveUserPromptsDir`。
- PATH-2 第三批（2027-01-02）：`packages/dream/src/dream/reflect/PersonalityReflector.ts` 6 处 `join(resolvePyappHome(),'knowledge','raw',...)` 改为既有 `resolveKnowledgeRawDir()`；文件内无 `resolvePyappHome` 残留。验证：dream 测试 50 pass / 0 fail（153 expect）；app/dream tsc 0；dream 定向 ESLint 0。
- PATH-2 第四批（2027-01-02）：9 个文件 10 处替换：initDeferredPrefetches/LocalHTTPServiceHelpers/FileDocsProvider/KnowledgeScanner/MemoryDreamService → `resolveKnowledgeDir`（5）；AutoDream/knowledgeMaintenance → `resolveKnowledgeRawDir`（2）；ModelRuntimeAPI → `resolveUserSkillsDir`（1）；promptHandler → `resolveUserPromptsDir`（2）。保留仍有其他用途的 `resolvePyappHome` import。
- PATH-2 第五批（2027-01-02）：`paths.ts` 新增 `resolveProjectPromptsDir()`（`<project>/.liri/prompts/`，resolver 82→83），PromptVersionManager 剩余 5 处项目级 prompts 拼接改为该 resolver，文件 direct join 5→0；paths resolver 单测同步覆盖。
- PATH-2 第六批（2027-01-02）：`paths.ts` 新增 3 个 MCP 配置 resolver（`resolveMcpGlobalConfigPath`/`resolveMcpUserConfigPath`/`resolveMcpProjectConfigPath`，resolver 83→86）；EnhancedMCPConfigManager、mcp/config.ts、marketplace/ConfigWriter 共 13 处 MCP 路径拼接改用 resolver，三文件 direct join 13→0；paths resolver 单测新增 3 个断言。
- PATH-2 第七批（2027-01-02）：`packages/service/src/services/agent/agentMemory.ts` 4 处 `join(resolveDataDir(), 'agent-memory'/'agent-memory-local', ...)` 改为既有 `resolveDataSubDir()`（目录名/DirName/尾随分隔符语义不变），移除 `resolveDataDir` import；文件 direct join 4→0。
- PATH-2 第八批（2027-01-02）：`paths.ts` 新增 `resolvePluginDataDir()`（`~/.pyapp/plugin-data/`）与 `resolveExtensionFeedbackDir()`（`~/.pyapp/extension-feedback/`），resolver 86→88；`coreApiAppDepsFacades.ts` 6 处（plugin-data 1、extension-feedback 5）改用新 resolver，移除该门面 `join`/`resolvePyappHome` 使用，文件 direct join 6→0；paths resolver 单测新增 2 个断言。
- PATH-2 第九批（2027-01-02）：`paths.ts` 新增 `resolveAppLogPath()`、`resolveGlobalMemoryDir()`、`resolveFeatureFlagsPath()`、`resolveDiagnosticsDir()`，resolver 88→92；`runtime/diagnostics.ts` 4 处改用新 resolver；`LogConfig.ts` 改用 `resolveAppLogPath()`（基线内 1 处）；`monitoringLogHandlers.ts` 同步移除变量拼接 `join(logsDir,'app.log')`（此前未计入基线）。3 文件 direct join 共移除 6 处，PATH-5 基线扣除 5 处。
- PATH-2 第十批（2027-01-02）：`paths.ts` 新增 `resolveQuickNotesDir()`（knowledge/quick-notes）与 `resolveOutputNotebooksDir()`（output/notebooks），resolver 92→94；notebook-store（4）、knowledge-handlers（1）、NoteCaptureHook（1）、NoteSearch（3）共 9 处改用新 resolver，4 文件 direct join 9→0；PATH-5 基线扣除 9 处。
- PATH-2 第十一批（2027-01-02）：`StorageOptimizationService`（2）改用 `resolveDataSubDir('')` 保留 data 根下 chronos 文件位置；`Export`（3）改用 `resolveDataSubDir('')`；`tenantPurge`（2）的租户根/项目根改用 `resolveDataSubDir('')`/`resolveDataSubDir('projects')`；`reporting`（2）的 task-audits 改用 `resolveDataSubDir('task-audits')`；`ExitRecorder`（2）改用 `resolveDataSubDir('')`；`MemoryRetriever`（2）改用 `resolveUserSettingsPath()`/`resolveMemoryDir()`；`MemoryPromptBuilder`（2）改用 `resolveGlobalMemoryDir()`。7 文件 direct join 15→0；全仓 169 文件/265 处，候选 168 文件/198 处，PATH-5 基线同步下调为 168/198。
- 第十一批验证：路径/direct-join 门禁与相关路径、内存、租户清理、退出记录、PDCA 报告回归共 **83 pass / 0 fail（745 expect）**；`directJoinGate` 单跑 **2 pass / 0 fail（516 expect）**；app/infra tsc 0；`lint:arch` 0 error/0 warning、`lint:infra` 通过；改动文件 ESLint 0 error。
- PATH-2 第十二批（2027-01-02）：`paths.ts` 新增 6 个用户/日志 resolver（`resolveProvidersConfigPath`/`resolveModelsConfigPath`/`resolvePricingConfigPath`/`resolveUserAgentsDir`/`resolveUserProfilesDir`/`resolveStartupErrorLogPath`，resolver 94→100）；`ConfigLoader`（3）、`ProfileManager`（3）、`mainLaunchFlow`（2）改用新 resolver/既有 `resolveDataSubDir`/`resolveConfigDir`，`Subagent` 用户 agents 目录（2）改用 `resolveUserAgentsDir()`；4 文件合计 direct join 11→1（移除 10 处，Subagent 3→1 保留项目 `.pyapp/agents` 只读兼容路径）；该批后候选 165 文件/188 处，随后随 LOG-3 联动再降 1 处。
- 第十二批验证：resolver 单测、direct-join 门禁与 ConfigLoader/Profile 启动合并回归共 **64 pass / 0 fail（625 expect）**；`directJoinGate` 单跑 **2 pass / 0 fail（507 expect）**；app/infra tsc 0；`lint:arch` 0 error/0 warning、`lint:infra`/`lint:consts` 通过；改动文件 ESLint 0 error。
- LOG-3 联动（2027-01-02）：`SlowOperationDetector` 移除 `logFilePath` 后减少 1 处 direct join；当时全仓 165 文件/260 处，候选 164 文件/187 处，PATH-5 基线同步下调；directFileWriteSinks 门禁 2 pass / 0 fail（98 expect）。
- PATH-2 第十三批（2027-01-02）：`paths.ts` 新增 `resolveProjectFilePath(relativePath, env)`（resolver 100→101，校验项目根内的固定文件路径并拒绝越界）；`DiagnosticsService`（5）、`ReadProtectionService`（5）、`UserContextService`（3）共 13 处迁移，3 文件 direct join 13→0；该批后全仓 162 文件/247 处，候选 161 文件/174 处，PATH-5 基线降为 161/174。
- 第十三批验证：resolver、direct-join 与诊断/读保护/上下文文件回归 **65 pass / 0 fail（618 expect）**；`directJoinGate` 单跑 **2 pass / 0 fail（495 expect）**；app/infra tsc 0；`lint:arch` 0 error/0 warning、`lint:infra`/`lint:consts` 通过；改动文件 ESLint 0 error。
- PATH-2 第十四批（2027-01-02）：`paths.ts` 新增 `resolveUserBundlesDir()`（resolver 101→102）；`defaultModels`（2）改用 `resolveProjectFilePath`，`ConfigIO`（2）改用 `resolveUserConfigPath`/`resolveProjectFilePath`，`BundleManager`（2）改用 `resolveConfigDir`/`resolveUserBundlesDir`，`DependencyGraphScanner` 的 `app/src`（1）改用 `resolveProjectFilePath`；该批后全仓 159 文件/241 处，候选 158 文件/167 处，PATH-5 基线降为 158/167。
- 第十四批验证：resolver、direct-join 与 ConfigLoader/ConfigLayers/配置层回归 **80 pass / 0 fail（710 expect）**；`directJoinGate` 单跑 **2 pass / 0 fail（486 expect）**；app/infra tsc 0；`lint:arch` 0 error/0 warning、`lint:infra`/`lint:consts` 通过；改动文件 ESLint 0 error。
- PATH-2 第十五批（2027-01-02）：`paths.ts` 新增 `resolveBuiltinSkillsDir()`/`resolveUserExportsDir()`/`resolvePdfPagesTempDir()`（resolver 102→105）；`skills-handlers`（2）、`UnifiedDreamCycle`（2）、`MemdirService`（2）、`KnowledgeExportTool`（2）、`PdfPageExtractor`（2）改用新 resolver 或既有 `resolveKnowledgeRawDir`/`resolveProjectFilePath`/`resolveUserMemoryDir`；5 文件 direct join 10→0，该批后全仓 154 文件/234 处，候选 153 文件/157 处，PATH-5 基线降为 153/157。
- 第十五批验证：resolver、direct-join 与技能/Dream/记忆/知识导出/PDF 回归 **88 pass / 0 fail（782 expect）**；`directJoinGate` 单跑 **2 pass / 0 fail（471 expect）**；app/infra tsc 0；`lint:arch` 0 error/0 warning、`lint:infra`/`lint:consts` 通过；改动文件 ESLint 0 error。
- PATH-2 第十六批（2027-01-02）：`paths.ts` 新增 `resolveSessionsPidDir()`/`resolveSessionMemoriesDir()`/`resolveCacheSubDir()`/`resolveUserCredentialsDir()`/`resolveOutputTracesDir()`/`resolveTraceViewerOutputPath()`（resolver 105→111）；`TraceRecording`（2）、`CredentialManager`（2）、`SessionSystemBootstrap`（2）、`ImageDownloader`（2）迁移；4 文件 direct join 8→0，该批后全仓 150 文件/232 处，候选 149 文件/149 处，PATH-5 基线降为 149/149（剩余文件均为 1 处）。
- 第十六批验证：resolver、direct-join 与 Trace/会话记忆/图片缓存回归 **71 pass / 0 fail（593 expect）**；`directJoinGate` 单跑 **2 pass / 0 fail（459 expect）**；app/infra/service/tool-media tsc 0；`lint:arch` 0 error/0 warning、`lint:infra`/`lint:consts` 通过；改动文件 ESLint 0 error。
- PATH-2 第十七批（2027-01-02）：`paths.ts` 新增 `resolveOutputImagesDir()`（resolver 111→112）；`mediaRoots`、`ModelRuntimeAPI`、`CapabilityService`、`utilHandler`、`InstallManager`、`Subagent`、`Version`、`ForkedDreamExecutor`、`SessionAccessFacade`、`chat/manager/bootstrap`、`sendMessageFlow`、`StreamPipeline` 共 12 个文件各 1 处迁移；当前全仓 138 文件/221 处，候选 **137 文件/137 处**，PATH-5 基线降为 137/137。
- 第十七批验证：resolver、direct-join 与配置/聊天/能力/插件安装回归 **94 pass / 0 fail（670 expect）**；`directJoinGate` 单跑 **2 pass / 0 fail（423 expect）**；app/infra tsc 0；`lint:arch` 0 error/0 warning、`lint:infra`/`lint:consts` 通过；改动文件 ESLint 0 error。
- 验证汇总：路径/笔记本/速记/noteCapture 定向 62 文件 177 pass / 0 fail（1073 expect，其中 pathsResolvers 46 pass / 77 expect）；app/infra/hooks/tool-code tsc 0；app/infra/hooks/tool-code 定向 ESLint 0 errors；direct join 重扫 280 处。

## PATH-5 direct join 棘轮（2027-01-02）

- 基线 `.trae/architecture/direct-join-baseline.json`：version 1、owner `core-skeleton-governance`、reviewBy `2027-06-30`；按文件冻结当前扫描口径下 PATH-2 尚未迁移的 **137 文件 / 137 处** `join(resolve<根/目录>(...))`（已随 agentMemory、coreApiAppDepsFacades、runtime/diagnostics、notebook/quick-notes、第十一至十七批迁移与 LOG-3 联动同步下调）。
- 门禁 `app/tests/gates/directJoinGate.test.ts`：
  - 真实仓库中出现基线外新文件，或既有文件计数增加 => 失败；
  - 计数下降允许，随 PATH-2 迁移同步下调基线；
  - 校验基线 metadata（version/owner/reviewBy/reason/正整数计数）；
  - 合成正向（同计数/下降）与负向（增密/新文件）自证。
- 扫描范围：`app/src`、`client/src`、`packages/*/src`（主源码根复用 `resolveSourceRootPaths`），排除测试、`__tests__`、`.d.ts`、`node_modules`/`dist`/`vendor`/`third_party`；`packages/infra/src/environment/paths.ts` 自身实现不计入。
- 边界：复用的普通 `join(resolve*())` 仍属规范用法（例如 `resolveUserSkillsDir()`/`resolveUserPromptsDir()` 下的子路径），因此门禁沿用 PATH-0 当前 legacy 根/目录 resolver 扫描名单，不等于禁止所有 `join(resolve*())`；新增 legacy 根 resolver 时需同步维护名单。硬编码 `.pyapp` 目录、typed API 门禁仍待续。
- 验证：`bun test tests/gates/directJoinGate.test.ts` **2 pass / 0 fail**（423 expect）；app `tsc` 0；门禁测试定向 ESLint 0。

## 待续

- PATH-0 余项：direct join 调用点的逐文件 owner 分类（上方为快照 Top，完整清单留在本地台账）。
- PATH-1 文档同步：`.trae/docs/路径使用规范.md` 已修正不存在的 `resolveSessionFilePath(id)` 引用为 `resolveSessionsDir()`（会话文件由 SessionGateway/kernel 管理）；其余历史问题清单条目待专项复核。
- PATH-1：typed resolver/accessor 与文档边界；PATH-2：direct join 按 owner 迁移。
- PATH-3：运行时旧 `PYAPP_PROJECT_DIR`/`SESSION_LEGACY_ROOTS` 已无（2027-01-02 复核）。
- PATH-4：目录 retention 接入（ST-0/ST-1 继续）；PATH-5：direct join 棘轮已落地，硬编码数据根/目录与 typed API 门禁继续补齐。
- 后续：PATH-2 继续按 owner 迁移当前 Top（均为 1 处：CredentialStore、preflight、currentSessionPointer、cli/history 等），迁移后同步下调冻结基线。
