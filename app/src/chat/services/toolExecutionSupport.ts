// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ToolExecutionService 顶层契约与纯函数（自 ToolExecutionService.ts 按职责拆分）。
 */

import { STATUS_TYPE } from '@shared/types';
import {
  getLogger,
  getOTelTracing,
  runWithActiveSpan,
} from '@openliri/infra/monitoring';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { ErrorHandler, feature } from '@openliri/kernel';
import { convergenceDetector } from '../services/ConvergenceDetector.js';
import { toolResultRegistry } from '@modules/tool/ToolResultRegistry.js';
import { resolveToolCwd } from './toolCwdScope';
import {
  resolveManagedMediaAllowedDirs,
  resolveOutputDir,
  resolveProjectRoot,
  resolveTempDir,
} from '@openliri/infra/environment';
import type { LiriEvent } from '@modules/session/types/events';
import { PATH_ARG_KEYS } from '@openliri/infra/utils/toolContract';
import type { WorkMode } from '@openliri/infra/utils/contracts/workMode';
import {
  getRuntimeToolMeta,
  isNonIdempotentRetry,
  recordToolInvocation,
  // 2026-11-02：工具级重试预算（幂等声明 ⇒ 允许盲目重试；非幂等/未声明 ⇒ 禁止）
  resolveToolRetryBudget,
} from '@modules/tools';
import {
  resolveFileIoToolModeHint,
  resolveSandboxExecutionSignal,
} from '@modules/sandbox';
import type { Tool } from '../../tools/types/Tool';
import { getApprovalPreview } from '@openliri/tool-runtime';
import { estimateTokens } from '@modules/ai';
import { configManager } from '@openliri/infra/config';
import { taskOrchestrator } from '@modules/tasks';
import {
  buildAgentProgressPartial,
  withToolTimeout,
  type TimeoutPartialProgress,
} from './ToolTimeoutWrapper.js';
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
import { tryHandleLocalQueryTool } from './localQueryTools';
import { evaluateToolPreflight } from './toolPreflight';
import {
  applyToolPermissionGate,
  SUBCALL_APPROVAL_REQUIRED_REASON,
  type ToolPermissionGateOutcome,
} from './permissionGate';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import { guardImageInputPath } from './imagePathGuard';
import { trackFileOpBeforeExecute } from './rollbackTracker';
import {
  formatManagedMediaRootsHint,
  formatWorkspaceRootsHint,
  guardWorkspaceBoundary,
  precheckWorkspaceBoundaryBeforePermission,
  type WorkspaceBoundaryDeps,
} from './workspaceBoundaryGuard';
import { resolveToolApprovalOutcome } from './toolApprovalOutcome';
import { resolveToolFailureText } from './toolFailureText';
import { registerImageToolResults } from './imageResultRegistration';
import {
  createFileStateCacheWithSizeLimit,
  type FileStateCache,
} from '@openliri/infra/utils/fileStateCache';
import type {
  ToolCall,
  ToolResult,
  ToolFailureKind,
  ToolResultImage,
  ToolIntegration,
} from '@modules/session/types/tool.js';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/Tool';
import type { ChatSession } from '@modules/session/types/session.js';
import type { ImageContextService } from '../services/ImageContextService.js';
import type { RollbackIntegration } from '@openliri/infra/security';
import type {
  ApprovalScope,
  ApprovalSnapshot,
} from '@openliri/infra/permission';
import {
  isToolCallDenied,
  PermissionMode,
  resolveApprovalFingerprint,
  resolveEffectiveMode,
} from '@openliri/infra/permission';
import type { ToolPermissionPort } from '@openliri/infra/permission';

/**
 * **工具执行瞬态**状态（状态机方案 阶段 1.3 取证抽出；消除裸字面量，CS02）。
 *
 * 按方案 阶段 2.3 裁断：这类"人在环"瞬态**不进** `ToolCallStatus` 持久化枚举（保护序列化完整性）。
 * - `awaiting_approval` 的**唯一事实源** = 本常量；
 * - `requires_approval` 的**唯一事实源** = `ToolExecutionStatus` 枚举（本文件**不复制**其字面量，
 *   守住"数出同源"）。
 */
export const TRANSIENT_AWAITING_APPROVAL = 'awaiting_approval' as const;

export const logger = getLogger('chat:toolExecution');

/**
 * B19 P1-D（2026-12-15）：执行期只认受管媒体目录（`MediaPathGuard.resolveSafePath`）的工具。
 * 审批提示必须按工具路径域给出该目录，不得宣称「本会话可访问根」。
 */
export const MANAGED_MEDIA_PATH_TOOLS = new Set([
  'media_delete',
  'media_deleteBatch',
  'media_delete_batch',
  'file_delete',
  'file_delete_batch',
  'media_info',
  'media_image_adjust',
  'media_image_convert',
  'media_image_crop',
  'media_image_rotate',
  'media_image_resize',
  'media_image_watermark',
  'media_qr_decode',
  'media_qr_generate',
  'media_video_compress',
  'media_video_extract_audio',
  'media_video_extract_thumbnail',
]);

/** O3-2（2026-09-24「会话暴露问题分析与优化方案」§五）：工具单次执行耗时告警阈值默认值（ms） */
import { DEFAULT_SLOW_TOOL_WARN_MS } from '@openliri/infra/constants';
export { DEFAULT_SLOW_TOOL_WARN_MS };

/**
 * O3-2：工具耗时告警阈值（ms）。
 *
 * 事实来源：env `TOOL_SLOW_WARN_MS`，**经 `configManager.env()` 统一读取**（遵循架构规则
 * R05-012「env 统一出入口」；与 [PathGuard.ts](file:///e:/PY/Documents/CODES/PY_APP/packages/query/src/query/PathGuard.ts)
 * 的既有做法一致）。缺失/非法 ⇒ 默认 15s；纯函数（入参可注入便于单测）。
 */
export function resolveSlowToolWarnMs(
  raw: string | undefined = readSlowToolWarnEnv()
): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_SLOW_TOOL_WARN_MS;
}

/** 读取 env 统一出入口；配置层不可用（如单测未初始化）⇒ 返回 undefined 走默认值 */
export function readSlowToolWarnEnv(): string | undefined {
  try {
    return configManager.env('TOOL_SLOW_WARN_MS');
  } catch {
    // @ignore-catch — 配置层不可用等价于"未配置"，退化为默认阈值；不影响工具执行（CS03）
    return undefined;
  }
}

/* ===================================================================
 *  #5（2026-09-24）耗时构成分解：把"慢"拆成可行动的线索（只观测）
 *  ---------------------------------------------------------------
 *  原 O3-2 只回答"多慢"；本组函数回答"**慢在哪**"：
 *   · `summarizeToolScope`  ⇒ 作用范围（路径 / pattern / include…）→ 判断是否范围过大
 *   · `summarizeToolScale`  ⇒ 结果规模 + **遍历规模**（工具自报）→ 区分"遍历太多"与"单文件慢"
 *   · `resolveToolReportedMs`⇒ 工具内部耗时 → 与出口总耗时相减得**包装/排队开销**
 *  全部只读真实存在的字段，工具未提供则**省略该字段**（不臆造，CS06）。
 * =================================================================== */

/** 入参中代表"作用范围"的白名单键（只取这些，避免把正文/敏感值写进日志） */
export const SCOPE_ARG_KEYS = [
  'searchPath',
  'path',
  'dir',
  'directory',
  'file_path',
  'filePath',
  'glob',
  'include',
  'pattern',
  'query',
  'type',
] as const;

/** 单个范围值的最大字符数（超出则截断并标注原长） */
export const SCOPE_VALUE_MAX_CHARS = 120;

/**
 * #5：从工具入参提取「作用范围」线索。
 * @returns 无任何白名单键 ⇒ `undefined`（调用方省略该字段）
 */
export function summarizeToolScope(
  args: unknown
): Record<string, string> | undefined {
  if (typeof args !== 'object' || args === null) return undefined;
  const source = args as Record<string, unknown>;
  const scope: Record<string, string> = {};
  for (const key of SCOPE_ARG_KEYS) {
    const value = source[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const text = String(value);
    scope[key] =
      text.length > SCOPE_VALUE_MAX_CHARS
        ? `${text.slice(0, SCOPE_VALUE_MAX_CHARS)}…(共 ${text.length} 字)`
        : text;
  }
  return Object.keys(scope).length > 0 ? scope : undefined;
}

/** 工具 `data` 中代表"规模"的白名单键（只读；缺失即不出现） */
export const SCALE_DATA_KEYS = [
  'matchCount',
  'fileCount',
  'truncated',
  'durationMs',
  'skipped',
  'totalItems',
  'lineCount',
] as const;

/**
 * #5：从**工具自报 payload** 提取「结果规模 / 遍历规模」。
 *
 * 入参是工具自报的数据对象本身 —— 在 chat 域它是 `ToolResultEntry.result`
 * （`_executeInternal` 的 `result: toolResult.data`），
 * 在 tools 域是 `ToolResult.data`，**二者同物**。故本函数不依赖任一侧的 `ToolResult` 类型。
 *
 * `entries`/`files` 摊平为 `scannedEntries`/`scannedFiles`（统一口径便于日志聚合）。
 * 注：chat 域结果**不携带返回正文**，故不产出 `outputChars`（不臆造，CS06）。
 */
export function summarizeToolScale(
  payload: unknown
): Record<string, unknown> | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const scale: Record<string, unknown> = {};
  const source = payload as Record<string, unknown>;
  for (const key of SCALE_DATA_KEYS) {
    const value = source[key];
    if (typeof value === 'number' || typeof value === 'boolean') {
      scale[key] = value;
    }
  }
  const stats = source['stats'];
  if (typeof stats === 'object' && stats !== null) {
    const nested = stats as Record<string, unknown>;
    if (typeof nested['entries'] === 'number') {
      scale['scannedEntries'] = nested['entries'];
    }
    if (typeof nested['files'] === 'number') {
      scale['scannedFiles'] = nested['files'];
    }
  }
  return Object.keys(scale).length > 0 ? scale : undefined;
}

/**
 * #5：工具自报耗时（`data.durationMs`）。
 * @returns 未提供或非有限数 ⇒ `undefined`（调用方不得据此臆测开销）
 */
export function resolveToolReportedMs(data: unknown): number | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const value = (data as Record<string, unknown>)['durationMs'];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

/* ===================================================================
 *  ToolExecutionDeps — 服务依赖接口
 * =================================================================== */

/**
 * PTC（Phase 3）：工作区快照是否已变化（path 或 roots 任一不同即 true）。
 * path 归一化：null/undefined 等价；roots 按排序后逐项比较（顺序无关）。
 */
export function isWorkspaceSnapshotChanged(
  snapshot: ToolUseContext['workspaceSnapshot'] | undefined,
  currentPath: string | null | undefined,
  currentRoots: readonly string[] | undefined
): boolean {
  if (!snapshot) return false;
  const prevPath = snapshot.workspacePath ?? null;
  const nextPath = currentPath ?? null;
  if (prevPath !== nextPath) return true;
  const prevRoots = [...(snapshot.workspaceRoots ?? [])].sort();
  const next = [...(currentRoots ?? [])].sort();
  if (prevRoots.length !== next.length) return true;
  return prevRoots.some((root, i) => root !== next[i]);
}

/** PTC 子调用执行请求（供 `code_run` 经宿主端口注入） */
export interface ToolSubcallRequest {
  parentToolCallId: string;
  parentContext: ToolUseContext;
  toolName: string;
  args: Record<string, unknown>;
  sessionId?: string;
  toolCallId: string;
  /** PTC 审批等待模式下最长等待（ms；通常 = 本次 code_run timeoutMs） */
  approvalWaitTimeoutMs?: number;
  onProgress?: (progress: {
    toolUseID: string;
    data: Record<string, unknown>;
  }) => void;
}

/** PTC 子调用结构化结果（与 `CodeRunnerBridge` 约定对齐） */
export interface ToolSubcallOutcome {
  ok: boolean;
  result?: unknown;
  error?: string;
  errorCode?: string;
  failureKind?: ToolFailureKind;
}

export interface ToolExecutionDeps {
  getToolRegistry: () => unknown;
  getToolIntegration: () => ToolIntegration | null;
  getPermissionManager: () => unknown;
  imageContextService: ImageContextService;
  rollbackIntegrations: Map<string, RollbackIntegration>;
  sessionGateway: {
    getSession(sessionId: string): Promise<unknown>;
  };
  chatSessions: Map<string, ChatSession>;
  currentSessionId: string;
  enableErrorHandler: boolean;
  submitToolApproval(
    toolName: string,
    input: Record<string, unknown>,
    sessionId: string | undefined,
    toolCallId: string,
    approvalReason?: string,
    /** S1-1：工具声明的执行作用域（随审批卡片一并记录，执行时须一致） */
    approvalScope?: ApprovalScope,
    /** S1-1：审批快照（原始命令 / 规范化命令 / 改写项），供审批卡与执行字符串对账 */
    approvalSnapshot?: ApprovalSnapshot
  ): Promise<string | null>;
  getSessionWorkspacePath(sessionId?: string): string | null | undefined;
  getSessionWorkspaceId(sessionId?: string): string | undefined;
  /** Phase 1.2：工具请求切换当前会话工作目录（允许在流式轮次内调用） */
  updateSessionWorkspace?: (
    sessionId: string,
    workspacePath: string
  ) => Promise<boolean>;
  /**
   * U-02 v2 / P3（2026-10-20）：会话是否声明**工作区严格边界**
   * （`metadata.workspaceStrict === true`，目前仅 AlwaysOn 隔离轮设置）。
   *
   * 为 true 时，工具路径入参必须落在 `getSessionWorkspacePath()` 内（绝对路径 / `../`
   * 越界直接拒绝）；未注入或为 false ⇒ **零行为变更**（普通会话的绝对路径语义不变）。
   */
  isSessionWorkspaceStrict?: (sessionId?: string) => boolean;
  /**
   * B1（2026-10-30，issue #35）：会话的**工作区根列表**（首根 = 主工作区）。
   *
   * 仅在 `FEATURE_WORKSPACE_MULTI_ROOT` 开启时消费；未注入或返回空 ⇒ 回落单根
   * `getSessionWorkspacePath()`（与改造前逐字一致）。
   */
  getSessionWorkspaceRoots?: (sessionId?: string) => string[];
  /**
   * PR-3（2026-10-23）：会话级审批模式（会话元数据 `approvalMode`，缺省 `ask`）。
   *
   * `auto-local` ⇒ 在**风险默认档**额外放行「本地写 + 路径全在会话工作区内」
   * （由 `PermissionChecker` 判定；受 `FEATURE_SESSION_AUTO_LOCAL` 开关约束）。
   */
  getSessionApprovalMode?: (sessionId?: string) => 'ask' | 'auto-local';
  /**
   * P1（2026-11-04）：会话级权限模式（会话元数据 `permission_mode`）。
   *
   * 缺省 / 脏值 ⇒ `undefined` ⇒ `PermissionManager` 回退**进程默认档**（`PERMISSION_MODE`）。
   * 以**每次调用传参**的方式生效，不改全局单例（并发会话不串档）。
   */
  getSessionPermissionMode?: (sessionId?: string) => PermissionMode | undefined;
  /** 2026-12-28：会话工作模式（`metadata.workMode`；`plan` 在授权前硬拒绝变更工具） */
  getSessionWorkMode?: (sessionId?: string) => WorkMode | undefined;
  /** 2026-12-19（P0 默认安全）：会话级沙箱权限位（缺省 ⇒ 全局 `sandbox.permissionLevel`） */
  getSessionSandboxPermissionLevel?: (
    sessionId?: string
  ) => 'readonly' | 'standard' | 'full' | undefined;
  /**
   * P0（2026-11-17）：会话自主度（`metadata.autonomy`）。
   *
   * `demand`（许愿式）⇒ 权限层把分类器的非危险 `ask` 降级为自动放行
   * （工作区外写仍人工），兑现"中途最多问一次"。未注入 ⇒ `interactive`（零行为变更）。
   */
  getSessionAutonomy?: (sessionId?: string) => 'interactive' | 'demand';
  /** P0-4 / B16（2026-12-15）：当前回合号（审批卡 metadata.turn，续跑绑定键） */
  getCurrentTurn?: (
    sessionId?: string
  ) => number | undefined | Promise<number | undefined>;
  isCommandApproved(
    toolName: string,
    args: Record<string, unknown>,
    sessionId?: string,
    /** PR-2：工具声明的授权维度（缺省 = 全参数稳定 JSON，零行为变更） */
    approvalFingerprint?: string
  ): Promise<boolean>;
  /**
   * R3（2026-09-21）：会话级流式中断控制器（ChatManager 拥有，本服务仅读取）。
   *
   * 用于给工具执行 context 注入 `abortController` —— 修复前主聊天路径构造的 context
   * **没有该字段**（被下方 `registry` 的内联类型断言掩盖）⇒ `tool.execute` 收到
   * `context.abortController === undefined`，AgentTool 的"父级取消信号桥接"在真机**空转**：
   * 用户点停止只能中止 LLM 流，无法传导到并行批次（未启动的 worker 照常投递）。
   */
  getSessionAbortController?: (
    sessionId?: string
  ) => AbortController | undefined;
  /**
   * G8（2026-11-03）：把「会话工作区不可用」投影到会话事件流（持久化 + 界面可见）。
   *
   * 缺省（未注入）⇒ 只保留日志、不投影（不伪造观测面，与 `emitSuspensionSettled` 同口径）。
   */
  appendStreamEvent?: (sessionId: string, event: LiriEvent) => Promise<unknown>;
  /**
   * C 阶段（2026-09-02，P1）：session_lookup 取回执行回调（ChatManager 拥有事件日志
   * 与派生器，负责实现；本服务仅转发）。返回按页格式化原文与下一页起点。
   */
  sessionLookup?: (args: {
    sessionId: string;
    fromSeq?: number;
    toSeq?: number;
    offset?: number;
    limit?: number;
  }) => Promise<{
    ok: boolean;
    content?: string;
    nextFromSeq?: number;
    reason?: string;
  }>;
}
