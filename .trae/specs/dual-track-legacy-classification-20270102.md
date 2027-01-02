# 双轨/遗留轨分类清单（DT-0 首轮，2027-01-02）

- 状态：🚧 DT-0 首轮分类（关键项已定性；shadow 残留已清零，legacy 486 行/199 文件与 normal-fallback 抽样仍待复核；DT-1/2/4 未实施）
- owner：core-skeleton-governance；复审：2027-06-30
- 依据：`.trae/specs/core-skeleton-hardening-remaining-20270101.md` §4（#2956）
- 口径：生产 TS/TSX（`app/src`、`client/src`、`packages/*/src`），排除 `*.test.*`、`*.spec.*`、`__tests__`、`*.d.ts`；对 `legacy|canary|shadow|fallback|deprecated` 做大小写不敏感静态扫描，包含注释与字符串，因此含误报。

## 1. 扫描总量与规则分桶

本轮 `git grep` 命中 **3868 行 / 895 文件**（计划中的 2864 行/778 文件为旧口径，本轮按 TS/TSX 重扫，以下为权威快照）。规则分桶每行只归一类，合计 3868 行：

| 规则桶 | 行数 | 文件数 | 处置方向 |
|---|---:|---:|---|
| normal-fallback（模型/配置/错误恢复 fallback） | 2029 | 466 | 多为合理容错；未发现需要删除的双实现，保留并随域复核 |
| legacy-terminology-review（legacy 术语） | 486 | 199 | **待人工复核**：格式兼容/桥接兼容/旧字段命名的混合，需区分合理格式兼容与旧运行时 |
| ui-visual-shadow（Tailwind shadow 类、textShadow、Office/PDF 视觉阴影等） | 478 | 167 | UI/文档视觉样式，非双轨；不纳入治理 |
| shadow-observe（已识别影子观察模块及消费者） | 338 | 28 | 逐项见 §2；只读诊断或能力灰度，均登记 owner/退出条件 |
| deprecation-annotation（`@deprecated` 等） | 167 | 86 | 弃用债务标注，转域 owner 跟踪；不是运行时双轨 |
| security-rule-detector（ShadowedRuleDetector 及权限规则 shadowed 展示） | 112 | 7 | 安全检测器保留；权限观察台账按 §2 退出 |
| session-event-surface-shadowed（事件 surface=current/shadowed/log-only） | 69 | 11 | 会话事件可见性概念，非旧存储双轨；保留但不得变成存储回退 |
| tool-visibility-shadow-name（未接线/conditional 工具命名） | 65 | 8 | `shadow tool` 是“声明但未接线”的命名，非运行时双轨；不纳入治理 |
| canary-rollout（工具版本 canary） | 57 | 2 | 能力灰度，登记到期/退场；非旧轨 |
| migration-reply-shadow（replyShadow 迁移影子双写） | 34 | 8 | **DT-2/DT-3 候选**，见 §2 |
| security-os-path-false-positive（`/etc/shadow`、`/etc/gshadow`） | 19 | 11 | 敏感路径词表，非双轨；保留 |
| legacy-importer-fallback（旧消息格式回退） | 13 | 5 | **DT-2 候选**，见 §2 |
| tool-loop-termination-naming（`shadowed_by_max_turns` 日志键） | 1 | 1 | loop 终止语义命名，非双轨；保留 |

> 说明：分桶文件数可跨桶重复，故不能相加；行数分桶合计等于 3868。`shadow` 相关残留桶本轮已清零（路径/模块/UI 规则归并后逐类核对）；`legacy` 486 行/199 文件与 `normal-fallback` 2029 行/466 文件尚未逐行人工确认，DT-0 仍未达到“无未分类”的最终验收。

## 2. 关键项逐项分类

| 项 / 代表文件 | 事实 | 分类 | owner | 退出/处置条件 |
|---|---|---|---|---|
| `legacyMessageImporter` + `client/src/services/sessionService.ts` 回退路径 | events/投影不可用时回退到旧 `messages.jsonl` 规整路径（10 行/2 文件） | **旧运行时兼容（真实双轨）** | client/chat | events 全量迁移（M3）后删除 importer 与 fallback；单测改 kernel/events-only；DT-2 |
| `app/src/tasks/effects/replyShadow.ts`、`replyEffectRuntime.ts`、`replyEffectWiring.ts`、`inboxChannelReply.ts`、`EFFECT_REPLY_MIGRATION` | 影子只写 `effect_queue` 不派发；开关打开后走真实队列派发（15 行/6 文件） | **迁移期影子双写（DT-2/DT-3 候选）** | app/tasks/effects + channels/bridge | 迁移正式切换后删除影子写分支与 `EFFECT_REPLY_MIGRATION` 双轨开关；或到期重新评估去留；DT-1/2/3 |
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

1. **DT-2 优先**：`legacyMessageImporter` 回退与 `replyShadow` 影子双写是当前可见的真实运行时兼容/迁移双轨；先补调用链与行为测试，确认 events/Effects 队列正式路径可独立工作后删除旧分支与开关，避免以“兼容”无限延期。
2. **DT-3 容量/到期**：为 `LOOP_SHADOW`、`PROACTIVE_SHADOW`、`PERMISSION_SHADOW`、`BUILTIN_MODULE_SHADOW`、`ToolVersionManager` canary 登记 owner、复审到期与退出条件；只允许能力灰度，不允许长期新旧双实现。
3. **DT-1/4**：后续将仍属迁移/诊断的模块移入明确命名空间，并建立“新增运行时 legacy fallback/shadow dual-write 必红”的门禁；诊断只读入口独立目录/命令。
4. **剩余人工复核**：`shadow` 残留已清零；下一步复核 `legacy-terminology-review` Top（ChannelBridgeAdapter、CronFamilyTool、hostBridgeHost、OfficeEditSessionService、pdfjsRuntime、detectUnifiedProviders 等）并把合理格式兼容/桥接与旧运行时分开，再抽样 normal-fallback 是否夹带旧轨。
5. **未做的变更**：本轮仅盘点，不删除 legacy 代码、不关闭 feature flag、不迁移目录、不新增门禁；上述动作留给 DT-1/2/3/4/5 独立提交。

## 4. 复核方法

- 计数命令：生产 TS/TSX + `git grep -n -I -i -E 'legacy|canary|shadow|fallback|deprecated'`，排除测试/声明/`__tests__`。
- 关键项用精确词边界 `git grep -l '\\b<Symbol>\\b'` 与文件头注释、调用点人工核对；分桶用规则 + 文件路径/模块消费者 + UI 类名归一化，`shadow` 残留逐条确认后清零；剩余桶按 Top 文件排序逐批复核。
- 本清单是静态快照，不表示运行时行为已改变；后续变更必须附测试与验证结果。
