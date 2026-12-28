// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
/**
 * 工具系统模块主入口
 * 导出所有工具系统组件和类型定义
 */

// 导出类型定义
export type {
  ToolDefinition,
  ToolExecutionContext,
} from '@openliri/infra/utils/toolContract/ToolTypes';

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error/handleError';

const logger = getLogger('tools:index');
import { ToolManager, globalToolManager } from './core/ToolManager';
import {
  ToolRegistry,
  setToolRegistry,
  getToolRegistry,
  resolveToolParamNames,
} from './ToolRegistry';
import { ToolExecutor, globalToolExecutor } from './executor/ToolExecutor';
import {
  ToolPermissionManager,
  getGlobalToolPermissionManager,
} from './security/ToolPermissionManager';
import { ToolMonitor, globalToolMonitor } from './monitoring/ToolMonitor';

// A6-4-4 batch8：media 模块统一生命周期 helper（供 ModuleDefinitions.media 钩子调用）
export {
  ensureMediaModuleReady,
  destroyMediaModule,
} from './media/MediaModule';

// 导出核心组件
export { ToolManager, globalToolManager };
export {
  ToolRegistry,
  setToolRegistry,
  getToolRegistry,
  resolveToolParamNames,
};
export { ToolExecutor, globalToolExecutor };

// 导出安全组件
export { ToolPermissionManager, getGlobalToolPermissionManager };

// 导出监控组件
export { ToolMonitor, globalToolMonitor };

// 导入版本信息用于导出
import { TOOL_SYSTEM_VERSION } from '@openliri/infra/utils/toolContract/ToolTypes';

// 导出工具系统版本信息
export { TOOL_SYSTEM_VERSION };

// 导出阶段 A 新增组件
export { FunctionTool } from './FunctionTool';
export type { ToolFunction, FunctionToolConfig } from './FunctionTool';
export { ToolGroup } from './ToolGroup';
export { Toolkit } from './Toolkit';

// E-08 沙箱路由组件 —— **2026-09-29 下线**（台账 D-16/D-25）：`ToolSandboxRouter` / `SandboxLevel`
// **全仓零消费者**（仅经本 barrel 可达），其唯一依赖 `SandboxManagerImpl` 随之失去构造方。

/**
 * 工具系统初始化函数
 */
export async function initializeToolSystem(config?: any): Promise<void> {
  try {
    // 初始化工具管理器
    await globalToolManager.initialize();

    // 启动工具监控
    globalToolMonitor.startMonitoring();

    logger.info('✅ 工具系统初始化完成');
  } catch (error) {
    await handleError(error as Error, {
      module: 'tools:index',
      action: '工具系统初始化失败',
    });
    throw error;
  }
}

/**
 * 工具系统关闭函数
 */
export async function shutdownToolSystem(): Promise<void> {
  try {
    // 停止工具监控
    globalToolMonitor.stopMonitoring();

    logger.info('✅ 工具系统已关闭');
  } catch (error) {
    await handleError(error as Error, {
      module: 'tools:index',
      action: '工具系统关闭失败',
    });
    throw error;
  }
}

/**
 * 获取工具系统状态
 */
export function getToolSystemStatus(): {
  version: string;
  manager: any;
  executor: any;
  permissionManager: any;
  monitor: any;
} {
  return {
    version: TOOL_SYSTEM_VERSION,
    manager: globalToolManager.getStatus(),
    executor: {
      concurrentExecutions: globalToolExecutor.getConcurrentExecutionCount(),
      activeExecutions: globalToolExecutor.getActiveExecutionIds(),
    },
    permissionManager: getGlobalToolPermissionManager().getConfig(),
    monitor: globalToolMonitor.getStatus(),
  };
}

// 导出新文件操作工具
export {
  readFile,
  addLineNumbers,
  type FileReadInput,
  type FileReadResult,
} from '@openliri/tool-workspace';
export {
  writeFile,
  type FileWriteInput,
  type FileWriteResult,
} from '@openliri/tool-workspace';
export {
  editFile,
  type FileEditInput,
  type FileEditResult,
} from '@openliri/tool-workspace';
export { glob, globAsync, type GlobResult } from '@openliri/tool-workspace';
export {
  grep,
  grepAsync,
  type GrepOptions,
  type GrepResult,
  type GrepOutputMode,
} from '@openliri/tool-workspace';
export { GREP_TOOL_NAME, grepDescription } from '@openliri/tool-workspace';
export {
  FILE_WRITE_TOOL_NAME,
  getWriteToolDescription,
} from '@openliri/tool-workspace';
export {
  FILE_EDIT_TOOL_NAME,
  getEditToolDescription,
} from '@openliri/tool-workspace';

// 导出条件加载工具
export {
  sendNotification,
  getNotifications,
} from '@openliri/tool-task/PushNotificationTool/PushNotificationTool';
export {
  askUserQuestion,
  validateOptions,
} from '@openliri/tool-session/AskUserQuestionTool/AskUserQuestionTool';

// 导出工具特性开关
export {
  TOOL_FEATURE_FLAGS,
  isToolEnabled,
  setToolEnabled,
  getAllToolFlags,
  getEnabledTools,
  getDisabledTools,
  resetToolFlags,
} from './utils/ToolFeatureFlags';

// P1（2026-10-16，方案 `dev_docs/20261016/工具可见性治理方案-20261016.md`）：
// 工具可见性报表 —— 只读解释"为什么不可见"，不改变任何行为
export {
  resolveToolVisibilityReport,
  attachToolDescriptions,
  isKnownToolCategory,
} from './toolVisibilityReport';
export type {
  ToolVisibilityReport,
  ToolVisibilityReason,
} from './toolVisibilityReport';

// P2（2026-10-16，同方案 §3.2/§3.3）：**可见性覆写层**（三态；默认空 ⇒ 恒等 ⇒ 零行为变更）
export {
  TOOL_VISIBILITY_SETTINGS_KEY,
  normalizeToolVisibilityOverrides,
  readToolVisibilityOverrides,
  applyToolVisibilityOverrides,
  // C3（2026-11-21）：已知工具名判定（编译期常量表 ∪ 运行期登记）
  isKnownToolName,
} from './toolVisibilityOverrides';
export type {
  ToolVisibilityOverrideValue,
  ToolVisibilityOverrides,
} from './toolVisibilityOverrides';

// D11-B：工具名唯一来源（E-2 起供 `evals` 判定「子 agent 路径」；经模块出口转出，R03-002）
export {
  TOOL_NAME_CONSTANTS,
  type ToolNameConstant,
} from './toolNameConstants';

// 导出工具编排服务
export {
  ToolOrchestration,
  defaultToolOrchestration,
} from './services/ToolOrchestration';
export {
  toolResultBudgetManager,
  ToolResultBudgetManager,
} from './services/ToolResultBudget';
export { InterruptibleToolExecutor } from './services/InterruptibleToolExecutor';
export {
  prepareToolResultsForContext,
  persistToolResult,
  SINGLE_RESULT_LIMIT_CHARS,
  TURN_BUDGET_CHARS,
  shrinkToolResultMessageForPersistence,
} from '@openliri/tool/services/ToolResultPersister';

// ⚠️ 2026-09-29（D-15 顺带）：原此处 `export * from './guardrails'` 已移除 ——
// `tools/guardrails/`（4 文件：GuardrailDecision / GuardrailRules / ToolCallGuardrailController / index）
// 全仓**零消费者**（唯一对外口就是这一行转发，无人取用其符号），且活路径已有等价安全面
// （`SandboxSecurityChecker` 危险命令检查 / `PathGuard` 越界路径 / `permission` 权限决策）
// ⇒ 整模块删除（同 N-29 处置 `tools/policy/*` 的判据）。
export * from '@openliri/tool-web';
export * from './version';

// 2026-10-23（R03-002 收敛）：必填参数校验由长程任务链复用 —— 统一经模块出口导出，
// 避免 `tasks/lro` 直接 import `tools/utils` 子目录（模块出口单一）。
export { findMissingRequiredParams } from '@openliri/tool-base/utils/ToolUtils';
// F5（2026-11-22）：执行入口统一超时 + 取消（唯一实现，供 chat / LRO 经模块出口引用）
export {
  runWithToolDeadline,
  resolveToolExecTimeoutMs,
} from '@openliri/tool-base/utils/toolDeadline';
// 2026-11-19（B 项，R03-002 收敛）：规划期工作区快照要与 grep/glob 共用**同一份**"重目录"清单，
// 但 plannerSupport 不能直连 `tools/utils` 子目录 ⇒ 经模块出口导出。
export { getSkipDirsForRoot } from '@openliri/tool-base/utils/searchSkipDirs';

// P2-1: 智能审批 — 低风险命令自动批准
export { SmartApprovalObserver } from './SmartApprovalObserver';
export type { ApprovalResult, ApprovalDecision } from './SmartApprovalObserver';

// P2-3: Schema 净化 — Ollama/llama.cpp GBNF 兼容
export { sanitizeSchema } from './SchemaSanitizer';
export type { SanitizeOptions, SanitizeResult } from './SchemaSanitizer';

// P5-4（2026-10-28）：Checkpoint 边界策略（规格 `.trae/specs/p5-runtime-hardening-specs.md` §3）
export {
  decideCheckpointBoundary,
  deriveCheckpointBoundaryTools,
  isCheckpointBoundaryTool,
} from '@openliri/tool/policy/checkpointBoundary';
export type {
  CheckpointBoundaryDecision,
  CheckpointBoundaryInput,
  CheckpointBoundaryMode,
  CheckpointBoundaryResult,
} from '@openliri/tool/policy/checkpointBoundary';

// S2-6（2026-10-11）：工具调用可观测性指标（统一调用指标 + Tool-Use Context Entropy）
// TG-5（2026-10-12）：熵阈值门禁（纯判定 + 阈值常量；只告警不阻断）
export {
  recordToolInvocation,
  recordToolSchemaEntropy,
  evaluateSchemaEntropyGate,
  getLastSchemaEntropyPercent,
  resetLastSchemaEntropyPercentForTest,
  SCHEMA_ENTROPY_TURN_THRESHOLD,
  SCHEMA_ENTROPY_PERCENT_THRESHOLD,
} from './monitoring/ToolMetrics';
export type {
  ToolInvocationMetric,
  ToolSchemaEntropyMetric,
  SchemaEntropyGateVerdict,
} from './monitoring/ToolMetrics';

// P3-3: Bash 命令 allowlist 前缀匹配防注入 —— 2026-10-01（台账 D-154）**已移除本处转出**：
// ① 实现已**归位 `security/BashAllowlistMatcher`**（安全域逻辑，原置于 tools 才造成
//    `security`(infra) → `tools`(app) 倒挂）；
// ② 经全仓核实 `checkBashAllowlist` / `isReadOnlyBashCommand` / `AllowlistResult` 在此口径下
//    **零消费者**（唯一消费者是 `security/BashSecurityAnalyzer`，走同模块相对导入）
//    ⇒ 保留转出会迫使 `tools` 桶反向引入 `@openliri/infra/security` **整桶**，故直接删除。
// 需要者请从 `@openliri/infra/security` 导入。

// 2026-09-29（台账 D-45）：删除本文件原导出的 `getTools(): any[]`（`feature()` 门控的**类名**数组，
// 如 `'CronCreateTool'`/`'MonitorTool'`/`'VoiceTool'`）—— 经全仓核实**零消费者**（`init.ts:411` /
// `cli.ts:253` 等用的是 `ToolManager.getTools()` **方法**，同名不同物），且它推的是**类名**而非
// 注册名 ⇒ 与 `ToolFactory.getAllBaseTools()`（N-27）同族的**遗留池组装残留**。随删一并移除
// 本文件唯一的 `feature` 导入（避免留下孤儿导入）。

/**
 * 默认导出工具系统
 */
export default {
  initializeToolSystem,
  shutdownToolSystem,
  getToolSystemStatus,
  // 惰性 getter：global* 单例所在模块可能在循环导入中尚未完成求值，延迟到访问时读取（TDZ 修复）
  get ToolManager() {
    return globalToolManager;
  },
  get ToolExecutor() {
    return globalToolExecutor;
  },
  get ToolPermissionManager() {
    return getGlobalToolPermissionManager();
  },
  get ToolMonitor() {
    return globalToolMonitor;
  },
  version: TOOL_SYSTEM_VERSION,
};

// P3-4: MCP 工具分类白名单导出
export {
  classifyMcpTool,
  isCollapsibleMcpTool,
  groupMcpToolsByService,
} from './MCPToolClassifier';

// P2-11: JSON 自纠正导出
export {
  ToolInputSelfCorrector,
  getToolInputSelfCorrector,
  classifyJsonError,
} from './ToolInputSelfCorrector';
export type {
  CorrectionConfig,
  CorrectionResult,
  CorrectionAttempt,
} from './ToolInputSelfCorrector';

// P2-2: 工具参数类型强制
export { coerceToolArgs, tryCoerceToolArgs } from './ToolArgCoercer';
export type {
  ToolSchema as ArgCoercerToolSchema,
  ToolProperty,
  CoerceResult,
  CoerceChange,
} from './ToolArgCoercer';

// P1-11: Few-shot 示例管理
export {
  BUILTIN_EXAMPLES,
  renderFewShotPrompt,
  findFewShotEntry,
  getFewShotToolNames,
} from './FewShotRegistry';
export type { ToolExample, FewShotEntry } from './FewShotRegistry';

// 2026-08-29 R03-002 收敛：跨模块导入统一出口（原从子路径导入的符号）
export { getToolManager, createToolManager } from './ToolManager';
export type { ToolSchema } from './ToolRegistry';
export { createToolRegistry } from './ToolRegistry';

// 13-P1-2（2026-10-05）：工具幂等/副作用声明（唯一事实源）
export {
  TOOL_EFFECTS,
  TOOL_EFFECTS_COUNT,
  resolveToolEffect,
  shouldBlindRetryTool,
  // 2026-11-02：工具级重试预算（唯一判定；`ToolExecutionService` 的盲目重试接入幂等声明）
  resolveToolRetryBudget,
  BLIND_RETRY_MAX_ATTEMPTS,
  // R07-3（2026-10-07）：非幂等工具「重试」判定（执行前主动分流为审批）
  isNonIdempotentRetry,
  // P0-4（2026-10-10）：崩溃恢复后 `unknown` 工具调用的重放策略（幂等 ⇒ 可重放；否则人工）
  resolveToolRecoveryPolicy,
  canReplayAfterUnknown,
  // T25-07（2026-10-25）：渠道来源（不可信输入）下的工具准入判定
  isBlockedForUntrustedOrigin,
} from './toolEffects';
export type {
  ToolEffect,
  ToolSideEffect,
  PriorToolCall,
  ToolRecoveryPolicy,
  ToolRetryBudget,
} from './toolEffects';
// wire codec（工具名两种语义：内部标识 `模块:动作` vs OpenAI wire 安全名）
export {
  isWireSafeToolName,
  toWireToolName,
} from '@openliri/tool-agent/toolNameCodec';
export type { ToolSchemaLike } from '@openliri/tool-agent/toolNameCodec';
// 2026-11-21：出站定义构造（含功能开关裁剪）独立成模块，wire codec 保持零运行时 import
export { buildToolDefinitions } from '@modules/tool/toolDefinitions';
export { ToolFilterManager } from '@openliri/tool/ToolFilterManager';
export {
  filterToolsByTask,
  getRealToolNamesForTask,
  getToolCategory,
  isLeanSurfaceIncluded,
} from './toolCategories';
export type { ToolCategory } from './toolCategories';
// C2（2026-11-21，治理方案 v3 §14.1）：运行时工具面档位（minimal / standard / full）
export {
  TOOL_SURFACE_SETTINGS_KEY,
  DEFAULT_TOOL_SURFACE_PROFILE,
  normalizeToolSurfaceProfile,
  readToolSurfaceProfile,
  getCoreToolNames,
  getLeanToolNames,
  isLeanResidentTool,
  LEAN_RESIDENT_EXTRA_TOOLS,
} from './toolSurfaceProfile';
export type { ToolSurfaceProfile } from './toolSurfaceProfile';
// C3（2026-11-21，治理方案 v3 §14.3）：运行期工具元数据（插件 / 模块工具）
export {
  registerRuntimeToolMeta,
  unregisterRuntimeToolMeta,
  getRuntimeToolMeta,
  listRuntimeToolNames,
} from './runtimeToolMeta';
export type { RuntimeToolMeta } from './runtimeToolMeta';
// 2026-12-13：模块工具治理表（模块 `onReady` 的运行期声明与该表同源；R03-002 统一出口）
export {
  ALL_MODULE_TOOL_GOVERNANCE,
  CALENDAR_TOOL_GOVERNANCE,
  MAIL_TOOL_GOVERNANCE,
  MEDIA_TOOL_GOVERNANCE,
  OFFICE_TOOL_GOVERNANCE,
  moduleToolGovernanceOf,
} from './moduleToolGovernance';
export type { ModuleToolGovernance } from './moduleToolGovernance';
// 2026-11-07（方案 §6.4 续）：会话级「tool_search 已发现工具」登记（内存 LRU，按会话隔离）
export {
  clearAllDiscoveredTools,
  clearDiscoveredTools,
  expandToolDefinitionsWithDiscovered,
  getDiscoveredTools,
  recordDiscoveredTools,
  resetDiscoveredToolsForTest,
} from '@modules/tool/discoveredTools';
// TG-4 / T1-13（2026-10-13）：会话级工具 profile（能力标签 → 追加工具类别）
export {
  resolveToolProfileCategories,
  TOOL_PROFILE_CATEGORIES,
  // P4b（2026-10-16）：`toolProfile` 写入口的边界校验（HTTP handler 走动态导入本 barrel）
  isKnownToolProfileTag,
} from './toolProfile';
export { checkSsrf, describeSsrfBlock } from '@openliri/tool-web';
export { ImageUrlHelper } from '@openliri/tool-media/ImageUrlHelper';
export { ParallelExecutor } from '@openliri/tool-base/executor/ParallelExecutor';
export { ToolCallPartitioner } from '@modules/tool/orchestration/Partitioner';
export { SubAgentEngine, getSubAgentEngine } from '@openliri/tool-agent';
// 内置 Agent 类型名真源（= `BUILTIN_AGENTS` 的键）：CLI `agent`/`agents` 命令复用同一份名单
export { AGENT_TYPES, BUILTIN_AGENTS } from '@openliri/tool-agent';
export type { SkillDefinition } from '@openliri/tool-agent';

// 2026-10-02 R02-002 收敛：ToolSearchOutput 数据契约唯一落点（zod 推导）
export type { ToolSearchOutput } from './ToolSearchTool/schemas';

// 2026-08-29 R03-002 收敛二期：工具子目录统一出口
export {
  FileReadTool,
  FileWriteTool,
  FileEditTool,
  GlobTool,
  GrepTool,
} from '@openliri/tool-workspace';
export { BashTool, createPowerShellTool } from '@openliri/tool-runtime';
export { createWebSearchTool } from '@openliri/tool-web';
export { createWebFetchTool } from '@openliri/tool-web';
export { createHttpProbeTool } from '@openliri/tool-web';
export { TimeTool } from '@openliri/tool-task';
export {
  AgentTool,
  refreshAvailableSubagentTypeNames,
} from '@openliri/tool-agent';
// T8（2026-09-21）：运行台账只读查询端点需要读磁盘台账 ⇒ 经模块出口暴露（避免子目录直连导入）
export { AgentRunStore, getAgentRunStore } from '@openliri/tool-agent';
export type { AgentRunRow } from '@openliri/tool-agent';
// R6（2026-09-22）：AgentTool 真身解析（穿透 ToolLazyWrapper + 能力判定）——
// 控制面与命令层三处入口共用同一判据，避免"三份 instanceof 副本"再次漂移
export { resolveAgentToolInstance } from './utils/resolveAgentToolInstance';
// 2026-12-10（S5 期 1）：二者随 Agent 运行时迁入 `packages/agent`；app 公开面不变
export { CuratorScheduler } from '@openliri/agent/curator/CuratorScheduler';
export { SkillLifecycleManager } from '@openliri/agent/curator/SkillLifecycleManager';
export { notebookManager } from '@openliri/tool-code';
export { toolCacheManager } from './cache/ToolCacheManager';
export { createToolScheduler } from './scheduler/ToolScheduler';
export { getVideoTaskPersistence } from '@openliri/tool-media';
export { getMediaTemplates } from '@openliri/tool-media';
export { configureCodeRunner } from '@openliri/tool-code';
export { getConverterEngine, FileTypeDetector } from '@openliri/tool-office';
export { VERIFICATION_AGENT_DEFINITION } from '@openliri/tool-agent';
export { STATUSLINE_SETUP_AGENT_DEFINITION } from '@openliri/tool-agent';
export type {
  ConversionResult,
  FileInfo,
  ConversionOptions,
} from '@openliri/tool-office';

// 2026-08-30 R03-002 收敛：工具子路径统一出口
export { CanvasTool } from '@openliri/tool-media';
export { ImageGenerateTool } from '@openliri/tool-media';
// 2026-12-06：生图模型 maxPixels 读取器的应用层接线（插件路径也从本模块出口引用）
export { installImagePixelLimitResolver } from './factories/imagePixelLimitResolver';
export { ImageAnalysisTool } from '@openliri/tool-media';
export { CuratorReviewScope, curatorReviewScope } from '@openliri/tool-agent';
export type {
  ExtendedReviewResult,
  FileReviewTarget,
  MemoryReviewTarget,
  ConfigReviewTarget,
  CuratorScopeConfig,
} from '@openliri/tool-agent';
export type {
  ToolCall as RepairToolCall,
  ChatMessage as RepairChatMessage,
} from '@modules/tool/ToolCallRepairTypes';

// 2026-09-16 第八章①：会话级工具配额统一出口
export { SessionToolQuota, sessionToolQuota } from './sessionToolQuota';

// 2026-09-24 R03-002 收敛：AgentTool/spawnPause 统一出口
export {
  setSpawnPaused,
  isSpawnPaused,
  getSpawnPauseState,
  resetSpawnPause,
} from '@openliri/tool-agent';
export type { SpawnPauseState } from '@openliri/tool-agent';
