# StorageLayout 首版（PATH-0，2027-01-02）

- 状态：PATH-0 首轮（覆盖 paths.ts 的 81 个导出 resolver 分组；direct join 清单/typed API/门禁待续）
- owner：core-skeleton-governance；复审：2027-06-30
- 依据：`packages/infra/src/environment/paths.ts` 导出、`.trae/docs/路径使用规范.md`、ST-0 `data-retention-inventory-20270102.md`
- 说明：以下按职责分组；每行列出该类 resolver（全部 81 个均在表内）。retention 细节与缺口见 ST-0/ST-1。

| 类别 | resolver（paths.ts） | 层级/scope | owner / retention |
|---|---|---|---|
| 根与项目/工作区 | `resolvePyappHome` `resolveBuiltinPyappHome` `resolveDataDir` `resolveProjectRoot` `resolveWorkspaceDataRoot` `resolveSessionWorkspaceDir` `resolveBareSessionWorkspace` `resolveDefaultProjectWorkspaceRoot` `resolveScopedWorkspaceRoot` `resolveWorktreeHash` `getUserDataDirOverride` `getProjectWorkspaceEnvOverride` | L1/L2/L3；tenant/session/worktree | infra/environment；retention 见 ST-0/各 owner |
| 主库/租户库/项目配置 | `resolveDbPath` `resolveDataSubDir` `resolveScopedDataDir` `resolveScopedDbPath` `resolveTenantDataRoot` `resolveTenantDbPath` `resolveProjectConfigPath` `resolveProjectSettingsPath` | L2/tenant | infra/environment + store owners；ST-1/BackupManager |
| 会话与记忆 | `resolveSessionsDir` `resolveMemoryDir` `resolveTeamMemoryDir` `resolvePromptEvolutionDir` `resolveSoulDir` `resolveScopedLogsDir` | L2/tenant/session | service/session、infra/memory；SessionPruner/ArtifactRetention |
| 日志/安全/治理/定时 | `resolveLogsDir` `resolveSecurityDir` `resolveOAuthDir` `resolvePermissionsDir` `resolveUserPermissionsDir` `resolveChronosDir` `resolveGovernanceDir` | L2/tenant/L3 | monitoring/security/permissions/chronos；LogRetentionPolicy/SecurityAuditLogger/ST-0 |
| 缓存/临时/附件/输出 | `resolveCacheDir` `resolveTempDir` `resolveSessionTempDir` `resolveAttachmentsDir` `resolveAttachmentsDateDir` `resolvePairingsDir` `resolveMediaDir` `resolveDownloadsDir` `resolveOutputDir` `resolveTaskDeliveryPath` `resolveSnapshotsDir` `resolveArtifactsDir` | L2/tenant/session/L3 | infra/environment + owners；ArtifactRetention/ST-0 |
| 知识/技能/插件/模型 | `resolveDocsDir` `resolveKnowledgeBaseDir` `resolveConfigDir` `resolveKnowledgeDir` `resolveKnowledgeRawDir` `resolveDomainsRoot` `resolveDomainDir` `resolveDomainSchemaDir` `resolveInboundBaseDir` `resolveInboundDir` `resolveUserSkillsDir` `resolveVendorSkillsDir` `resolveExecutableSkillsDir` `resolvePluginsDir` `resolvePluginsInstalledDir` `resolvePluginsCacheDir` `resolvePluginsConfigDir` `resolveModelsDir` `resolveLlamaDir` `resolveLlamaBinaryPath` `resolveLlamaModelsDir` `resolveDocTemplatesDir` | L1/L3/tenant | knowledge/skills/plugins/ai；用户手工/包管理；无常驻自动 aging（semantic-index 待补） |
| 用户配置/身份文件 | `resolveUserConfigPath` `resolveUserSettingsPath` `resolveUserEnvPath` `resolveBundledEnvPath` `resolveEnvExamplePath` `resolveBundledTrustedKeysDir` `resolveSoulPath` `resolveUserProfilePath` `resolveUserMemoryDir` `resolveOnboardedFlagPath` | L1/L3 | config/identity；用户维护，无自动删除 |
| 路径校验/展示工具 | `resolveContainedRealPath` `validatePathSafe` `getDisplayPath` `validatePathConsistency` | 校验/展示（非目录） | infra/environment；PATH-5 门禁继续扩展 |

## 待续

- PATH-0 余项：直接根路径 `join(...resolveDataDir()...)` 调用点盘点与分类（遗留 .trae/docs 规范中的部分 resolver 名称已与 paths.ts 不同，需 PATH-1 同步文档）。
- PATH-1：typed resolver/accessor 与文档边界；PATH-2：direct join 按 owner 迁移。
- PATH-3：运行时旧 `PYAPP_PROJECT_DIR`/`SESSION_LEGACY_ROOTS` 已无（2027-01-02 复核）。
- PATH-4：目录 retention 接入（ST-0/ST-1 继续）；PATH-5：硬编码数据根/直接 join 负向门禁。
