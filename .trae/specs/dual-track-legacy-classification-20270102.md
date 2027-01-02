# 双轨/遗留轨分类清单（DT-0 首轮，2027-01-02）

- 状态：✅ DT-0 首轮完成（3846 行全部分类；shadow/legacy-other 残留 0；normal-fallback 抽样未见旧轨，非逐行审计）；🚧 DT-2/DT-3/DT-4 进行中（DT-2 已删除无调用方旧通道桥接 `ChannelBridgeAdapter.ts`；DT-4 运行时 legacy 符号棘轮首项落地；DT-3 清理 7 个零引用旧 feature 别名；FF-2 第三批后核心 flags 142、deadFlags 40）
- owner：core-skeleton-governance；复审：2027-06-30
- 依据：`.trae/specs/core-skeleton-hardening-remaining-20270101.md` §4（#2956）
- 口径：生产 TS/TSX（`app/src`、`client/src`、`packages/*/src`），排除 `*.test.*`、`*.spec.*`、`__tests__`、`*.d.ts`；对 `legacy|canary|shadow|fallback|deprecated` 做大小写不敏感静态扫描，包含注释与字符串，因此含误报。

## 1. 扫描总量与规则分桶

当前 `git grep` 快照 **3846 行 / 894 文件**（首轮 3868 行/895 文件；DT-2 删除无调用方旧通道桥接 `packages/channels/src/channels/bridge/ChannelBridgeAdapter.ts` 后重扫，减少 21 行 legacy + 1 行 fallback 引用；计划中的 2864 行/778 文件为更早旧口径）。规则分桶每行只归一类，合计 3846 行：

| 规则桶 | 行数 | 文件数 | 处置方向 |
|---|---:|---:|---|
| normal-fallback（模型/配置/错误恢复 fallback） | 2028 | 465 | 多为合理容错；未发现需要删除的双实现，保留并随域复核 |
| ui-visual-shadow（Tailwind shadow 类、textShadow、Office/PDF 视觉阴影等） | 478 | 167 | UI/文档视觉样式，非双轨；不纳入治理 |
| shadow-observe（已识别影子观察模块及消费者） | 338 | 28 | 逐项见 §2；只读诊断或能力灰度，均登记 owner/退出条件 |
| deprecation-annotation（`@deprecated` 等） | 167 | 86 | 弃用债务标注，转域 owner 跟踪；不是运行时双轨 |
| security-rule-detector（ShadowedRuleDetector 及权限规则 shadowed 展示） | 112 | 7 | 安全检测器保留；权限观察台账按 §2 退出 |
| legacy-format-compat（Office/PDF/pdfjs 旧格式） | 106 | 26 | 合理格式兼容；owner infra/media + office；保留，文件格式退场另行评估 |
| legacy-http-client（`httpLegacy` 旧客户端 API） | 82 | 61 | **旧客户端 API 兼容层**；owner client/services/http；迁移消费者到 `http` 后删除（DT-1/2） |
| session-event-surface-shadowed（事件 surface=current/shadowed/log-only） | 69 | 11 | 会话事件可见性概念，非旧存储双轨；保留但不得变成存储回退 |
| legacy-tool-internal-compat（工具能力派生/输出/白名单/遥测旧字段） | 12 | 5 | 工具内部兼容；owner tools + tool-base + tool-agent；保留或随工具契约迁移，非旧存储双轨 |
| legacy-permission-rule-compat（权限模式/旧 BASH 规则名/风险推断） | 8 | 4 | 权限兼容；owner infra/permission；保留别名直到迁移完成 |
| ooxml-legacy-element-false-positive（`legacyDrawing` 等 OOXML 元素） | 6 | 6 | OOXML 元素名，非双轨；不纳入治理 |
| legacy-doc-string（文档/帮助/i18n 文案） | 5 | 5 | 文档字符串；随 owner 更新，非运行时 |
| legacy-ui-message-format（旧进度/状态文案正则） | 4 | 1 | 旧 UI 消息格式清理；owner client/chat；随旧消息退场删除 |
| legacy-ui-navigation-compat（旧扩展导航 ID 替换） | 2 | 1 | 导航兼容映射；owner client/config；扩展迁移后删除 |
| legacy-dream-record-dualwrite（`dream_records.json` 旧记录双写） | 2 | 1 | **DT-2 候选**；owner dream；权威记录统一切到 cycles 后删除双写 |
| legacy-config-path-migration（`.Liri/config.json` 启动迁移） | 2 | 1 | **DT-1/DT-2 候选**；owner infra/config；迁移完成后删除失败回退旧路径 |
| legacy-memory-type-semantics（旧 MemoryType 语义） | 2 | 1 | 旧内存类型兼容；owner infra/memory；迁移后删除 |
| legacy-plugin-capability（旧插件默认能力） | 2 | 1 | 旧插件能力兼容；owner plugins；评估后删除 |
| legacy-worktree-last-run-fallback（旧 `last-run.json` 路径） | 2 | 1 | **DT-2 候选**；owner workspaces；一次性迁移后删除路径回退 |
| legacy-benchmark-label（pipeline 基准 `legacy` 枚举） | 1 | 1 | 基准记录枚举，非双轨 |
| legacy-product-env-key（旧 `APPNAME_*` env 键） | 1 | 1 | **DT-2 候选**；owner kernel/productIdentity；迁移后删除 |
| legacy-voice-stream-shape（旧 voice_stream 消息形状） | 1 | 1 | 协议兼容；owner service/voice；协议退役后删除 |
| legacy-deprecated-config-key（`legacy_port` 废弃 key 名单） | 1 | 1 | 废弃配置 key 名单，非双轨 |
| legacy-comment-mention（legacy 注释/字符串） | 66 | 48 | 静态文本，不是行为；随 owner 文档/注释维护 |
| tool-visibility-shadow-name（未接线/conditional 工具命名） | 65 | 8 | `shadow tool` 是“声明但未接线”的命名，非运行时双轨；不纳入治理 |
| canary-rollout（工具版本 canary） | 57 | 2 | 能力灰度，登记到期/退场；非旧轨 |
| tool-name-alias-compat（工具 legacyName/legacyAliases 与旧工具名） | 56 | 15 | 工具名兼容别名；owner tools/tool-base/tool-agent；保留需登记弃用/退场，非旧存储双轨 |
| migration-reply-shadow（replyShadow 迁移影子双写） | 34 | 8 | **DT-2/DT-3 候选**，见 §2 |
| security-os-path-false-positive（`/etc/shadow`、`/etc/gshadow`） | 19 | 11 | 敏感路径词表，非双轨；保留 |
| legacy-importer-fallback（旧消息格式回退） | 13 | 5 | **DT-2 候选**，见 §2 |
| legacy-cli-flag-default（`--legacy-repl` 默认） | 12 | 6 | **DT-2/DT-3 候选**；legacy REPL 仍为默认，owner entrypoints/CLI，切到 Ink TUI 后删除旧 REPL |
| legacy-route-redirect（旧路由重定向） | 11 | 5 | API 兼容重定向；owner HTTP routes，版本弃用后删除 |
| legacy-provider-mapping（旧 provider 映射检测） | 10 | 1 | provider 配置迁移；owner AI providers，迁移完成后保留只读迁移或删除 |
| legacy-field-compat（旧权限/session 字段） | 10 | 2 | 旧入参字段兼容；owner permission/session handlers，迁移后删除 |
| legacy-model-default-fallback（旧默认模型回退） | 8 | 2 | 旧默认模型配置回退；owner AI model manager，DB 默认唯一后删除 |
| legacy-state-migration（session/root store 持久态迁移） | 8 | 2 | hydration/启动迁移；owner client/stores，有限期一次性迁移，不进运行时双读 |
| legacy-audit-report-only（legacy 重投只报告） | 8 | 1 | 只读审计，不自动删；owner channels/monitoring，迁移后删除 |
| legacy-storage-fallback（OAuth 旧令牌路径） | 8 | 1 | **DT-2 候选**；owner infra/oauth，启动迁移后删旧路径 fallback |
| legacy-api-endpoint-fallback（voice 旧端点） | 7 | 1 | **DT-2 候选**；owner client/voice，删除旧端点回退 |
| third-party-reconciler-constant（React `LegacyRoot`） | 5 | 2 | 第三方常量，非双轨 |
| legacy-flag-alias-map（旧 flag 映射/别名） | 5 | 2 | 配置兼容；owner infra/featureflags，与 CFG/DT-3 联动退场 |
| legacy-data-format-support（MemoryFileEnvelope/agentMemory 旧明文） | 6 | 2 | **DT-2 候选**；owner infra/utils + agent/memory，一次性迁移后删除旧格式解码 |
| legacy-store-field-fallback（StatusFloatBar 旧 store 字段） | 4 | 1 | **DT-2 候选**；owner client/chat，移除旧字段回退 |
| legacy-tool-execution-path（`executeLegacy`） | 2 | 1 | **DT-2 候选**；owner tools/execution，去掉旧执行路径 |
| tool-loop-termination-naming（`shadowed_by_max_turns` 日志键） | 1 | 1 | loop 终止语义命名，非双轨；保留 |

> 说明：分桶文件数可跨桶重复，故不能相加；行数分桶合计等于 3846。`legacy` 关键词原始命中 493 行（首轮 514，删除旧通道桥接后 -21；其中 28 行与其他主管关键词交叠，已计入更主管桶）；legacy 主桶 465 行已按运行语义全部拆分。`shadow` 残留为 0、`legacy-other-review` 本轮清零（67 行/40 文件已并入上方子类/既有桶）。`normal-fallback` 2028 行/465 文件已完成抽样（见 §7），未发现隐藏旧轨；DT-0 首轮清单完成（非逐行审计）。

## 2. 关键项逐项分类

| 项 / 代表文件 | 事实 | 分类 | owner | 退出/处置条件 |
|---|---|---|---|---|
| `legacyMessageImporter` + `client/src/services/sessionService.ts` 回退路径 | events/投影不可用时回退到旧 `messages.jsonl` 规整路径（10 行/2 文件） | **旧运行时兼容（真实双轨）** | client/chat | events 全量迁移（M3）后删除 importer 与 fallback；单测改 kernel/events-only；DT-2 |
| `app/src/tasks/effects/replyShadow.ts`、`replyEffectRuntime.ts`、`replyEffectWiring.ts`、`inboxChannelReply.ts`、`EFFECT_REPLY_MIGRATION` | 影子只写 `effect_queue` 不派发；开关打开后走真实队列派发（15 行/6 文件） | **迁移期影子双写（DT-2/DT-3 候选）** | app/tasks/effects + channels/bridge | 迁移正式切换后删除影子写分支与 `EFFECT_REPLY_MIGRATION` 双轨开关；或到期重新评估去留；DT-1/2/3 |
| `client/src/services/httpClient.ts` 的 `httpLegacy` 导出（82 行/61 文件使用） | 旧客户端 HTTP API，保持后向兼容的抛异常语义；与新版 `http` 并存 | **旧客户端 API 兼容层（迁移债务）** | client/services/http | 消费者迁移到新版 `http` 后删除 `httpLegacy` 及别名导入；不是旧后端端点，但需登记退场；DT-1/2 |
| `client/src/services/voiceService.ts` 的 `shouldFallbackToLegacy` | 统一设置端点返回 0/404/405/501 时回退 `GET /v1/voice/settings` 旧端点（7 行/1 文件） | **旧端点运行时回退（DT-2 候选）** | client/voice | 统一设置端点稳定后删除旧端点回退；保留 4xx 直接报错语义；补双端点测试 |
| `packages/infra/src/oauth/services/OAuthStorage.ts` 的 `legacyFilePath` | 新 `v2_<hash>` 文件不存在时读旧 `<serverKey>.token.enc`；删除时同时删新旧路径（8 行/1 文件） | **旧令牌存储回退（DT-2 候选）** | infra/oauth | 增加一次性启动迁移（旧→v2）并迁移测试，之后删除旧路径读取/删除分支 |
| `packages/channels/src/channels/bridge/ChannelBridgeAdapter.ts`（已删除） | `LegacyChannel` + `bridgeLegacyChannels` 旧通道接口包装（删除前 235 行，legacy 命中 21 行/1 文件） | **DT-2 已删除（无调用方）** | channels/bridge | 删除前无 import/barrel/package 导出命中；`bridgeLegacyChannels` 无调用；复扫无引用；channels 831 测试与类型检查通过 |
| `packages/infra/src/utils/MemoryFileEnvelope.ts` | 解码区分 envelope/legacy 旧明文 JSON（5 行/1 文件） | **旧数据格式兼容（DT-2 候选）** | infra/utils | 一次性迁移/重写旧文件后删除 legacy 解码分支；保留 corrupt 判定 |
| `app/src/tools/utils/toolExecutorExecutionBase.ts` 的 `executeLegacy` | 工具执行仍保留旧执行路径（2 行/1 文件） | **旧工具执行路径（DT-2 候选）** | tools/execution | 确认调用条件，迁移到新执行器后删除 `executeLegacy` 与旧输入修正分支；补行为测试 |
| `app/src/main.ts`、`mainRepl.ts` 等 `--legacy-repl` 默认选择 | 未显式指定时默认 push `--legacy-repl`（12 行/6 文件） | **旧 REPL 仍为默认运行路径（DT-2/DT-3 候选）** | app/entrypoints + CLI | Ink TUI 功能对齐后切换默认并删除 legacy REPL 路径；过渡期只允许显式 flag；补 CLI 启动测试 |
| `client/src/components/ChatArea/StatusFloatBar.tsx` | `sessionRuntime` 缺失时回退旧 `streamingStatus`/`executionPhase` store 字段（4 行/1 文件） | **旧 UI store 字段回退（DT-2 候选）** | client/chat | 移除旧字段回退并完成 store 迁移；补组件测试 |
| `client/src/stores/sessionStore.ts`、`root-store/index.ts` | hydration 时迁移旧 sessions/清理 phantom worktree（8 行/2 文件） | 启动态迁移（允许边界） | client/stores | 一次性迁移保留 owner/到期，完成后删除旧持久化字段处理；不得在渲染路径双读 |
| `packages/dream/src/dream/DreamEngine.ts` | 完成周期后额外写旧 `dream_records.json`（历史兼容通道，50 条上限） | **旧记录双写（DT-2 候选）** | dream | 权威记录统一切到 `UnifiedDreamCycle`/cycles 后删除 legacyRecord 双写；补周期记录测试 |
| `packages/workspaces/src/workspaces/WorktreeEnvironment.ts` | 新路径不存在时回退旧 `.workspace/environments/last-run.json` | **旧路径运行时回退（DT-2 候选）** | workspaces | 一次性迁移旧 last-run 文件后删除 `legacyLastRunFilePath` 回退 |
| `packages/infra/src/config/ConfigManager.ts` | 首次启动将 `~/.Liri/config.json` 迁到 `~/.pyapp`；迁移失败时返回旧路径 | 启动迁移 + 失败回退 | infra/config | 迁移保留一次性边界；迁移完成后删除失败回退旧路径分支 |
| `packages/kernel/src/core/productIdentity.ts` | `legacyProductEnvKey` 生成旧 `APPNAME_*` env 键回退 | **旧 env 回退（DT-2 候选）** | kernel/productIdentity | 去掉 `resolveWorktreeHash` 旧 env 回退后删除该函数；禁止新增旧键读取 |
| `packages/agent/src/agent/memory/agentMemory.ts` | `decodeFile` 同时接受 envelope 与 legacy 旧明文 JSON | 旧数据格式兼容（DT-2 候选） | agent/memory | 迁移旧记忆文件后删除 legacy 解码；保留 corrupt 校验与告警 |
| `packages/infra/src/system/loopShadow.ts` 及 pdcaLaunch/AdaptationEvolutionService 等消费者 | `LOOP_SHADOW=observe` 时只写 `<dataDir>/loops/shadow.jsonl` 不执行，否则照常执行 | 能力灰度观察（非旧实现并存） | infra/system loops | 灰度结束后移除 observe 分支与台账，或转为独立诊断命令；设置 review/到期（DT-3） |
| `packages/proactive/src/proactive/ProactiveShadowLedger.ts` | `PROACTIVE_SHADOW=true` 时照常消费队列但不投递，只写台账 | 能力灰度观察 | proactive | 灰度结束后删除 observe 分支/台账，未投递条目语义需先确认；DT-3 |
| `app/src/entrypoints/builtinModuleShadowFlag.ts`、`builtinModuleShadowObservation.ts` | 显式 `observe`/`true` 才注册只读影子描述符并与真实 registry 对拍，不执行生命周期钩子 | 只读诊断（合理） | app/entrypoints + modules/plugins | 模块 registry 迁移完成后删除；若长期保留须移入独立诊断命名空间/命令；DT-1/4 |
| `packages/infra/src/permission/permissionShadow.ts` | `PERMISSION_SHADOW=true` 时只记录 hard-deny/quota 命中，不改判定 | 只读安全观察台账（合理） | infra/permission | B3 收紧评估结束后删除台账写入与开关；不得演变为判定分支；DT-2/3 |
| `packages/context-engine/src/context-engine/compaction/usdWaterlineShadow.ts` | 纯函数计算“若启用 20% 水位是否触发”，不改压缩决策 | 只读诊断（纯函数） | context-engine/compaction | 水位策略定案后删除或移入诊断；DT-1/5 |
| `packages/channels/src/channels/routing/ingestFunnel.ts`、`ingestFunnelDigest.ts` | `INGEST_FUNNEL_SHADOW=true` 时记录每条漏斗消息到 `ingest/funnel-shadow.jsonl`，汇总为纯函数 | 只读观察台账 | channels/routing | 灰度观察结束后删除 observe 分支/台账或移入诊断命令；DT-3 |
| `client/src/services/sessionService*.ts`、`trajectoryService.ts`、`session-event-search` handlers | `surface: current/shadowed/log-only` 是事件可见性分类 | 事件 surface 概念（误报） | service/session + client/chat | 保留；确保不演变为旧存储读取/回退 |
| `ToolsPanel.tsx`、`toolsShadow*` i18n、`shadowToolDispositions.ts`、`PluginAPI.shadowedByBuiltin` | `shadow tool` = 声明面有、生效面没有的未接线工具 | 工具可见性命名（误报） | tools/visibility | 无退出条件；不是运行时双轨 |
| `/etc/shadow`、`/etc/gshadow`（ProtectedPaths/SandboxSecurityChecker 等） | OS 敏感路径词表 | 安全路径（误报） | infra/security + sandbox | 无退出条件；保留 |
| `toolLoopTermination` 的 `loop_detected_shadowed_by_max_turns` | 日志键描述被 max turns 遮蔽的 loop 检测 | loop 终止命名（误报） | chat/tool-loop | 无退出条件；保留 |
| `packages/infra/src/permission/utils/ShadowedRuleDetector.ts` | 安全规则检测器（名称含 shadow，非旧轨） | **安全检测，合理保留** | infra/permission | 无退出条件；不要按命名误删 |
| `app/src/tools/version/ToolVersionManager.ts`（canary 57 行/2 文件） | 工具版本 canary/灰度版本管理 | 能力灰度（非旧实现双轨） | tools/version | 保留需有上限/到期与清理路径；若 canary 版本不再发布则删除；DT-3 后续确认 |
| `client/src/components/views/office/officeLegacy.ts` | 仅定义旧 Office 二进制扩展名集合（doc/ppt/wps 等） | 合理格式识别（误报） | client/office | 无退出条件；不是运行时双轨 |
| `packages/service/src/runtime/api/sessionMessagesRead.ts` | 代码搬迁后的会话消息读取模块，名称含 sessionMessagesRead | 命名误报 | service/runtime | 无退出条件；不要删除 |
| `LegacyMigrationBatch`、`FileSystemUnifiedStorage`、`SessionShadowScanner`/`SessionShadowCompare` | 生产 TS/TSX 精确引用为 0（计划中的旧例子已不构成当前存量） | 已清理/无当前引用 | 原 owner | 若文档仍有引用，按 #2931/文档清理另行处理；不新增代码 |

## 3. 风险排序与下一步

1. **DT-2 优先**：真实运行时候选包括 `legacyMessageImporter`、`replyShadow` 迁移影子双写、`httpLegacy` 客户端 API、`voiceService` 旧端点、`OAuthStorage` 旧令牌路径、`MemoryFileEnvelope` 旧格式、`executeLegacy`、CLI 默认 legacy REPL、StatusFloatBar 旧 store 字段；新增 `DreamEngine.legacyRecord` 旧记录双写、`WorktreeEnvironment` 旧 last-run 路径回退、`ConfigManager` `.Liri` 迁移回退、`productIdentity.legacyProductEnvKey` 旧 env 回退、`agentMemory` 旧明文信封解码。先补调用链/行为测试，确认新路径可独立工作后删除旧分支与开关。`bridgeLegacyChannels`/legacy `ChannelBridgeAdapter.ts` 已删除（235 行、无调用方），其余候选项按调用链补测试后处理。
2. **DT-3 容量/到期**：为 `LOOP_SHADOW`、`PROACTIVE_SHADOW`、`PERMISSION_SHADOW`、`BUILTIN_MODULE_SHADOW`、`ToolVersionManager` canary 登记 owner、复审到期与退出条件；只允许能力灰度，不允许长期新旧双实现。
3. **DT-1/4**：后续将仍属迁移/诊断的模块移入明确命名空间，并建立“新增运行时 legacy fallback/shadow dual-write 必红”的门禁；诊断只读入口独立目录/命令。
4. **抽样复核**：`shadow` 残留 0、`legacy-other-review` 清零（67 行/40 文件归入主表）、`normal-fallback` 2028 行/465 文件抽样未发现隐藏旧轨（§7）；DT-0 首轮清单完成。后续清理由 DT-1/2/3/4/5 按 owner/退出条件推进。
5. **已实施/未实施边界**：DT-0 仅负责分类；已完成 DT-2 删除无调用方 `ChannelBridgeAdapter.ts`、DT-4 首项运行时 legacy 门禁、DT-3/FF-2 旧别名与 5 个核心死 flag 清理（见 §2/§4/§5/§6）；其余 legacy 运行时项尚未删除，按 §2 的 owner/退出条件独立提交。

## 4. DT-4 门禁（首项，2027-01-02）

- 新增 `.trae/architecture/dual-track-runtime-baseline.json` 与 `app/tests/gates/legacyRuntimeGate.test.ts`。
- 冻结 9 个已登记运行时 legacy 符号在生产 TS/TSX 中的按文件出现次数：`httpLegacy`（61 文件/82 次）、`legacyMessageImporter`（2/2）、`importLegacyMessages`（4/6）、`shouldFallbackToLegacy`（1/3）、`legacyFilePath`（1/3）、`executeLegacy`（1/2）、`bridgeLegacyChannels`（0/0）、`LegacyChannel`（0/0）、`--legacy-repl`（3/4）。
- 判据：新文件使用、既有文件出现次数增加、零基线符号（已删除的旧通道桥接）再次出现 ⇒ 测试失败；对同文件同计数、增密、新文件、零基线符号有合成负向自证。
- 验证：`bun test tests/gates/legacyRuntimeGate.test.ts` 3 pass / 0 fail（19 expect，扫描 6091 文件约 0.86s）；app tsc 0；定向 eslint 0；`gateParity` 5 pass、`gateSelfProof` 14 pass。
- 限制：按原始文本计数（含注释/字符串，因为 legacy 导入路径与 CLI flag 本身是字符串）；只覆盖已登记符号，新的别名/换名 fallback 仍需 DT-0 复核与后续门禁扩展。

## 5. DT-3 旧 feature 别名清理（2027-01-02）

- `packages/infra/src/featureflags/index.ts` 的 `LEGACY_FLAG_MAP` 从 14 项减为 7 项：移除零生产引用别名 `COORDINATOR_MODE`、`VOICE_MODE`、`COMMAND_PIPELINE`、`PRO_VIDEO_GENERATION`、`PRO_OFFICE_SUITE`、`PRO_PDCA_FULL`、`PRO_SECURITY_SUITE`；保留仍有消费者的 `KAIROS`、`PROACTIVE`、`TEAMMEM`、`BRIDGE_MODE`、`DAEMON`、`MCP_OAUTH`、`PRO_SWARM`。
- `packages/infra/src/featureflags/types.ts` 的 `FeatureName` 同步移除 3 个过期基础别名（`COORDINATOR_MODE`/`VOICE_MODE`/`COMMAND_PIPELINE`）；`getFeatureList()` 无生产调用方，测试覆盖保留 7 项清单。
- 影响：核心 `FEATURE_FLAGS` 仍为 **147**；`deadFlags` 快照 **38→45**，因为上述 7 个核心 flag 不再通过旧 shim 字符串被误计为消费者。它们保留在基线中，交 FF-2/DT-3 逐项评估（含 `PRO_SECURITY_SUITE` 为核心安全开关契约引用，不能按字符串误删）。
- 后续 FF-2 第三批（§6）继续删除其中 5 个零消费核心 flag，当前核心 `FEATURE_FLAGS` 为 **142**、`deadFlags` 为 **40**。
- 验证：`app/tests/config/legacyFeatureAliases.test.ts` 1 pass / 0 fail；`featureFlagContract.test.ts` 16 pass（97 expect）；`featureFlagsGate.test.ts` 6 pass；app/infra tsc 0；`lint:feature-flags` 147/147、dead 45；`lint:infra`、`lint:arch` 通过。

## 6. FF-2 第三批核心死 flag 清理（2027-01-02）

- `packages/kernel/src/core/featureFlags.ts` 删除 5 个零消费核心 flag：`VOICE_MODE`、`COMMAND_PIPELINE`、`PRO_VIDEO_GENERATION`、`PRO_OFFICE_SUITE`、`PRO_PDCA_FULL`；同步删除 `ENABLE_VOICE: 'VOICE_MODE'` 旧别名映射。
- 保留 2 个边界项，避免误删：`COORDINATOR_MODE` 仍被 `app/scripts/variant-matrix.ts` 与 `app/docs/安装部署/变体能力矩阵.md` 引用；`PRO_SECURITY_SUITE` 仍被安全开关契约（`SAFETY_SWITCHES`/`project_rules.md`）引用。
- 基线刷新：核心 `flags` **147→142**，`deadFlags` **45→40**；`featureFlagContract`、`featureFlagsGate`、别名测试均通过。
- 验证：featureFlagContract 16 pass（97 expect）、featureFlagsGate 6 pass、legacyFeatureAliases 1 pass；app/kernel tsc 0；`lint:feature-flags` 142/142、dead 40。

## 7. normal-fallback 抽样记录（2027-01-02）

- 范围：生产 TS/TSX 中 `normal-fallback` 桶 2028 行/465 文件；分类优先级已保证含 `legacy`/`shadow`/`canary`/`deprecated` 的行归入其他桶。
- 抽样方法：按命中数取 Top 30 文件、30 条代表性 fallback 行；另抽查 15 个非 AI 高命中文件上下文，并针对 `sessionService._isUsingFallback` 与 `MemorySearchService.transcript-fallback` 两个可能涉及数据的路径查看上下文。
- 观察到的类型：模型/provider 路由 fallback、locale/i18n/诊断文案兜底、UI/文档格式与预览 fallback、DNS/沙箱/错误恢复、Tauri 不可用时内存会话降级、记忆搜索回退会话转录、压缩纯函数兜底。
- 结论：抽样未发现未标记 legacy 的旧存储双读/双写或旧运行时回退；normal-fallback 作为合理容错分类保留。限制：抽样不是 2028 行的逐行人工证明，后续若发现异常入口需追加分类。

## 8. 复核方法

- 计数命令：生产 TS/TSX + `git grep -n -I -i -E 'legacy|canary|shadow|fallback|deprecated'`，排除测试/声明/`__tests__`。
- 关键项用精确词边界 `git grep -l '\\b<Symbol>\\b'` 与文件头注释、调用点人工核对；分桶用规则 + 文件路径/模块消费者 + UI 类名/legacy 运行语义归一化，`shadow` 残留清零、`legacy` 主桶（删旧通道桥接后 465）拆分为格式/API/存储/CLI/工具别名等类别；剩余桶按 Top 文件排序逐批复核。
- 本清单是静态快照，不表示运行时行为已改变；后续变更必须附测试与验证结果。DT-2 已删除的旧通道桥接以零基线锁定，DT-4 基线随清理下降后同步下调；DT-3 别名清理与 FF-2 第三批的 flags/deadFlags 变化见 §5/§6，normal-fallback 抽样见 §7。
