<!-- 由 `bun run gen:support-levels` 生成，请勿手改；校验见 `bun run lint:support-levels` -->
# 支持等级台账（SUPPORT LEVELS）

> 目的：把「哪些通道 / 工具在被持续验证」摊开，避免上游 API 变更后长期无人发现。
> 更新：`cd app && bun run gen:support-levels` ｜ 校验：`bun run lint:support-levels`（CI + pre-commit 门禁）。

## 口径（可核对，不替代产品判断）

| 等级 | 判据 |
|---|---|
| `core` | 有**专属信号**（见下方两种），见「专属测试证据」列 |
| `community` | 随包分发，但无专属信号 ⇒ 回归覆盖不足，优先补测试 |
| `experimental` | 维护者在 `.trae/architecture/support-levels.json` 显式标注 |

- 专属信号只有两种，**普通字符串提及不再计入**（2026-10-31 收紧）：
  ① 测试**文件名归一化后以该标识开头**（如 `bashPermissionInjection` ⇒ `bash`、
     `powerShellTrustLevel` ⇒ `powershell`、`notebook.test.ts` ⇒ `notebook`）；
  ② 测试**直接 import 其实现类**（如 `import { FileEditTool }` ⇒ `file_edit`）。
- 附加约束：通道证据须位于 `app/tests/channels/**`；单文件涉及 >5 个标识视为「列举型」测试，其 import 不作证据。
- 2026-12-19 收紧：`*Stub.test.ts` / `*Config.test.ts` 的**文件名**不再直接作为专属验证信号（只验证配置解析或占位实现者不升 `core`）；但若其直接 import 实现类/工厂（如 `signalStub` 的 `createSignalChannel`、`ircStub` 的本地 TCP 协议测试），仍按「实现类导入」计入证据；纯配置测试需要时用 overrides 显式登记。
- 收紧原因（实证）：旧判据「任意测试里出现过带引号的标识」把埋点字符串（`analyticsIdentityBuckets` 的 `file_write`）、
  模型类型（`deriveModelType` 的 `image`）、XML 解析样本（`InvokeXmlParser` 的 `bash`）都算成「专属测试」，
  令 `core` 被稀释 —— 证据列看起来权威，实际只是"某处提到过"。
- 维护者可用 overrides 覆盖等级（如把有集成测试但文件名不指代的通道标为 `core`，或把新通道标 `experimental`）。
- P2-4（2026-11-22）：「治理维度证据」列来自 `.trae/architecture/tool-governance-matrix.json`（`bun run gen:tool-governance` 生成），
  格式为「风险档 · 结论」；消息通道无矩阵行 ⇒ `—`。
- 2026-12-19：消息通道表新增「交互卡片 / 文件上传 / 图片消息」列，直接解析各通道源码中的 `ChannelCapabilities`（单一事实源）；
  `✓` = 声明支持，`—` = 声明不支持；解析不到或字段缺失即生成失败（不静默降级）。

## 汇总

| 面 | 总数 | core | community | experimental |
|---|---:|---:|---:|---:|
| 消息通道 | 27 | 16 | 10 | 1 |
| 内建工具 | 85 | 74 | 11 | 0 |

## 消息通道

| 标识 | 支持等级 | 专属测试证据 | 治理维度证据 | 交互卡片 | 文件上传 | 图片消息 |
|---|---|---|---|---|---|---|
| `mobile` | core | `app/tests/channels/mobileApprovalAction.test.ts`（测试文件名） | — | ✓ | — | — |
| `telegram` | core | `app/tests/channels/telegramRequestShape.test.ts`（测试文件名） | — | ✓ | ✓ | ✓ |
| `discord` | core | `app/tests/channels/discordRequestShape.test.ts`（测试文件名） | — | ✓ | ✓ | ✓ |
| `qq` | core | `app/tests/channels/qqFileTransferPayload.test.ts`（测试文件名） | — | — | ✓ | ✓ |
| `dingtalk` | core | `app/tests/channels/dingtalkRobotMessage.test.ts`（测试文件名） | — | ✓ | — | — |
| `feishu` | core | `app/tests/channels/feishuCardAction.test.ts`（测试文件名） | — | ✓ | ✓ | ✓ |
| `wechat` | core | `app/tests/channels/wechatIngress.test.ts`（测试文件名） | — | — | — | ✓ |
| `slack` | core | `app/tests/channels/slackRequestShape.test.ts`（测试文件名） | — | ✓ | ✓ | ✓ |
| `line` | core | `app/tests/channels/lineRequestShape.test.ts`（测试文件名） | — | ✓ | ✓ | ✓ |
| `irc` | core | `app/tests/channels/ircStub.test.ts`（实现类导入） | — | — | — | — |
| `nostr` | experimental | `app/tests/channels/nostrStub.test.ts`（实现类导入） | — | — | — | — |
| `email` | core | `app/tests/channels/emailChannelDefaultTrust.test.ts`（测试文件名） | — | — | ✓ | ✓ |
| `sms` | core | `app/tests/channels/smsProviderRequests.test.ts`（测试文件名） | — | — | — | — |
| `webhook` | core | `app/tests/channels/WebhookVerify.test.ts`（测试文件名） | — | — | — | — |
| `wecom` | core | `app/tests/channels/wecomRequestShape.test.ts`（测试文件名） | — | — | ✓ | ✓ |
| `googlechat` | core | `app/tests/channels/googlechatRequestShape.test.ts`（测试文件名） | — | ✓ | ✓ | ✓ |
| `msteams` | community | —（无专属测试） | — | ✓ | ✓ | ✓ |
| `zalo` | community | —（无专属测试） | — | — | ✓ | ✓ |
| `yuanbao` | community | —（无专属测试） | — | — | ✓ | ✓ |
| `whatsapp` | community | —（无专属测试） | — | ✓ | ✓ | ✓ |
| `signal` | core | `app/tests/channels/signalStub.test.ts`（实现类导入） | — | — | ✓ | ✓ |
| `matrix` | community | —（无专属测试） | — | — | ✓ | ✓ |
| `facebook` | community | —（无专属测试） | — | ✓ | ✓ | ✓ |
| `twitter` | community | —（无专属测试） | — | — | ✓ | ✓ |
| `claude` | community | —（无专属测试） | — | — | — | — |
| `mattermost` | community | —（无专属测试） | — | — | ✓ | ✓ |
| `bluebubbles` | community | —（无专属测试） | — | — | ✓ | ✓ |

## 内建工具

| 标识 | 支持等级 | 专属测试证据 | 治理维度证据 |
|---|---|---|---|
| `agent` | core | `app/tests/agent/agentAssignment.test.ts`（测试文件名） | write · pass |
| `agents_list` | core | `app/tests/tools/agentsListCapacityWeight.test.ts`（测试文件名） | read · pass |
| `ask_user_question` | core | `app/tests/tools/ask-user-question.test.ts`（测试文件名） | discuss · pass |
| `audio_play` | core | `app/tests/voice/audioPlayback.test.ts`（测试文件名） | read · pass |
| `bash` | core | `app/tests/permission/bashPermissionInjection.test.ts`（测试文件名） | shell · pass |
| `brief` | core | `app/tests/commands/briefCommand.test.ts`（测试文件名） | write · pass |
| `broadcast` | community | —（无专属测试） | external · pass |
| `browser` | core | `app/tests/mcp/browserMcpBridge.test.ts`（测试文件名） | external · pass |
| `browser_vision` | core | `app/tests/tools/browserVisionTool.test.ts`（测试文件名） | external · pass |
| `camera` | core | `app/tests/media/CameraTool.test.ts`（测试文件名） | external · pass |
| `canvas` | core | `app/tests/tools/canvasCreateDimensions.test.ts`（测试文件名） | write · pass |
| `channel` | core | `app/tests/channels/ChannelContract.test.ts`（测试文件名） | external · pass |
| `clipboard` | community | —（无专属测试） | write · pass |
| `code_analysis` | community | —（无专属测试） | read · pass |
| `code_run` | core | `app/tests/tools/codeRunnerBunRuntime.test.ts`（测试文件名） | shell · pass |
| `computer_use` | core | `app/tests/tools/computerUseGovernance.test.ts`（测试文件名） | external · pass |
| `config` | core | `app/tests/config/ConfigLayers.test.ts`（测试文件名） | write · pass |
| `context_compact` | core | `app/tests/chat/modelCompaction.test.ts`（实现类导入） | write · pass |
| `create_project` | core | `app/tests/tools/createProjectIdentity.test.ts`（测试文件名） | write · pass |
| `cron` | core | `app/tests/chronos/cron.test.ts`（测试文件名） | read · pass |
| `distill_repro` | core | `app/tests/session/distillReproTool.test.ts`（测试文件名） | read · pass |
| `doc_generate` | core | `app/tests/tools/docGenerateExportPdf.test.ts`（测试文件名） | write · pass |
| `file_convert` | core | `app/tests/tools/FileConvertTool.test.ts`（测试文件名） | read · pass |
| `file_delete` | core | `app/tests/tools/fileDeleteTool.test.ts`（测试文件名） | write · pass |
| `file_edit` | core | `app/tests/tools/fileEditAciRegression.test.ts`（测试文件名） | write · pass |
| `file_read` | core | `app/tests/tools/FileReadTool.test.ts`（测试文件名） | read · pass |
| `file_write` | core | `app/tests/tools/fileWriteReadBeforeWrite.test.ts`（测试文件名） | write · pass |
| `glob` | core | `app/tests/session/globalSearchStreamParams.test.ts`（测试文件名） | read · pass |
| `grep` | core | `app/tests/commands/grepArgsParity.test.ts`（测试文件名） | read · pass |
| `http_probe` | core | `app/tests/tools/httpProbeTool.test.ts`（测试文件名） | read · pass |
| `image` | core | `app/tests/ai/providers/imageRejectionOffload.test.ts`（测试文件名） | write · pass |
| `image_analysis` | core | `app/tests/tools/imageAnalysisCompareUnknownDimensions.test.ts`（测试文件名） | read · pass |
| `image_display` | core | `app/tests/tools/mediaDisplayProtocolRelativeUrl.test.ts`（实现类导入） | read · pass |
| `image_generate` | core | `app/tests/tools/imageGenerateNValidation.test.ts`（测试文件名） | write · pass |
| `image_svg_generate` | community | —（无专属测试） | write · pass |
| `kanban` | core | `app/tests/http/kanbanActionHandlers.test.ts`（测试文件名） | write · pass |
| `knowledge_delete` | core | `app/tests/knowledge/knowledgeLifecycleTools.test.ts`（实现类导入） | write · pass |
| `knowledge_export` | core | `app/tests/knowledge/knowledgeExportBaseFilter.test.ts`（测试文件名） | write · pass |
| `knowledge_import` | core | `app/tests/knowledge/knowledgeImportExtension.test.ts`（测试文件名） | write · pass |
| `knowledge_restore` | core | `app/tests/knowledge/knowledgeLifecycleTools.test.ts`（实现类导入） | write · pass |
| `knowledge_save` | core | `app/tests/tools/knowledgeSaveTool.test.ts`（测试文件名） | write · pass |
| `knowledge_search` | core | `app/tests/knowledge/knowledgeSearchFilterFetch.test.ts`（测试文件名） | read · pass |
| `knowledge_snapshots` | core | `app/tests/knowledge/knowledgeLifecycleTools.test.ts`（实现类导入） | read · pass |
| `knowledge_write` | core | `app/tests/tools/knowledgeToolsApproval.test.ts`（实现类导入） | write · pass |
| `list_peers` | community | —（无专属测试） | read · pass |
| `lsp` | core | `app/tests/tools/lspEnvHint.test.ts`（测试文件名） | write · pass |
| `mcp_auth` | core | `app/tests/oauth/mcpAuthExpiredTokenCleanup.test.ts`（测试文件名） | external · pass |
| `mcp_resource` | core | `app/tests/vfs/mcpResourcesDriver.test.ts`（测试文件名） | read · pass |
| `mcp_tool` | core | `app/tests/mcp/fixtures/mcpToolFixtureServer.ts`（测试文件名） | external · pass |
| `monitor` | core | `app/tests/http/monitoringLogsHandlers.test.ts`（测试文件名） | write · pass |
| `music` | core | `app/tests/tools/musicToolDefaultOutputPaths.test.ts`（测试文件名） | write · pass |
| `notebook` | core | `app/tests/http/notebookAuditConcurrency.test.ts`（测试文件名） | write · pass |
| `pdf` | core | `app/tests/infra/pdfPageOperations.test.ts`（测试文件名） | read · pass |
| `plan` | core | `app/tests/chat/planModeWorkModeWiring.test.ts`（测试文件名） | write · pass |
| `powershell` | core | `app/tests/tools/powerShellForeach.test.ts`（测试文件名） | shell · pass |
| `read_project_file` | core | `app/tests/tools/readProjectFile-directory.test.ts`（测试文件名） | read · pass |
| `recall_memory` | core | `app/tests/tools/recallMemoryScope.test.ts`（测试文件名） | read · pass |
| `repl` | core | `app/tests/chat/replyEffort.test.ts`（测试文件名） | shell · pass |
| `save_conversation` | community | —（无专属测试） | write · pass |
| `send_message` | community | —（无专属测试） | external · pass |
| `sessions` | core | `app/tests/ai/sessionStickyRouting.test.ts`（测试文件名） | write · pass |
| `sessions_yield` | core | `app/tests/tools/sessionsYield.test.ts`（测试文件名） | write · pass |
| `skill` | core | `app/tests/memory/utils/SkillMemoryGraph.test.ts`（测试文件名） | write · pass |
| `skill_run` | core | `app/tests/tools/skillRunTool.test.ts`（测试文件名） | shell · pass |
| `sleep` | core | `app/tests/chat/orchestrator/abortTurnEndBackfill.test.ts`（实现类导入） | write · pass |
| `task_list` | community | —（无专属测试） | read · pass |
| `task_output` | community | —（无专属测试） | read · pass |
| `task_stop` | community | —（无专属测试） | write · pass |
| `team_create` | core | `app/tests/tools/teamBoardBinding.test.ts`（实现类导入） | external · pass |
| `team_delete` | core | `app/tests/tools/teamBoardBinding.test.ts`（实现类导入） | external · pass |
| `todo_write` | core | `app/tests/tools/TodoWriteTool.normalize.test.ts`（测试文件名） | write · pass |
| `tool_search` | core | `app/tests/tools/toolSearchCoverage.test.ts`（测试文件名） | read · pass |
| `trace_recording` | core | `app/tests/integration/trace-recording.test.ts`（测试文件名） | read · pass |
| `tts` | core | `app/tests/tools/ttsConcurrencyGuard.test.ts`（测试文件名） | write · pass |
| `tungsten` | community | —（无专属测试） | write · pass |
| `vfs` | core | `app/tests/http/vfs-mounts.test.ts`（测试文件名） | write · pass |
| `video` | core | `app/tests/http/videoMetadataDuration.test.ts`（测试文件名） | write · pass |
| `video_analysis` | core | `app/tests/tools/videoAnalysisModeValidation.test.ts`（测试文件名） | read · pass |
| `video_display` | core | `app/tests/tools/mediaDisplayProtocolRelativeUrl.test.ts`（实现类导入） | read · pass |
| `video_generate` | core | `app/tests/tools/VideoGenerateTool.test.ts`（测试文件名） | write · pass |
| `voice_input` | core | `app/tests/voice/VoiceInputTool.test.ts`（测试文件名） | write · pass |
| `web_fetch` | core | `app/tests/tools/webFetchFailureAttribution.test.ts`（测试文件名） | read · pass |
| `web_search` | core | `app/tests/tools/webSearchRouting.test.ts`（测试文件名） | read · pass |
| `worktree` | core | `app/tests/security/worktreeScriptEnvSanitization.test.ts`（测试文件名） | write · pass |
| `write_project_file` | core | `app/tests/tools/writeProjectFile-failure.test.ts`（测试文件名） | write · pass |
