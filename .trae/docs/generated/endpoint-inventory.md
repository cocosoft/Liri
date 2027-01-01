# 前后端端点清单（自动生成）

> **GENERATED FILE — DO NOT EDIT**
> 来源：客户端 `client/src/services/endpoints.ts` + 后端 `app/src/infrastructure/http/handlers/routes/` 与 `app/src/ai/ModelManagementAPI.ts`
> 重新生成：`cd app && bun run docs:gen` ｜ 校验：`cd app && bun run docs:check`
> 客户端端点：**515** ｜ 后端路径：**586**
> 注意：路径参数统一归一为 `:p`；方法提取为静态启发式（缺失标记为 —），契约细节仍以 `api-spec.md` 人工契约为准。

## 客户端端点（515）

| key | 路径 |
|---|---|
| `agentTasks.base` | `/v1/agents/tasks` |
| `agentTasks.byId` | `/v1/agents/tasks/:p` |
| `agentTasks.audit` | `/v1/agents/tasks/:p/audit` |
| `agentTasks.cancel` | `/v1/agents/tasks/:p/cancel` |
| `agentTasks.chat` | `/v1/agents/tasks/:p/chat` |
| `agentTasks.logs` | `/v1/agents/tasks/:p/logs` |
| `agentTasks.output` | `/v1/agents/tasks/:p/output` |
| `agentTasks.recover` | `/v1/agents/tasks/:p/recover` |
| `agentTasks.state` | `/v1/agents/tasks/:p/state` |
| `agentTasks.execute` | `/v1/agents/tasks/execute` |
| `agentTasks.history` | `/v1/agents/tasks/history` |
| `analytics.dashboard` | `/v1/analytics/dashboard` |
| `apiKeys.base` | `/v1/apikeys` |
| `apiKeys.byId` | `/v1/apikeys/:p` |
| `auth.login` | `/v1/auth/login` |
| `auth.logout` | `/v1/auth/logout` |
| `auth.me` | `/v1/auth/me` |
| `auth.permissions` | `/v1/auth/permissions` |
| `auth.register` | `/v1/auth/register` |
| `autoReply.rules` | `/v1/auto-reply/rules` |
| `autoReply.byId` | `/v1/auto-reply/rules/:p` |
| `background.status` | `/v1/background/status` |
| `buddy.companion` | `/v1/buddy/companion` |
| `buddy.dreams` | `/v1/buddy/dreams` |
| `buddy.interact` | `/v1/buddy/interact` |
| `buddy.stats` | `/v1/buddy/stats` |
| `calendar.events` | `/v1/calendar/events` |
| `calendar.eventById` | `/v1/calendar/events/:p` |
| `calendar.eventStatus` | `/v1/calendar/events/:p/status` |
| `calendar.eventsBatchStatus` | `/v1/calendar/events/batch-status` |
| `calendar.exportEvent` | `/v1/calendar/export/:p` |
| `calendar.merged` | `/v1/calendar/merged` |
| `calendar.overdueCheck` | `/v1/calendar/overdue-check` |
| `calendar.status` | `/v1/calendar/status` |
| `channels.base` | `/v1/channels` |
| `channels.byId` | `/v1/channels/:p` |
| `channels.health` | `/v1/channels/:p/health` |
| `channels.toggle` | `/v1/channels/:p/toggle` |
| `channels.configApply` | `/v1/channels/config/apply` |
| `channels.deliveriesDeadletters` | `/v1/channels/deliveries/deadletters` |
| `channels.deliveriesDeadletterReplay` | `/v1/channels/deliveries/deadletters/%3Ap/replay` |
| `channels.deliveriesStats` | `/v1/channels/deliveries/stats` |
| `channels.deliveriesTraceHistory` | `/v1/channels/deliveries/trace/history` |
| `channels.healthAll` | `/v1/channels/health` |
| `channels.messagesTrace` | `/v1/channels/messages/trace` |
| `channels.messagesTraceHistory` | `/v1/channels/messages/trace/history` |
| `channels.metrics` | `/v1/channels/metrics` |
| `channels.monitorForceReconnect` | `/v1/channels/monitor/force-reconnect` |
| `channels.monitorStatus` | `/v1/channels/monitor/status` |
| `channels.plugins` | `/v1/channels/plugins` |
| `channels.pluginsInstall` | `/v1/channels/plugins/install` |
| `channels.schema` | `/v1/channels/schema` |
| `chat.completions` | `/v1/chat/completions` |
| `chat.questionAnswer` | `/v1/chat/question-answer` |
| `cockpit.snapshot` | `/v1/cockpit` |
| `cockpit.history` | `/v1/cockpit/%3Ap/history` |
| `cockpit.takeover` | `/v1/cockpit/%3Ap/takeover` |
| `commands.list` | `/v1/commands` |
| `commands.execute` | `/v1/commands/execute` |
| `config.base` | `/v1/config` |
| `config.byKey` | `/v1/config/:p` |
| `config.modelOverride` | `/v1/config/models.overrides.%3Ap` |
| `config.modelOverrideKey` | `/v1/config/models.overrides.%3Ap.undefined` |
| `config.reload` | `/v1/config/reload` |
| `cost.dailyBudget` | `/v1/cost/daily-budget` |
| `cost.dailyBudgetKillSwitch` | `/v1/cost/daily-budget/kill-switch` |
| `cost.dailyBudgetRelief` | `/v1/cost/daily-budget/relief` |
| `cost.dailyBudgetReset` | `/v1/cost/daily-budget/reset` |
| `cost.dailyBudgetSuspend` | `/v1/cost/daily-budget/suspend` |
| `cost.estimateTurn` | `/v1/cost/estimate-turn` |
| `cron.base` | `/v1/cron` |
| `cron.byId` | `/v1/cron/:p` |
| `cron.run` | `/v1/cron/:p/run` |
| `cron.history` | `/v1/cron/%3Ap/history` |
| `cron.ended` | `/v1/cron/ended` |
| `cron.preview` | `/v1/cron/preview` |
| `cron.runs` | `/v1/cron/runs` |
| `cron.status` | `/v1/cron/status` |
| `diagnostics.base` | `/v1/diagnostics` |
| `diagnostics.exportZip` | `/v1/diagnostics/export` |
| `sandbox.probe` | `/v1/diagnostics/sandbox/probe` |
| `directoryPicker.list` | `/v1/directory-picker/list` |
| `directoryPicker.mkdir` | `/v1/directory-picker/mkdir` |
| `doc.delete` | `/v1/doc/delete` |
| `doc.download` | `/v1/doc/download` |
| `doc.edit` | `/v1/doc/edit` |
| `doc.editSessions` | `/v1/doc/edit-sessions` |
| `doc.editSession` | `/v1/doc/edit-sessions/%3Ap` |
| `doc.editSessionCommit` | `/v1/doc/edit-sessions/%3Ap/commit` |
| `doc.editSessionDiscard` | `/v1/doc/edit-sessions/%3Ap/discard` |
| `doc.editSessionFormFields` | `/v1/doc/edit-sessions/%3Ap/form-fields` |
| `doc.editSessionOperations` | `/v1/doc/edit-sessions/%3Ap/operations` |
| `doc.editSessionOverlays` | `/v1/doc/edit-sessions/%3Ap/overlays` |
| `doc.editSessionRebase` | `/v1/doc/edit-sessions/%3Ap/rebase` |
| `doc.editSessionRedo` | `/v1/doc/edit-sessions/%3Ap/redo` |
| `doc.editSessionUndo` | `/v1/doc/edit-sessions/%3Ap/undo` |
| `doc.export` | `/v1/doc/export` |
| `doc.history` | `/v1/doc/history` |
| `doc.pdfFormFieldsByPath` | `/v1/doc/pdf-form-fields?path=%3Ap` |
| `doc.print` | `/v1/doc/print` |
| `doc.rename` | `/v1/doc/rename` |
| `doc.status` | `/v1/doc/status` |
| `doc.remoteTemplates` | `/v1/doc/templates/remote` |
| `doc.remoteTemplateInstall` | `/v1/doc/templates/remote/install` |
| `doc.remoteTemplateUninstall` | `/v1/doc/templates/remote/uninstall` |
| `doc.undo` | `/v1/doc/undo` |
| `doc.upload` | `/v1/doc/upload` |
| `evals.ablation` | `/v1/evals/ablation` |
| `sse.events` | `/v1/events` |
| `files.convert` | `/v1/files/convert` |
| `files.detect` | `/v1/files/detect` |
| `files.list` | `/v1/files/list` |
| `files.read` | `/v1/files/read` |
| `files.registryDelete` | `/v1/files/registry/delete` |
| `files.registryDetail` | `/v1/files/registry/detail` |
| `files.registrySearch` | `/v1/files/registry/search` |
| `files.registryStats` | `/v1/files/registry/stats` |
| `files.sendToAi` | `/v1/files/send-to-ai` |
| `files.upload` | `/v1/files/upload` |
| `goals.base` | `/v1/goals` |
| `goals.byId` | `/v1/goals/%3Ap` |
| `health.report` | `/v1/health/report` |
| `images.delete` | `/v1/images/delete` |
| `images.list` | `/v1/images/list` |
| `images.staticPrefix` | `/v1/images/static/` |
| `images.static` | `/v1/images/static/:p` |
| `images.upload` | `/v1/images/upload` |
| `infrastructure.status` | `/v1/infrastructure/status` |
| `kanban.base` | `/v1/kanban` |
| `kanban.byIdEncoded` | `/v1/kanban/%3Ap` |
| `kanban.move` | `/v1/kanban/%3Ap/move` |
| `kanban.action` | `/v1/kanban/%3Ap/undefined` |
| `knowledge.base` | `/v1/knowledge` |
| `knowledge.byId` | `/v1/knowledge/:p` |
| `knowledge.faqBase` | `/v1/knowledge/%3Ap/faq` |
| `knowledge.faqBatchDelete` | `/v1/knowledge/%3Ap/faq/batch-delete` |
| `knowledge.faqCategories` | `/v1/knowledge/%3Ap/faq/categories` |
| `knowledge.faqImport` | `/v1/knowledge/%3Ap/faq/import` |
| `knowledge.faqSearch` | `/v1/knowledge/%3Ap/faq/search` |
| `knowledge.faqById` | `/v1/knowledge/%3Ap/faq/undefined` |
| `knowledge.bases` | `/v1/knowledge/bases` |
| `knowledge.baseByName` | `/v1/knowledge/bases/%3Ap` |
| `knowledge.cloneBase` | `/v1/knowledge/bases/%3Ap/clone` |
| `knowledge.duplicateBase` | `/v1/knowledge/bases/%3Ap/duplicate` |
| `knowledge.batchDelete` | `/v1/knowledge/batch-delete` |
| `knowledge.batchTag` | `/v1/knowledge/batch-tag` |
| `knowledge.compile` | `/v1/knowledge/compile` |
| `knowledge.compileStatus` | `/v1/knowledge/compile-status` |
| `knowledge.config` | `/v1/knowledge/config` |
| `knowledge.datasources` | `/v1/knowledge/datasources` |
| `knowledge.datasourceByType` | `/v1/knowledge/datasources/:p` |
| `knowledge.datasourceSync` | `/v1/knowledge/datasources/:p/sync` |
| `knowledge.doc` | `/v1/knowledge/doc` |
| `knowledge.docs` | `/v1/knowledge/docs` |
| `knowledge.exportToNotebook` | `/v1/knowledge/export-to-notebook` |
| `knowledge.graphEdges` | `/v1/knowledge/graph/edges` |
| `knowledge.graphStats` | `/v1/knowledge/graph/stats` |
| `knowledge.health` | `/v1/knowledge/health` |
| `knowledge.importFromFile` | `/v1/knowledge/import-from-file` |
| `knowledge.ingest` | `/v1/knowledge/ingest` |
| `knowledge.rawFiles` | `/v1/knowledge/raw-files` |
| `knowledge.restore` | `/v1/knowledge/restore` |
| `knowledge.restoreTrash` | `/v1/knowledge/restore-trash` |
| `knowledge.saveFromChat` | `/v1/knowledge/save-from-chat` |
| `knowledge.search` | `/v1/knowledge/search` |
| `knowledge.semanticIndex` | `/v1/knowledge/semantic-index` |
| `knowledge.snapshots` | `/v1/knowledge/snapshots` |
| `knowledge.trash` | `/v1/knowledge/trash` |
| `knowledge.upload` | `/v1/knowledge/upload` |
| `llama.config` | `/v1/llama/config` |
| `llama.download` | `/v1/llama/download` |
| `llama.forceKill` | `/v1/llama/force-kill` |
| `llama.forceRestart` | `/v1/llama/force-restart` |
| `llama.hardware` | `/v1/llama/hardware` |
| `llama.logs` | `/v1/llama/logs` |
| `llama.logsStream` | `/v1/llama/logs/stream` |
| `llama.migrate` | `/v1/llama/migrate` |
| `llama.migrateCancel` | `/v1/llama/migrate/cancel` |
| `llama.modelByFilename` | `/v1/llama/models/%3Ap` |
| `llama.recommendations` | `/v1/llama/recommendations` |
| `llama.restart` | `/v1/llama/restart` |
| `llama.status` | `/v1/llama/status` |
| `mail.byId` | `/v1/mail/:p` |
| `mail.attachment` | `/v1/mail/:p/attachments/undefined` |
| `mail.read` | `/v1/mail/:p/read` |
| `mail.config` | `/v1/mail/config` |
| `mail.inbox` | `/v1/mail/inbox` |
| `mail.search` | `/v1/mail/search` |
| `mail.send` | `/v1/mail/send` |
| `mail.sent` | `/v1/mail/sent` |
| `mail.status` | `/v1/mail/status` |
| `mcp.marketplaceCategories` | `/v1/mcp/marketplace/categories` |
| `mcp.marketplaceInstalled` | `/v1/mcp/marketplace/installed` |
| `mcp.marketplaceRegistries` | `/v1/mcp/marketplace/registries` |
| `mcp.marketplaceSearch` | `/v1/mcp/marketplace/search` |
| `mcp.marketplaceServer` | `/v1/mcp/marketplace/servers/%3Ap` |
| `mcp.marketplaceServerInstall` | `/v1/mcp/marketplace/servers/%3Ap/install` |
| `mcp.marketplaceServerToggle` | `/v1/mcp/marketplace/servers/%3Ap/toggle` |
| `mcp.marketplaceServerUninstall` | `/v1/mcp/marketplace/servers/%3Ap/uninstall` |
| `mcp.servers` | `/v1/mcp/servers` |
| `mcp.serverConfigUpdate` | `/v1/mcp/servers/%3Ap/config` |
| `mcp.serverVerify` | `/v1/mcp/servers/%3Ap/verify` |
| `mcp.tools` | `/v1/mcp/tools` |
| `mcp.toolToggle` | `/v1/mcp/tools/%3Ap/toggle` |
| `memory.base` | `/v1/memory` |
| `memory.byId` | `/v1/memory/:p` |
| `memory.summary` | `/v1/memory/:p/summary` |
| `memory.consolidate` | `/v1/memory/consolidate` |
| `memory.createFromFile` | `/v1/memory/create-from-file` |
| `memory.dream` | `/v1/memory/dream` |
| `memory.dreamCycles` | `/v1/memory/dream/cycles` |
| `memory.dreamCycle` | `/v1/memory/dream/cycles/:p` |
| `memory.search` | `/v1/memory/search` |
| `memory.stats` | `/v1/memory/stats` |
| `memory.sync` | `/v1/memory/sync` |
| `memory.teamAudit` | `/v1/memory/team/audit` |
| `memory.teamConflicts` | `/v1/memory/team/conflicts` |
| `memory.teamConflictResolve` | `/v1/memory/team/conflicts/resolve` |
| `memory.teamStatus` | `/v1/memory/team/status` |
| `memory.teamSync` | `/v1/memory/team/sync` |
| `memory.weights` | `/v1/memory/weights` |
| `models.base` | `/v1/models` |
| `models.byId` | `/v1/models/%3Ap` |
| `models.toggle` | `/v1/models/%3Ap/toggle` |
| `models.bulkImport` | `/v1/models/bulk-import` |
| `models.capabilities` | `/v1/models/capabilities` |
| `models.capabilityByKey` | `/v1/models/capabilities/%3Ap` |
| `models.capabilitiesBatch` | `/v1/models/capabilities/batch` |
| `models.capabilitiesCategories` | `/v1/models/capabilities/categories` |
| `models.capabilitiesTaskMappings` | `/v1/models/capabilities/task-mappings` |
| `models.capabilitiesValidate` | `/v1/models/capabilities/validate` |
| `models.current` | `/v1/models/current` |
| `models.default` | `/v1/models/default` |
| `models.orphans` | `/v1/models/orphans` |
| `models.phaseMapping` | `/v1/models/phase-mapping` |
| `models.pricingSync` | `/v1/models/pricing/sync` |
| `models.probe` | `/v1/models/probe` |
| `models.switch` | `/v1/models/switch` |
| `models.tasks` | `/v1/models/tasks` |
| `models.tasksDefinitions` | `/v1/models/tasks/definitions` |
| `models.test` | `/v1/models/test` |
| `monitor.alerts` | `/v1/monitor/alerts` |
| `monitor.acknowledgeAlert` | `/v1/monitor/alerts/:p/acknowledge` |
| `monitor.logs` | `/v1/monitor/logs` |
| `monitor.logsCleanup` | `/v1/monitor/logs/cleanup` |
| `monitor.logsDiagnostics` | `/v1/monitor/logs/diagnostics` |
| `monitor.logsExport` | `/v1/monitor/logs/export` |
| `monitor.logsStream` | `/v1/monitor/logs/stream` |
| `monitor.metrics` | `/v1/monitor/metrics` |
| `monitor.runLogs` | `/v1/monitor/run-logs` |
| `monitor.sessions` | `/v1/monitor/sessions` |
| `monitor.sessionDetail` | `/v1/monitor/sessions/:p` |
| `monitor.summary` | `/v1/monitor/summary` |
| `notebooks.base` | `/v1/notebooks` |
| `notebooks.byId` | `/v1/notebooks/%3Ap` |
| `notebooks.snapshots` | `/v1/notebooks/%3Ap/snapshots` |
| `notebooks.snapshotRestore` | `/v1/notebooks/%3Ap/snapshots/undefined/restore` |
| `notebooks.search` | `/v1/notebooks/search` |
| `notebooks.trash` | `/v1/notebooks/trash` |
| `notebooks.trashRestore` | `/v1/notebooks/trash/restore` |
| `notifications.base` | `/v1/notifications` |
| `notifications.byId` | `/v1/notifications/:p` |
| `notifications.dismiss` | `/v1/notifications/:p/dismiss` |
| `notifications.markRead` | `/v1/notifications/:p/read` |
| `notifications.batch` | `/v1/notifications/batch` |
| `notifications.readAll` | `/v1/notifications/read-all` |
| `notifications.unreadCount` | `/v1/notifications/unread-count` |
| `officecli.install` | `/v1/officecli/install` |
| `officecli.cancel` | `/v1/officecli/install/cancel` |
| `officecli.status` | `/v1/officecli/status` |
| `patterns.base` | `/v1/patterns` |
| `patterns.export` | `/v1/patterns/export` |
| `pdca.byIdEncoded` | `/v1/pdca/%3Ap` |
| `pdca.list` | `/v1/pdca/list` |
| `pdca.start` | `/v1/pdca/start` |
| `permissions.approvalsPause` | `/v1/permissions/approvals/pause` |
| `permissions.rbac` | `/v1/permissions/rbac` |
| `permissions.rules` | `/v1/permissions/rules` |
| `permissions.ruleById` | `/v1/permissions/rules/:p` |
| `permissions.rulesHealth` | `/v1/permissions/rules/health` |
| `plans.base` | `/v1/plans` |
| `plans.byIdEncoded` | `/v1/plans/%3Ap` |
| `plans.abort` | `/v1/plans/%3Ap/abort` |
| `plans.dag` | `/v1/plans/%3Ap/dag` |
| `plans.execute` | `/v1/plans/%3Ap/execute` |
| `plugins.marketplaceCategories` | `/v1/plugins/marketplace/categories` |
| `plugins.marketplaceInstalled` | `/v1/plugins/marketplace/installed` |
| `plugins.marketplacePending` | `/v1/plugins/marketplace/pending` |
| `plugins.marketplacePlugin` | `/v1/plugins/marketplace/plugins/%3Ap` |
| `plugins.marketplacePluginCapabilities` | `/v1/plugins/marketplace/plugins/%3Ap/capabilities` |
| `plugins.marketplacePluginConfig` | `/v1/plugins/marketplace/plugins/%3Ap/config` |
| `plugins.marketplacePluginInstall` | `/v1/plugins/marketplace/plugins/%3Ap/install` |
| `plugins.marketplacePluginUninstall` | `/v1/plugins/marketplace/plugins/%3Ap/uninstall` |
| `plugins.marketplaceSearch` | `/v1/plugins/marketplace/search` |
| `pricing.base` | `/v1/pricing` |
| `pricing.byId` | `/v1/pricing/%3Ap` |
| `project.base` | `/v1/projects` |
| `project.byId` | `/v1/projects/:p` |
| `project.items` | `/v1/projects/:p/items` |
| `project.itemById` | `/v1/projects/:p/items/undefined` |
| `project.requirements` | `/v1/projects/:p/requirements` |
| `project.worktrees` | `/v1/projects/:p/worktrees` |
| `providers.base` | `/v1/providers` |
| `providers.byIdEncoded` | `/v1/providers/%3Ap` |
| `providers.models` | `/v1/providers/%3Ap/models` |
| `providers.test` | `/v1/providers/%3Ap/test` |
| `providers.toggle` | `/v1/providers/%3Ap/toggle` |
| `providers.presets` | `/v1/providers/presets` |
| `providers.stats` | `/v1/providers/stats` |
| `providers.status` | `/v1/providers/status` |
| `research.start` | `/v1/research/start` |
| `research.status` | `/v1/research/status?sessionId=%3Ap` |
| `research.stop` | `/v1/research/stop` |
| `router.config` | `/v1/router/config` |
| `sandbox.config` | `/v1/sandbox/config` |
| `sandbox.status` | `/v1/sandbox/status` |
| `security.auditLogs` | `/v1/security/audit-logs` |
| `security.dashboard` | `/v1/security/dashboard` |
| `semantic.index` | `/v1/semantic/index` |
| `semantic.indexStatus` | `/v1/semantic/index/status` |
| `semantic.indexTask` | `/v1/semantic/index/task` |
| `semantic.search` | `/v1/semantic/search` |
| `session.base` | `/v1/sessions` |
| `session.byId` | `/v1/sessions/:p` |
| `session.archive` | `/v1/sessions/:p/archive` |
| `session.attach` | `/v1/sessions/:p/attach` |
| `session.checkpointsLatest` | `/v1/sessions/:p/checkpoints/latest` |
| `session.compact` | `/v1/sessions/:p/compact` |
| `session.events` | `/v1/sessions/:p/events` |
| `session.eventsSearch` | `/v1/sessions/:p/events/search` |
| `session.exportTranscript` | `/v1/sessions/:p/export` |
| `session.fork` | `/v1/sessions/:p/fork` |
| `session.inputQueue` | `/v1/sessions/:p/input-queue` |
| `session.lineage` | `/v1/sessions/:p/lineage` |
| `session.memory` | `/v1/sessions/:p/memory` |
| `session.messages` | `/v1/sessions/:p/messages` |
| `session.messagesTruncate` | `/v1/sessions/:p/messages/truncate` |
| `session.messageById` | `/v1/sessions/:p/messages/undefined` |
| `session.meta` | `/v1/sessions/:p/meta` |
| `session.observation` | `/v1/sessions/:p/observation` |
| `session.sessionProjections` | `/v1/sessions/:p/projections` |
| `session.sessionProjection` | `/v1/sessions/:p/projections/undefined` |
| `session.readState` | `/v1/sessions/:p/read-state` |
| `session.resume` | `/v1/sessions/:p/resume` |
| `session.roundSummaries` | `/v1/sessions/:p/round-summaries` |
| `session.stats` | `/v1/sessions/:p/stats` |
| `session.steer` | `/v1/sessions/:p/steer` |
| `session.steerCancel` | `/v1/sessions/:p/steer/undefined` |
| `session.stop` | `/v1/sessions/:p/stop` |
| `session.streaming` | `/v1/sessions/:p/streaming` |
| `session.switchById` | `/v1/sessions/:p/switch` |
| `session.turnOutline` | `/v1/sessions/:p/turn-outline` |
| `session.unarchive` | `/v1/sessions/:p/unarchive` |
| `session.workspace` | `/v1/sessions/:p/workspace` |
| `session.workspaceFiles` | `/v1/sessions/:p/workspace-files/undefined` |
| `session.sessionAttachments` | `/v1/sessions/%3Ap/attachments` |
| `session.sessionAttachment` | `/v1/sessions/%3Ap/attachments/undefined/undefined` |
| `session.eventsExport` | `/v1/sessions/%3Ap/events/export` |
| `session.eventTrace` | `/v1/sessions/%3Ap/events/undefined/trace` |
| `session.inputQueueReorder` | `/v1/sessions/%3Ap/input-queue/reorder` |
| `session.inputQueueItem` | `/v1/sessions/%3Ap/input-queue/undefined` |
| `session.inputQueueStart` | `/v1/sessions/%3Ap/input-queue/undefined/start` |
| `session.messagesEncoded` | `/v1/sessions/%3Ap/messages` |
| `session.messagesTruncateEncoded` | `/v1/sessions/%3Ap/messages/truncate` |
| `session.messageBlocks` | `/v1/sessions/%3Ap/messages/undefined/blocks` |
| `session.recoverStale` | `/v1/sessions/%3Ap/recover-stale` |
| `session.recoveryDecision` | `/v1/sessions/%3Ap/recovery-decision` |
| `session.restoreFromTrash` | `/v1/sessions/%3Ap/restore` |
| `session.revertTurn` | `/v1/sessions/%3Ap/revert-turn` |
| `session.searchOccurrences` | `/v1/sessions/%3Ap/search/occurrences` |
| `session.sideChat` | `/v1/sessions/%3Ap/side-chat` |
| `session.sideChatArchiveUnused` | `/v1/sessions/%3Ap/side-chat/archive-if-unused` |
| `session.sessionTelemetry` | `/v1/sessions/%3Ap/telemetry` |
| `session.timeline` | `/v1/sessions/%3Ap/timeline` |
| `session.generateTitle` | `/v1/sessions/%3Ap/title` |
| `session.sessionAttachmentOwners` | `/v1/sessions/attachments/owners` |
| `session.batchDelete` | `/v1/sessions/batch-delete` |
| `session.current` | `/v1/sessions/current` |
| `session.importExternalSession` | `/v1/sessions/import-external` |
| `session.importExternalCandidates` | `/v1/sessions/import-external/candidates` |
| `session.messagesSearch` | `/v1/sessions/messages/search` |
| `session.prune` | `/v1/sessions/prune` |
| `session.recoveryCandidates` | `/v1/sessions/recovery/candidates` |
| `session.sessionReferenceContext` | `/v1/sessions/references/context` |
| `session.resolveSessionReferences` | `/v1/sessions/references/resolve` |
| `session.allEventsSearch` | `/v1/sessions/search/events` |
| `session.allEventsSearchStream` | `/v1/sessions/search/events/stream` |
| `session.trash` | `/v1/sessions/trash` |
| `settings.contextMeter` | `/v1/settings/contextMeter` |
| `settings.modelCompaction` | `/v1/settings/modelCompaction` |
| `settings.promptTier` | `/v1/settings/promptTier` |
| `settings.shellTimeout` | `/v1/settings/shellTimeout` |
| `settings.soul` | `/v1/settings/soul` |
| `settings.tools` | `/v1/settings/tools` |
| `settings.toolSurface` | `/v1/settings/toolSurface` |
| `settings.user` | `/v1/settings/user` |
| `settings.voice` | `/v1/settings/voice` |
| `skill.base` | `/v1/skills` |
| `skill.byId` | `/v1/skills/:p` |
| `skill.disable` | `/v1/skills/:p/disable` |
| `skill.enable` | `/v1/skills/:p/enable` |
| `skill.files` | `/v1/skills/:p/files` |
| `skill.byIdEncoded` | `/v1/skills/%3Ap` |
| `skill.clone` | `/v1/skills/%3Ap/clone` |
| `skill.toggle` | `/v1/skills/%3Ap/toggle` |
| `skill.uninstall` | `/v1/skills/%3Ap/uninstall` |
| `skill.updateByIdEncoded` | `/v1/skills/%3Ap/update` |
| `skill.categories` | `/v1/skills/categories` |
| `skill.export` | `/v1/skills/export` |
| `skill.import` | `/v1/skills/import` |
| `skill.install` | `/v1/skills/install` |
| `skill.recommended` | `/v1/skills/recommended` |
| `skill.search` | `/v1/skills/search` |
| `skill.sources` | `/v1/skills/sources` |
| `skill.sourceByName` | `/v1/skills/sources/%3Ap` |
| `skill.system` | `/v1/skills/system` |
| `skill.systemContent` | `/v1/skills/system/%3Ap/content` |
| `skill.systemFileContent` | `/v1/skills/system/%3Ap/files/content?path=undefined` |
| `state.all` | `/v1/state/all` |
| `system.estop` | `/v1/system/estop` |
| `system.sleepResolve` | `/v1/system/sleep/resolve` |
| `tasks.base` | `/v1/tasks` |
| `tasks.byId` | `/v1/tasks/%3Ap` |
| `tasks.children` | `/v1/tasks/%3Ap/children` |
| `tools.base` | `/v1/tools` |
| `tools.execute` | `/v1/tools/:p/execute` |
| `tools.visibility` | `/v1/tools/visibility` |
| `trace.stats` | `/v1/trace/stats` |
| `translate.base` | `/v1/translate` |
| `translate.alternatives` | `/v1/translate/alternatives` |
| `translate.history` | `/v1/translate/history` |
| `translate.historyStar` | `/v1/translate/history/:p/star` |
| `translate.historyDelete` | `/v1/translate/history/delete` |
| `translate.historyExport` | `/v1/translate/history/export` |
| `translate.stream` | `/v1/translate/stream` |
| `tts.health` | `/v1/tts/health` |
| `tts.providers` | `/v1/tts/providers` |
| `tts.providerConfig` | `/v1/tts/providers/:p/config` |
| `usage.balance` | `/v1/usage/balance` |
| `usage.balances` | `/v1/usage/balances` |
| `usage.costRange` | `/v1/usage/cost/range` |
| `usage.costReconcile` | `/v1/usage/cost/reconcile` |
| `usage.costRecords` | `/v1/usage/cost/records` |
| `usage.costReport` | `/v1/usage/cost/report` |
| `usage.costSummary` | `/v1/usage/cost/summary` |
| `usage.logs` | `/v1/usage/logs` |
| `usage.models` | `/v1/usage/models` |
| `usage.providers` | `/v1/usage/providers` |
| `usage.summary` | `/v1/usage/summary` |
| `usage.trend` | `/v1/usage/trend` |
| `vfs.mounts` | `/v1/vfs/mounts` |
| `video.tasks` | `/v1/video/tasks` |
| `video.task` | `/v1/video/tasks/%3Ap` |
| `video.taskCancel` | `/v1/video/tasks/%3Ap/cancel` |
| `videos.delete` | `/v1/videos/delete` |
| `videos.list` | `/v1/videos/list` |
| `voice.health` | `/v1/voice/health` |
| `voice.providers` | `/v1/voice/providers` |
| `voice.sessionById` | `/v1/voice/session/:p` |
| `voice.sessionEnd` | `/v1/voice/session/:p/end` |
| `voice.sessionStart` | `/v1/voice/session/start` |
| `voice.sessions` | `/v1/voice/sessions` |
| `voice.settings` | `/v1/voice/settings` |
| `voice.stream` | `/v1/voice/stream/:p` |
| `voice.transcribe` | `/v1/voice/transcribe` |
| `voice.tts` | `/v1/voice/tts` |
| `voice.upload` | `/v1/voice/upload` |
| `voice.voices` | `/v1/voice/voices` |
| `voice.wakeStart` | `/v1/voice/wake/start` |
| `voice.wakeStatus` | `/v1/voice/wake/status` |
| `voice.wakeStop` | `/v1/voice/wake/stop` |
| `voice.wakeWordTest` | `/v1/voice/wakeword/:p/test` |
| `wechat.cliStatus` | `/v1/wechat/cli-status` |
| `workflow.runs` | `/v1/workflows/runs` |
| `workflow.templates` | `/v1/workflows/templates` |
| `workflow.templateById` | `/v1/workflows/templates/:p` |
| `workflow.runTemplate` | `/v1/workflows/templates/:p/run` |
| `workflow.validateTemplate` | `/v1/workflows/templates/validate` |
| `workspace.base` | `/v1/workspaces` |
| `workspace.byId` | `/v1/workspaces/:p` |
| `workspace.agentModelBindings` | `/v1/workspaces/:p/agent-model-bindings` |
| `workspace.changeSetById` | `/v1/workspaces/:p/changesets/undefined` |
| `workspace.changeSetFiles` | `/v1/workspaces/:p/changesets/undefined/files` |
| `workspace.changeSetSummary` | `/v1/workspaces/:p/changesets/undefined/summary` |
| `workspace.config` | `/v1/workspaces/:p/config` |
| `workspace.costBudget` | `/v1/workspaces/:p/cost/budget` |
| `workspace.costReport` | `/v1/workspaces/:p/cost/report` |
| `workspace.council` | `/v1/workspaces/:p/council` |
| `workspace.councilById` | `/v1/workspaces/:p/council/undefined` |
| `workspace.intelligenceDecision` | `/v1/workspaces/:p/intelligence/decision` |
| `workspace.intelligenceEscalate` | `/v1/workspaces/:p/intelligence/escalate` |
| `workspace.intelligenceEscalations` | `/v1/workspaces/:p/intelligence/escalations` |
| `workspace.intelligenceImpact` | `/v1/workspaces/:p/intelligence/impact` |
| `workspace.intelligenceResources` | `/v1/workspaces/:p/intelligence/resources` |
| `workspace.intelligenceRisks` | `/v1/workspaces/:p/intelligence/risks` |
| `workspace.intelligenceSchedule` | `/v1/workspaces/:p/intelligence/schedule` |
| `workspace.items` | `/v1/workspaces/:p/items` |
| `workspace.itemsReview` | `/v1/workspaces/:p/items/review` |
| `workspace.itemsSearch` | `/v1/workspaces/:p/items/search` |
| `workspace.itemById` | `/v1/workspaces/:p/items/undefined` |
| `workspace.itemChangeSets` | `/v1/workspaces/:p/items/undefined/changesets` |
| `workspace.orchestration` | `/v1/workspaces/:p/items/undefined/orchestration` |
| `workspace.liriDetect` | `/v1/workspaces/:p/liri/detect` |
| `workspace.liriInit` | `/v1/workspaces/:p/liri/init` |
| `workspace.rules` | `/v1/workspaces/:p/rules` |
| `workspace.rulesLoad` | `/v1/workspaces/:p/rules/load` |
| `workspace.rulesOverview` | `/v1/workspaces/:p/rules/overview` |
| `workspace.ruleBySpec` | `/v1/workspaces/:p/rules/undefined` |
| `workspace.sessions` | `/v1/workspaces/:p/sessions` |
| `workspace.swarm` | `/v1/workspaces/:p/swarm` |
| `workspace.teams` | `/v1/workspaces/:p/teams` |
| `workspace.teamById` | `/v1/workspaces/:p/teams/undefined` |
| `workspace.teamMembers` | `/v1/workspaces/:p/teams/undefined/members` |
| `workspace.teamMemberById` | `/v1/workspaces/:p/teams/undefined/members/undefined` |
| `workspace.teamMemberRole` | `/v1/workspaces/:p/teams/undefined/members/undefined/role` |

## 后端路由（586）

| 路径 | 方法 | 路由来源 |
|---|---|---|
| `/v1/agent-roles` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/agent-roles/:p` | `DELETE`, `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/agents/:p/stop` | `POST` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/agents/catalog` | `GET` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/agents/control` | `GET` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/agents/loops` | — | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/agents/loops/shadow` | — | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/agents/pause` | `POST` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/agents/resume` | `POST` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/agents/runs` | — | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/agents/tasks` | — | `app/src/infrastructure/http/handlers/routes/task-agent-routes.ts` |
| `/v1/agents/tasks/:p` | `DELETE`, `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/task-agent-routes.ts` |
| `/v1/agents/tasks/:p/audit` | `GET` | `app/src/infrastructure/http/handlers/routes/task-agent-routes.ts` |
| `/v1/agents/tasks/:p/cancel` | `POST` | `app/src/infrastructure/http/handlers/routes/task-agent-routes.ts` |
| `/v1/agents/tasks/:p/chat` | `POST` | `app/src/infrastructure/http/handlers/routes/task-agent-routes.ts` |
| `/v1/agents/tasks/:p/logs` | `GET` | `app/src/infrastructure/http/handlers/routes/task-agent-routes.ts` |
| `/v1/agents/tasks/:p/output` | `GET` | `app/src/infrastructure/http/handlers/routes/task-agent-routes.ts` |
| `/v1/agents/tasks/:p/recover` | `POST` | `app/src/infrastructure/http/handlers/routes/task-agent-routes.ts` |
| `/v1/agents/tasks/:p/state` | `GET` | `app/src/infrastructure/http/handlers/routes/task-agent-routes.ts` |
| `/v1/agents/tasks/execute` | — | `app/src/infrastructure/http/handlers/routes/task-agent-routes.ts` |
| `/v1/agents/tasks/history` | — | `app/src/infrastructure/http/handlers/routes/task-agent-routes.ts` |
| `/v1/agents/usage` | `GET` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/analytics/dashboard` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/apikeys` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/apikeys/:p` | `DELETE` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/app/info` | `GET` | `app/src/infrastructure/http/handlers/routes/system-routes.ts` |
| `/v1/audio/static` | — | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/auth/login` | `POST` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/auth/logout` | `POST` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/auth/me` | `GET` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/auth/permissions` | `GET` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/auth/register` | `POST` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/auto-reply/rules` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/auto-reply/rules/:p` | `DELETE`, `PUT` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/autonomy/status` | `GET` | `app/src/infrastructure/http/handlers/routes/cost-channel-routes.ts` |
| `/v1/background/status` | `GET` | `app/src/infrastructure/http/handlers/routes/cost-channel-routes.ts` |
| `/v1/buddy/companion` | `GET`, `PATCH` | `app/src/infrastructure/http/handlers/routes/cost-channel-routes.ts` |
| `/v1/buddy/dreams` | `GET` | `app/src/infrastructure/http/handlers/routes/cost-channel-routes.ts` |
| `/v1/buddy/interact` | `POST` | `app/src/infrastructure/http/handlers/routes/cost-channel-routes.ts` |
| `/v1/buddy/stats` | `GET` | `app/src/infrastructure/http/handlers/routes/cost-channel-routes.ts` |
| `/v1/channels` | `GET` | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/:p` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/:p/toggle` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/config/apply` | `POST` | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/deliveries/deadletters` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/deliveries/stats` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/deliveries/trace/history` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/health` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/inbound/stream` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/messages/trace` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/messages/trace/history` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/metrics` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/mobile/messages` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/mobile/pairing/code` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/mobile/pairing/verify` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/monitor/force-reconnect` | `POST` | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/monitor/status` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/monitor/stream` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/plugins` | `GET` | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/plugins/:p` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/plugins/install` | `POST` | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/channels/schema` | — | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/chat/completions` | `POST` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/chat/question-answer` | `POST` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/checkpoints` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/checkpoints/:p` | `DELETE`, `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/checkpoints/:p/rollback` | `POST` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/client-memory/report` | `POST` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/cockpit` | `GET` | `app/src/infrastructure/http/handlers/routes/cost-channel-routes.ts` |
| `/v1/cockpit/:p/history` | — | `app/src/infrastructure/http/handlers/routes/cost-channel-routes.ts` |
| `/v1/cockpit/:p/takeover` | — | `app/src/infrastructure/http/handlers/routes/cost-channel-routes.ts` |
| `/v1/commands` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/commands/execute` | `POST` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/config` | `GET` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/config/:p` | `DELETE`, `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/cost/daily-budget` | `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/cost-channel-routes.ts` |
| `/v1/cost/daily-budget/kill-switch` | `POST` | `app/src/infrastructure/http/handlers/routes/cost-channel-routes.ts` |
| `/v1/cost/daily-budget/relief` | `DELETE`, `POST` | `app/src/infrastructure/http/handlers/routes/cost-channel-routes.ts` |
| `/v1/cost/daily-budget/reset` | `POST` | `app/src/infrastructure/http/handlers/routes/cost-channel-routes.ts` |
| `/v1/cost/daily-budget/suspend` | `GET` | `app/src/infrastructure/http/handlers/routes/cost-channel-routes.ts` |
| `/v1/cost/estimate-turn` | — | `app/src/infrastructure/http/handlers/routes/cost-channel-routes.ts` |
| `/v1/cron` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/cron-routes.ts` |
| `/v1/cron/:p` | — | `app/src/infrastructure/http/handlers/routes/cron-routes.ts` |
| `/v1/cron/:p/history:p` | — | `app/src/infrastructure/http/handlers/routes/cron-routes.ts` |
| `/v1/cron/:p/pause` | — | `app/src/infrastructure/http/handlers/routes/cron-routes.ts` |
| `/v1/cron/:p/resume` | — | `app/src/infrastructure/http/handlers/routes/cron-routes.ts` |
| `/v1/cron/:p/run` | — | `app/src/infrastructure/http/handlers/routes/cron-routes.ts` |
| `/v1/cron/ended` | `DELETE` | `app/src/infrastructure/http/handlers/routes/cron-routes.ts` |
| `/v1/cron/limits` | `GET` | `app/src/infrastructure/http/handlers/routes/cron-routes.ts` |
| `/v1/cron/preview` | `POST` | `app/src/infrastructure/http/handlers/routes/cron-routes.ts` |
| `/v1/cron/runs` | `GET` | `app/src/infrastructure/http/handlers/routes/cron-routes.ts` |
| `/v1/cron/status` | `GET` | `app/src/infrastructure/http/handlers/routes/cron-routes.ts` |
| `/v1/diagnostics` | `GET` | `app/src/infrastructure/http/handlers/routes/system-routes.ts` |
| `/v1/diagnostics/export` | `POST` | `app/src/infrastructure/http/handlers/routes/system-routes.ts` |
| `/v1/diagnostics/resource-governor` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/diagnostics/sandbox/probe` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/diagnostics/startup-error` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/diagnostics/tools` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/directory-picker/list` | `GET` | `app/src/infrastructure/http/handlers/routes/system-routes.ts` |
| `/v1/directory-picker/mkdir` | `POST` | `app/src/infrastructure/http/handlers/routes/system-routes.ts` |
| `/v1/dsh-compat` | — | `app/src/infrastructure/http/handlers/routes/dsh-compat-routes.ts` |
| `/v1/dsh-compat/panel` | `GET` | `app/src/infrastructure/http/handlers/routes/dsh-compat-routes.ts` |
| `/v1/errors/report` | `POST` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/evals/ablation` | `GET` | `app/src/infrastructure/http/handlers/routes/evals-routes.ts` |
| `/v1/events` | — | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/extensions` | — | `app/src/infrastructure/http/handlers/routes/extension-routes.ts` |
| `/v1/extensions/diagnostics` | `GET` | `app/src/infrastructure/http/handlers/routes/extension-routes.ts` |
| `/v1/extensions/feedback` | `GET` | `app/src/infrastructure/http/handlers/routes/extension-routes.ts` |
| `/v1/extensions/feedback/preview` | `POST` | `app/src/infrastructure/http/handlers/routes/extension-routes.ts` |
| `/v1/extensions/feedback/save` | `POST` | `app/src/infrastructure/http/handlers/routes/extension-routes.ts` |
| `/v1/extensions/inspect-source` | — | `app/src/infrastructure/http/handlers/routes/extension-routes.ts` |
| `/v1/extensions/install-source` | — | `app/src/infrastructure/http/handlers/routes/extension-routes.ts` |
| `/v1/extensions/official` | `GET` | `app/src/infrastructure/http/handlers/routes/extension-routes.ts` |
| `/v1/files/convert` | `POST` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/files/detect` | `POST` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/files/health` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/files/list` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/files/read` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/files/registry/delete` | `DELETE` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/files/registry/detail` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/files/registry/list` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/files/registry/search` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/files/registry/stats` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/files/send-to-ai` | `POST` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/files/upload` | `POST` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/flows` | `GET` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/flows/:p` | `GET` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/gateway/outbound/stream` | `GET` | `app/src/infrastructure/http/handlers/routes/cost-channel-routes.ts` |
| `/v1/git/status` | `GET` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/goals` | — | `app/src/infrastructure/http/handlers/routes/goal-routes.ts` |
| `/v1/health/report` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/images/delete` | `DELETE` | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/images/list` | `GET` | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/images/metadata` | `GET` | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/images/static` | — | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/images/upload` | `POST` | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/inbox` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/inbox/approve-all` | `POST` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/inbox/count` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/infrastructure/status` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/kanban` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/kanban/:p` | `DELETE`, `PUT` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/kanban/:p/:p` | — | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/kanban/:p/move` | `PUT` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/knowledge` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/:p:p` | `DELETE`, `PUT` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/:p/faq` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/:p/faq/:p` | — | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/:p/faq/batch-delete` | — | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/:p/faq/categories` | — | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/:p/faq/import` | — | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/:p/faq/search` | `GET` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/bases` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/bases/:p` | `DELETE`, `PUT` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/bases/:p/clone` | `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/bases/:p/duplicate` | — | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/batch-delete` | `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/batch-tag` | `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/compile` | `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/compile-status` | `GET` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/config` | `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/datasources` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/doc` | `GET` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/docs` | `PUT` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/export` | `GET` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/export-to-notebook` | `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/graph` | `GET` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/graph/edges` | — | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/health` | `GET` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/import-from-file` | `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/ingest` | `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/lineage` | `GET` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/raw-files` | `GET` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/raw-preview` | `GET` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/restore` | `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/restore-trash` | `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/save-from-chat` | `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/search` | `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/snapshots` | `GET` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/trash` | `DELETE`, `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/knowledge/upload` | `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/llama/config` | — | `app/src/infrastructure/http/handlers/routes/llama-routes.ts` |
| `/v1/llama/download` | `POST` | `app/src/infrastructure/http/handlers/routes/llama-routes.ts` |
| `/v1/llama/force-kill` | `POST` | `app/src/infrastructure/http/handlers/routes/llama-routes.ts` |
| `/v1/llama/force-restart` | `POST` | `app/src/infrastructure/http/handlers/routes/llama-routes.ts` |
| `/v1/llama/hardware` | `GET` | `app/src/infrastructure/http/handlers/routes/llama-routes.ts` |
| `/v1/llama/logs` | `GET` | `app/src/infrastructure/http/handlers/routes/llama-routes.ts` |
| `/v1/llama/logs/stream` | `GET` | `app/src/infrastructure/http/handlers/routes/llama-routes.ts` |
| `/v1/llama/migrate` | `POST` | `app/src/infrastructure/http/handlers/routes/llama-routes.ts` |
| `/v1/llama/migrate/cancel` | `POST` | `app/src/infrastructure/http/handlers/routes/llama-routes.ts` |
| `/v1/llama/models/:p` | — | `app/src/infrastructure/http/handlers/routes/llama-routes.ts` |
| `/v1/llama/recommendations` | `GET` | `app/src/infrastructure/http/handlers/routes/llama-routes.ts` |
| `/v1/llama/restart` | `POST` | `app/src/infrastructure/http/handlers/routes/llama-routes.ts` |
| `/v1/llama/status` | `GET` | `app/src/infrastructure/http/handlers/routes/llama-routes.ts` |
| `/v1/mcp/marketplace/categories` | `GET` | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/mcp/marketplace/installed` | `GET` | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/mcp/marketplace/registries` | `GET` | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/mcp/marketplace/search` | `GET` | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/mcp/marketplace/servers/:p` | — | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/mcp/marketplace/servers/:p/install` | — | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/mcp/marketplace/servers/:p/toggle` | — | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/mcp/marketplace/servers/:p/uninstall` | — | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/mcp/oauth/callback` | `GET` | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/mcp/servers` | `POST` | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/mcp/servers/:p/config` | `PUT` | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/mcp/servers/:p/verify` | `POST` | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/mcp/tools` | `GET` | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/mcp/tools/:p/toggle` | `PATCH` | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/media/subtitle` | `POST` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/media/subtitle/:p/download` | — | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/media/templates` | `GET` | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/memory` | `DELETE`, `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/:p` | `DELETE`, `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/:p/summary` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/consolidate` | `POST` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/dream` | `POST` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/dream/cycles` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/dream/cycles/:p` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/dream/cycles/analytics` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/search` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/stats` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/sync` | `POST` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/sync-status` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/team/audit` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/team/conflicts` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/team/conflicts/resolve` | `POST` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/team/status` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/team/sync` | `POST` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/memory/weights` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/metrics/path-guard` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/metrics/path-guard/reset` | `POST` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/metrics/tools` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/models` | `GET`, `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/:p` | `DELETE`, `PUT` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/:p/toggle` | `PATCH` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/app-config` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/app-config/:p` | `DELETE`, `GET`, `PUT` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/bulk` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/bulk-import` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/capabilities` | `GET`, `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/capabilities/:p` | `DELETE`, `GET`, `PUT` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/capabilities/batch` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/capabilities/categories` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/capabilities/task-mappings` | `GET`, `PUT` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/capabilities/validate` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/config/export` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/config/import` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/current` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/default` | `PUT` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/diagnostics` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/orphans` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/phase-mapping` | `GET`, `PUT` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/pricing/sync` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/probe` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/switch` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/tasks` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/tasks/definitions` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/tasks/validate` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/models/test` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/monitor/alerts` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/monitor/alerts/:p/acknowledge` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/monitor/logs` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/monitor/logs/cleanup` | `POST` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/monitor/logs/diagnostics` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/monitor/logs/export` | `POST` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/monitor/logs/stream` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/monitor/metrics` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/monitor/orchestration` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/monitor/otel/metrics` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/monitor/run-logs` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/monitor/sessions` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/monitor/sessions/:p` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/monitor/sessions/summary` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/monitor/summary` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/monitor/tool-metrics` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/monitoring/errors` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/notebooks` | `POST` | `app/src/infrastructure/http/handlers/routes/notebook-routes.ts` |
| `/v1/notebooks/:p` | — | `app/src/infrastructure/http/handlers/routes/notebook-routes.ts` |
| `/v1/notebooks/:p/move` | — | `app/src/infrastructure/http/handlers/routes/notebook-routes.ts` |
| `/v1/notebooks/:p/rename` | — | `app/src/infrastructure/http/handlers/routes/notebook-routes.ts` |
| `/v1/notebooks/:p/snapshots` | — | `app/src/infrastructure/http/handlers/routes/notebook-routes.ts` |
| `/v1/notebooks/audit` | `GET` | `app/src/infrastructure/http/handlers/routes/notebook-routes.ts` |
| `/v1/notebooks/batch-delete` | `POST` | `app/src/infrastructure/http/handlers/routes/notebook-routes.ts` |
| `/v1/notebooks/digest` | `GET` | `app/src/infrastructure/http/handlers/routes/notebook-routes.ts` |
| `/v1/notebooks/open-md` | `POST` | `app/src/infrastructure/http/handlers/routes/notebook-routes.ts` |
| `/v1/notebooks/search` | `GET` | `app/src/infrastructure/http/handlers/routes/notebook-routes.ts` |
| `/v1/notebooks/settings` | `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/notebook-routes.ts` |
| `/v1/notebooks/stats` | `GET` | `app/src/infrastructure/http/handlers/routes/notebook-routes.ts` |
| `/v1/notebooks/trash` | `DELETE`, `GET` | `app/src/infrastructure/http/handlers/routes/notebook-routes.ts` |
| `/v1/notebooks/trash/:p` | — | `app/src/infrastructure/http/handlers/routes/notebook-routes.ts` |
| `/v1/notebooks/trash/restore` | `POST` | `app/src/infrastructure/http/handlers/routes/notebook-routes.ts` |
| `/v1/notifications` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/notifications/:p:p` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/notifications/batch` | `PATCH` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/notifications/read-all` | `PATCH` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/notifications/search` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/notifications/unread-count` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/oauth/providers` | `GET` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/oauth/providers/:p` | `PUT` | `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts` |
| `/v1/patterns` | `GET` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/patterns/export` | `POST` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/pdca/:p` | `GET` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/pdca/:p/abort` | `POST` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/pdca/:p/audit` | `GET` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/pdca/:p/confirm` | `POST` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/pdca/:p/resume` | `POST` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/pdca/:p/step/:p/decide` | — | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/pdca/:p/step/:p/review` | — | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/pdca/decisions` | `GET` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/pdca/list` | `POST` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/pdca/start` | `POST` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/permissions/approvals/pause` | `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/permissions/metrics` | `GET` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/permissions/rbac` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/permissions/rules` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/permissions/rules/:p` | `DELETE`, `PUT` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/permissions/rules/export` | `GET` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/permissions/rules/health` | `GET` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/permissions/rules/import` | `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/permissions/rules/simulate` | `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/plans` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/plans/:p` | `GET` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/plans/:p/abort` | `POST` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/plans/:p/dag` | `GET` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/plans/:p/execute` | `POST` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/plugins/marketplace/categories` | `GET` | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/plugins/marketplace/installed` | `GET` | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/plugins/marketplace/pending` | `GET` | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/plugins/marketplace/plugins/:p` | — | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/plugins/marketplace/plugins/:p/capabilities` | — | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/plugins/marketplace/plugins/:p/config` | — | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/plugins/marketplace/plugins/:p/install` | — | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/plugins/marketplace/plugins/:p/uninstall` | — | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/plugins/marketplace/search` | `GET` | `app/src/infrastructure/http/handlers/routes/marketplace-mcp-routes.ts` |
| `/v1/pricing` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/pricing/:p` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/projects` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p` | `DELETE`, `GET`, `PATCH` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/artifacts` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/artifacts/:p` | — | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/autonomy` | `PUT` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/context` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/engine-hook` | `POST` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/files` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/files/:p` | `DELETE` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/history` | `GET` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/items` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/items/:p` | `DELETE`, `PATCH` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/relocate` | `POST` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/requirements` | `GET` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/summaries` | `GET` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/worktrees` | `GET` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/worktrees/actions` | — | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/worktrees/handoff` | — | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/:p/worktrees/remove` | — | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/health` | `GET` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/health/cleanup` | `POST` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/migrate` | `POST` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/migrate-files` | `POST` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/projects/reorder` | `POST` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/providers` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/providers/:p` | `DELETE`, `GET`, `PUT` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/providers/:p/models` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/providers/:p/test` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/providers/:p/toggle` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/providers/presets` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/providers/stats` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/providers/status` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/research/start` | `POST` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/research/status` | `GET` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/research/stop` | `POST` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/router/config` | `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/sandbox/config` | `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/sandbox/integrity` | `GET` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/sandbox/integrity/repair` | `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/sandbox/status` | `GET` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/security/audit-logs` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/security/dashboard` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/semantic/index` | `DELETE`, `POST` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/semantic/index/status` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/semantic/index/task` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/semantic/search` | `GET` | `app/src/infrastructure/http/handlers/routes/memory-files-routes.ts` |
| `/v1/sessions` | `DELETE`, `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts`<br>`app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p` | `DELETE`, `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts`<br>`app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p/archive` | `POST` | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p/attach` | `GET` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/checkpoints/latest` | — | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/compact` | `POST` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/continue` | `POST` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/events` | `GET` | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p/events/export` | `GET` | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p/events/search:p` | — | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p/fork` | `POST` | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p/input-queue` | `GET` | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p/input-queue/reorder` | — | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p/lineage` | `GET` | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p/memory` | `GET` | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p/messages` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/messages/:p` | — | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/messages/:p/blocks` | — | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/messages/truncate` | — | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/meta` | `PATCH` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/observation` | `GET` | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p/read-state` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p/recover-stale` | `POST` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/restore` | `POST` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/resume` | `POST` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/round-summaries` | — | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/stats` | `GET` | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p/steer` | `POST` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/steer/:p` | `DELETE` | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p/stop` | `POST` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/streaming` | `GET` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/switch` | `POST` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/timeline` | `GET` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/title` | `POST` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/:p/turn-outline` | `GET` | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p/unarchive` | `POST` | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/:p/workspace` | `GET` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/attachments/owners:p` | — | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/batch-delete` | `POST` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/current` | `GET` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/import-external:p` | — | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/import-external/candidates:p` | — | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/messages/search` | `GET` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/prune` | `POST` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/sessions/recovery/candidates:p` | — | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/references/context:p` | — | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/references/resolve:p` | — | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/search/events:p` | — | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/search/events/stream:p` | — | `app/src/infrastructure/http/handlers/routes/session-observability-routes.ts` |
| `/v1/sessions/trash` | `GET` | `app/src/infrastructure/http/handlers/routes/chat-session-routes.ts` |
| `/v1/settings/:p` | `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/settings/data-directory` | `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/settings/projects-directory` | `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/:p` | `DELETE`, `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/:p/clone` | `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/:p/disable` | `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/:p/enable` | `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/:p/files` | `GET` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/:p/pin` | `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/:p/toggle` | `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/:p/uninstall` | `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/:p/update` | `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/categories` | `GET` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/executable` | `GET` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/export` | `GET` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/import` | `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/install` | `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/quality` | `GET` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/recommended` | `GET` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/search` | `GET` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/sources` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/sources/:p` | `DELETE` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/system` | `GET` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/system/:p/content` | `GET` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/system/:p/files/content` | `GET` | `app/src/ai/ModelManagementAPI.ts`<br>`app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/skills/usage` | `GET` | `app/src/infrastructure/http/handlers/routes/config-skills-routes.ts` |
| `/v1/soul` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/state/all` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/system/estop` | `DELETE`, `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/system-routes.ts` |
| `/v1/system/shutdown` | `POST` | `app/src/infrastructure/http/handlers/routes/system-routes.ts` |
| `/v1/system/sleep/resolve` | `POST` | `app/src/infrastructure/http/handlers/routes/system-routes.ts` |
| `/v1/task-registry/tasks` | `GET` | `app/src/infrastructure/http/handlers/routes/task-agent-routes.ts` |
| `/v1/task-registry/tasks/:p` | `DELETE` | `app/src/infrastructure/http/handlers/routes/task-agent-routes.ts` |
| `/v1/task-registry/tasks/:p/cancel` | — | `app/src/infrastructure/http/handlers/routes/task-agent-routes.ts` |
| `/v1/tasks` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/workspace-routes.ts` |
| `/v1/tasks/:p` | `DELETE`, `GET`, `PATCH` | `app/src/infrastructure/http/handlers/routes/workspace-routes.ts` |
| `/v1/tasks/:p/children` | `GET` | `app/src/infrastructure/http/handlers/routes/workspace-routes.ts` |
| `/v1/tasks/pdca/metrics` | `GET` | `app/src/infrastructure/http/handlers/routes/plan-flow-routes.ts` |
| `/v1/tools` | `GET` | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/tools/:p/execute` | `POST` | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/tools/visibility` | `GET` | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/trace/stats` | `GET` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/translate` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/translate/alternatives` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/translate/history` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/translate/history/:p/star` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/translate/history/delete` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/translate/history/export` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/translate/stream` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/tts/health` | `GET` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/tts/personas` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/tts/personas/:p` | `DELETE`, `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/tts/personas/:p/bind` | `PUT` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/tts/personas/:p/default` | — | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/tts/personas/bindings` | `GET` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/tts/personas/default` | `GET` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/tts/providers` | `GET` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/tts/providers/:p/config` | — | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/tts/stop` | `POST` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/tts/synthesize` | `POST` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/usage/balance` | `POST` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/usage/balances` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/usage/cost/range` | `GET` | `app/src/infrastructure/http/handlers/routes/cost-usage-routes.ts` |
| `/v1/usage/cost/reconcile` | `GET` | `app/src/infrastructure/http/handlers/routes/cost-usage-routes.ts` |
| `/v1/usage/cost/records` | `GET` | `app/src/infrastructure/http/handlers/routes/cost-usage-routes.ts` |
| `/v1/usage/cost/report` | `GET` | `app/src/infrastructure/http/handlers/routes/cost-usage-routes.ts` |
| `/v1/usage/cost/summary` | `GET` | `app/src/infrastructure/http/handlers/routes/cost-usage-routes.ts` |
| `/v1/usage/logs` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/usage/models` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/usage/providers` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/usage/summary` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/usage/trend` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/user` | `GET` | `app/src/ai/ModelManagementAPI.ts` |
| `/v1/vfs/mounts` | `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/vfs-mounts-routes.ts` |
| `/v1/video/tasks` | — | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/videos/by-source-image` | `GET` | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/videos/delete` | `DELETE` | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/videos/extract-audio` | `POST` | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/videos/list` | `GET` | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/videos/metadata` | `GET` | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/videos/static` | — | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/videos/thumbnail` | `GET` | `app/src/infrastructure/http/handlers/routes/tool-media-routes.ts` |
| `/v1/voice/health` | `GET` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/voice/providers` | `GET` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/voice/session/:p` | `GET` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/voice/session/:p/end` | `POST` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/voice/session/start` | `POST` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/voice/sessions` | `GET` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/voice/settings` | `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/voice/stream/:p` | `GET` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/voice/transcribe` | `POST` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/voice/tts` | `POST` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/voice/upload` | `POST` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/voice/voices` | `GET` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/voice/wake/start` | `POST` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/voice/wake/status` | `GET` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/voice/wake/stop` | `POST` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/voice/wakeword/:p/test` | `POST` | `app/src/infrastructure/http/handlers/routes/voice-routes.ts` |
| `/v1/wechat/cli-status` | `GET` | `app/src/infrastructure/http/handlers/routes/channel-surface-routes.ts` |
| `/v1/workflows/runs` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workflows/templates` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workflows/templates/:p` | `DELETE`, `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workflows/templates/:p/run` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workflows/templates/validate` | `POST` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces` | `GET` | `app/src/infrastructure/http/handlers/routes/workspace-item-routes.ts`<br>`app/src/infrastructure/http/handlers/routes/workspace-routes.ts` |
| `/v1/workspaces/:p` | `DELETE` | `app/src/infrastructure/http/handlers/routes/workspace-routes.ts` |
| `/v1/workspaces/:p/agent-model-bindings` | — | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/workspaces/:p/changesets/:p` | — | `app/src/infrastructure/http/handlers/routes/workspace-routes.ts` |
| `/v1/workspaces/:p/changesets/:p/files` | — | `app/src/infrastructure/http/handlers/routes/workspace-routes.ts` |
| `/v1/workspaces/:p/changesets/:p/summary` | — | `app/src/infrastructure/http/handlers/routes/workspace-routes.ts` |
| `/v1/workspaces/:p/config` | `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/workspace-routes.ts` |
| `/v1/workspaces/:p/cost/budget` | — | `app/src/infrastructure/http/handlers/routes/cost-usage-routes.ts` |
| `/v1/workspaces/:p/cost/report` | — | `app/src/infrastructure/http/handlers/routes/cost-usage-routes.ts` |
| `/v1/workspaces/:p/council` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces/:p/council/:p` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces/:p/council/:p/statement` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces/:p/council/:p/stream` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces/:p/intelligence/bottleneck` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces/:p/intelligence/decision` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces/:p/intelligence/escalate` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces/:p/intelligence/escalations` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces/:p/intelligence/impact` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces/:p/intelligence/release` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces/:p/intelligence/resources` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces/:p/intelligence/risks` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces/:p/intelligence/schedule` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces/:p/items` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/workspace-routes.ts` |
| `/v1/workspaces/:p/items/:p` | — | `app/src/infrastructure/http/handlers/routes/workspace-routes.ts` |
| `/v1/workspaces/:p/items/:p/changesets` | — | `app/src/infrastructure/http/handlers/routes/workspace-routes.ts` |
| `/v1/workspaces/:p/items/:p/orchestration` | — | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/workspaces/:p/items/:p/orchestration/history` | — | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/workspaces/:p/items/:p/orchestration/stream` | — | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/workspaces/:p/items/review` | — | `app/src/infrastructure/http/handlers/routes/workspace-item-routes.ts` |
| `/v1/workspaces/:p/items/search` | — | `app/src/infrastructure/http/handlers/routes/workspace-item-routes.ts` |
| `/v1/workspaces/:p/liri/detect` | `GET` | `app/src/infrastructure/http/handlers/routes/workspace-routes.ts` |
| `/v1/workspaces/:p/liri/init` | `POST` | `app/src/infrastructure/http/handlers/routes/workspace-routes.ts` |
| `/v1/workspaces/:p/projects` | `GET` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/workspaces/:p/projects/:p` | — | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/workspaces/:p/projects/:p/board` | — | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/workspaces/:p/projects/:p/decompose` | — | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/workspaces/:p/projects/:p/items` | — | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/workspaces/:p/projects/:p/rules` | — | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |
| `/v1/workspaces/:p/rules` | `GET`, `PUT` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts`<br>`app/src/infrastructure/http/handlers/routes/workspace-routes.ts` |
| `/v1/workspaces/:p/rules/:p` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces/:p/rules/load` | `POST` | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces/:p/rules/overview` | — | `app/src/infrastructure/http/handlers/routes/monitor-command-routes.ts` |
| `/v1/workspaces/:p/sessions` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/workspace-routes.ts` |
| `/v1/workspaces/:p/swarm` | `GET` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/workspaces/:p/teams` | `GET`, `POST` | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/workspaces/:p/teams/:p` | — | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/workspaces/:p/teams/:p/members` | — | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/workspaces/:p/teams/:p/members/:p` | — | `app/src/infrastructure/http/handlers/routes/knowledge-routes.ts` |
| `/v1/workspaces/:p/templates` | `GET` | `app/src/infrastructure/http/handlers/routes/project-routes.ts` |

## 对拍摘要

- 仅后端有、客户端未匹配路径（134）：
- `/v1/agent-roles`
- `/v1/agent-roles/:p`
- `/v1/agents/catalog`
- `/v1/agents/control`
- `/v1/agents/loops`
- `/v1/agents/loops/shadow`
- `/v1/agents/pause`
- `/v1/agents/resume`
- `/v1/agents/runs`
- `/v1/agents/usage`
- `/v1/app/info`
- `/v1/audio/static`
- `/v1/autonomy/status`
- `/v1/channels/inbound/stream`
- `/v1/channels/mobile/messages`
- `/v1/channels/mobile/pairing/code`
- `/v1/channels/mobile/pairing/verify`
- `/v1/channels/monitor/stream`
- `/v1/checkpoints`
- `/v1/checkpoints/:p`
- `/v1/checkpoints/:p/rollback`
- `/v1/client-memory/report`
- `/v1/cron/:p/history:p`
- `/v1/cron/:p/pause`
- `/v1/cron/:p/resume`
- `/v1/diagnostics/resource-governor`
- `/v1/diagnostics/startup-error`
- `/v1/diagnostics/tools`
- `/v1/dsh-compat`
- `/v1/dsh-compat/panel`
- `/v1/errors/report`
- `/v1/extensions`
- `/v1/extensions/diagnostics`
- `/v1/extensions/feedback`
- `/v1/extensions/feedback/preview`
- `/v1/extensions/feedback/save`
- `/v1/extensions/inspect-source`
- `/v1/extensions/install-source`
- `/v1/extensions/official`
- `/v1/files/health`
- `/v1/files/registry/list`
- `/v1/flows`
- `/v1/flows/:p`
- `/v1/gateway/outbound/stream`
- `/v1/git/status`
- `/v1/images/metadata`
- `/v1/inbox`
- `/v1/inbox/approve-all`
- `/v1/inbox/count`
- `/v1/mcp/oauth/callback`
- `/v1/media/subtitle`
- `/v1/media/subtitle/:p/download`
- `/v1/media/templates`
- `/v1/metrics/path-guard`
- `/v1/metrics/path-guard/reset`
- `/v1/metrics/tools`
- `/v1/models/config/export`
- `/v1/models/config/import`
- `/v1/models/tasks/validate`
- `/v1/monitor/orchestration`
- `/v1/monitor/otel/metrics`
- `/v1/monitor/tool-metrics`
- `/v1/monitoring/errors`
- `/v1/notebooks/:p/move`
- `/v1/notebooks/:p/rename`
- `/v1/oauth/providers`
- `/v1/oauth/providers/:p`
- `/v1/pdca/:p/abort`
- `/v1/pdca/:p/audit`
- `/v1/pdca/:p/confirm`
- `/v1/pdca/:p/resume`
- `/v1/pdca/:p/step/:p/decide`
- `/v1/pdca/:p/step/:p/review`
- `/v1/permissions/metrics`
- `/v1/projects/:p/artifacts`
- `/v1/projects/:p/artifacts/:p`
- `/v1/projects/:p/autonomy`
- `/v1/projects/:p/context`
- `/v1/projects/:p/engine-hook`
- `/v1/projects/:p/files`
- `/v1/projects/:p/files/:p`
- `/v1/projects/:p/history`
- `/v1/projects/:p/relocate`
- `/v1/projects/:p/summaries`
- `/v1/projects/:p/worktrees/actions`
- `/v1/projects/:p/worktrees/handoff`
- `/v1/projects/:p/worktrees/remove`
- `/v1/projects/health/cleanup`
- `/v1/sandbox/integrity`
- `/v1/sandbox/integrity/repair`
- `/v1/sessions/:p/continue`
- `/v1/sessions/:p/events/search:p`
- `/v1/sessions/attachments/owners:p`
- `/v1/sessions/import-external/candidates:p`
- `/v1/sessions/recovery/candidates:p`
- `/v1/sessions/references/context:p`
- `/v1/sessions/references/resolve:p`
- `/v1/sessions/search/events:p`
- `/v1/sessions/search/events/stream:p`
- `/v1/settings/data-directory`
- `/v1/settings/projects-directory`
- `/v1/soul`
- `/v1/system/shutdown`
- `/v1/task-registry/tasks`
- `/v1/task-registry/tasks/:p`
- `/v1/task-registry/tasks/:p/cancel`
- `/v1/tasks/pdca/metrics`
- `/v1/tts/personas`
- `/v1/tts/personas/:p`
- `/v1/tts/personas/:p/bind`
- `/v1/tts/personas/:p/default`
- `/v1/tts/personas/bindings`
- `/v1/tts/personas/default`
- `/v1/tts/stop`
- `/v1/tts/synthesize`
- `/v1/user`
- `/v1/videos/by-source-image`
- `/v1/videos/extract-audio`
- `/v1/videos/metadata`
- `/v1/videos/static`
- `/v1/videos/thumbnail`
- `/v1/workspaces/:p/council/:p/statement`
- `/v1/workspaces/:p/council/:p/stream`
- `/v1/workspaces/:p/intelligence/bottleneck`
- `/v1/workspaces/:p/intelligence/release`
- `/v1/workspaces/:p/items/:p/orchestration/history`
- `/v1/workspaces/:p/items/:p/orchestration/stream`
- `/v1/workspaces/:p/projects`
- `/v1/workspaces/:p/projects/:p`
- `/v1/workspaces/:p/projects/:p/board`
- `/v1/workspaces/:p/projects/:p/decompose`
- `/v1/workspaces/:p/projects/:p/items`
- `/v1/workspaces/:p/projects/:p/rules`
- `/v1/workspaces/:p/templates`
- 仅客户端有、后端未匹配路径（44）：
- `/v1/calendar/events`
- `/v1/calendar/events/:p`
- `/v1/calendar/events/:p/status`
- `/v1/calendar/events/batch-status`
- `/v1/calendar/export/:p`
- `/v1/calendar/merged`
- `/v1/calendar/overdue-check`
- `/v1/calendar/status`
- `/v1/doc/delete`
- `/v1/doc/download`
- `/v1/doc/edit`
- `/v1/doc/edit-sessions`
- `/v1/doc/edit-sessions/%3Ap`
- `/v1/doc/edit-sessions/%3Ap/commit`
- `/v1/doc/edit-sessions/%3Ap/discard`
- `/v1/doc/edit-sessions/%3Ap/form-fields`
- `/v1/doc/edit-sessions/%3Ap/operations`
- `/v1/doc/edit-sessions/%3Ap/overlays`
- `/v1/doc/edit-sessions/%3Ap/rebase`
- `/v1/doc/edit-sessions/%3Ap/redo`
- `/v1/doc/edit-sessions/%3Ap/undo`
- `/v1/doc/export`
- `/v1/doc/history`
- `/v1/doc/pdf-form-fields?path=%3Ap`
- `/v1/doc/print`
- `/v1/doc/rename`
- `/v1/doc/status`
- `/v1/doc/templates/remote`
- `/v1/doc/templates/remote/install`
- `/v1/doc/templates/remote/uninstall`
- `/v1/doc/undo`
- `/v1/doc/upload`
- `/v1/mail/:p`
- `/v1/mail/:p/attachments/undefined`
- `/v1/mail/:p/read`
- `/v1/mail/config`
- `/v1/mail/inbox`
- `/v1/mail/search`
- `/v1/mail/send`
- `/v1/mail/sent`
- `/v1/mail/status`
- `/v1/officecli/install`
- `/v1/officecli/install/cancel`
- `/v1/officecli/status`
