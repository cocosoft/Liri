/**
 * ToolManager.executeTool 执行管线实现（P2 切片 16 / issue #1556 自 ToolManager.ts 抽出）
 */
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import {
  applyAliasInputDefaults,
  ToolUtils,
  TOOL_INPUT_INVALID_ERROR_CODE,
} from '@openliri/tool-base/utils/ToolUtils';
import {
  ARG_PARSE_ERROR_KEY,
  stripArgParseErrorKey,
} from '@openliri/infra/utils/toolContract/argParseError';
import { runWithToolDeadline } from '@openliri/tool-base/utils/toolDeadline';
import { guardShieldedToolCall } from '@openliri/tool/shieldGuard';
import { suggestToolName, type ToolRegistry } from '../ToolRegistry';
import { profileCheckpoint } from '@openliri/infra/performance/StartupProfiler';
import { optimizedExecuteTool } from './OptimizedToolManagerUtils.js';
import {
  authorizeToolCall,
  checkPlanModeToolAccess,
  getEffectivePermissionRoles,
  PermissionManager,
} from '@openliri/infra/permission';
import { TOOL_ERROR_CODES } from '@openliri/infra/utils/toolContract/toolErrorCodes';
import {
  buildOutputSchemaFailureResult,
  validateToolOutputShape,
} from '@openliri/infra/utils/toolContract/outputSchemaValidation';
import { resolveEffectiveWorkMode } from '@openliri/infra/utils/contracts/workMode';
import { getRequestPrincipal } from '@openliri/kernel/identity/requestScope.js';
import { getLogger } from '@openliri/infra/monitoring';
import type { Tool, ToolResult } from '../types/Tool';
import { createToolResult } from '../types/ToolResult';
import type {
  PolicyContext,
  PolicyResult,
} from '@openliri/tool/policy/ToolPolicy';

const logger = getLogger('tools:ToolManager');

export interface ToolExecutionDeps {
  ensureToolsLoaded(): void;
  getTool(name: string): Tool | undefined;
  getAllTools(): Tool[];
  getRegistry(): ToolRegistry;
  isToolDisabled(name: string): boolean;
  getDefaultPolicyContext(): PolicyContext;
  evaluatePolicy(tool: Tool, context: PolicyContext): PolicyResult;
  buildMissingParamsFailure(
    tool: Tool,
    name: string,
    input: unknown
  ): ToolResult | null;
}

export async function executeToolWithManager(
  deps: ToolExecutionDeps,
  name: string,
  input: any,
  context: any,
  onProgress?: any
): Promise<ToolResult> {
  // A7 防泄题：**HTTP/CoreAPI 路径**的路径屏蔽收口（`CoreAPIImpl.executeTool` 走这里，
  // 不经过 `ToolRegistry.executeTool`；两处收口的说明见 `shieldGuard.ts`）。
  // 命中 ⇒ 直接返回拒绝结果、**不执行工具**；与下面的 policy 拒绝不同，这里不抛错，
  // 以便 `CoreAPIImpl.executeTool` 按普通失败结果返回给调用方。
  const shieldRejection = guardShieldedToolCall(name, input);
  if (shieldRejection) return shieldRejection;

  deps.ensureToolsLoaded();
  profileCheckpoint(`tool_execute_${name}_start`);
  const tool = deps.getTool(name);
  if (!tool) {
    // 2026-11-29（台账观察项）：区分「调用方报了不存在的工具名」与「工具面整体没起来」。
    // 前者是模型幻觉/拼写错误，属调用方问题 ⇒ MEDIUM（仍进日志，但不刷 `[ALERT]` 告警面板）；
    // 后者才是系统故障 ⇒ 保持 HIGH。判据只看**注册表是否为空**：懒加载失败的加载器会在
    // 真正执行时抛自己的 `1004`，不会落到本分支 ⇒ 不会把加载故障误判成"名字写错"。
    const registryEmpty = deps.getAllTools().length === 0;
    // 2026-12-07（会话取证）：HTTP/CoreAPI 路径走这里（不是 ToolRegistry.executeTool）。
    // 未知工具名同样给最近候选，避免模型把 `read_file` / `edit_file` 原样重试。
    const suggestion = suggestToolName(name, [
      ...deps.getRegistry().getToolNames(),
      ...deps.getRegistry().getToolAliases().keys(),
    ]);
    const suggestedName = suggestion
      ? (deps.getRegistry().getToolAliases().get(suggestion) ?? suggestion)
      : null;
    const notFound = suggestedName
      ? `Tool ${name} not found; did you mean "${suggestedName}"?`
      : `Tool ${name} not found`;
    throw new AppError(
      registryEmpty
        ? `${notFound}（工具注册表为空：可能工具面加载失败）`
        : notFound,
      ErrorCategory.EXECUTION,
      registryEmpty ? ErrorSeverity.HIGH : ErrorSeverity.MEDIUM,
      '1005'
    );
  }

  if (deps.isToolDisabled(name)) {
    throw new AppError(
      `Tool ${name} is disabled`,
      ErrorCategory.PERMISSION,
      ErrorSeverity.HIGH,
      '1006'
    );
  }

  // A2-a：优先使用调用方显式传入的 `policyContext`（与 ToolRegistry 同口径），
  // 未提供时回落 owner 默认上下文（零行为变更）。
  const policyContext =
    (context as { policyContext?: PolicyContext } | undefined)?.policyContext ??
    deps.getDefaultPolicyContext();
  const policyResult = deps.evaluatePolicy(tool, policyContext);
  if (!policyResult.allowed) {
    throw new AppError(
      `Tool ${name} is not allowed by policy: ${policyResult.reason ?? 'unknown'}`,
      ErrorCategory.PERMISSION,
      ErrorSeverity.HIGH,
      '1006'
    );
  }

  // 2026-10-23（§41.4 续）：HTTP/CoreAPI 路径的**必填参数前置校验**。
  // 主聊天链（`ToolRegistry.executeTool`）与 PDCA（`stepExecution`）已收口，但
  // `CoreAPIImpl.executeTool` 走本方法 ⇒ 此前缺参仍会进工具内部裸抛
  // （实测 `file_write`：`path.dirname(undefined)`）。此处 fail-closed，返回与
  // Registry 同口径的失败结果（缺哪个参数 + 本次收到的键），不再执行工具。
  // P1（2026-10-30）：旧名（alias）调用 ⇒ 先补合并入参默认值（`op`/`mode`），再校验必填参数
  const normalizedInput = applyAliasInputDefaults(tool, name, input);
  const missingFailure = deps.buildMissingParamsFailure(tool, name, input);
  if (missingFailure) return missingFailure;

  // 防御性剥除解析失败保留键（合法调用不会携带；避免污染工具入参）
  const execInput =
    ARG_PARSE_ERROR_KEY in (normalizedInput ?? {})
      ? stripArgParseErrorKey(normalizedInput ?? {})
      : normalizedInput;

  const workMode = resolveEffectiveWorkMode(context);
  if (workMode === 'plan') {
    const planGate = checkPlanModeToolAccess({
      workMode,
      toolName: tool.name,
      args: (execInput ?? {}) as Record<string, unknown>,
      tool,
    });
    if (!planGate.allowed) {
      logger.warn('工具执行被 Plan Mode 只读边界拒绝', {
        toolName: name,
        reason: planGate.reason,
      });
      return createToolResult(null, {
        success: false,
        error: `工具 ${name} 被权限拒绝：${planGate.reason}`,
        failureKind: 'permission_denied',
        metadata: {
          reason: 'permission_denied',
          errorCode:
            planGate.denyInfo.code ?? TOOL_ERROR_CODES.PERMISSION_DENIED,
          permissionDeny: planGate.denyInfo,
        },
      });
    }
  }

  // P0-1（2026-11-11）：CLI / 语音 / 工作流等入口走同一条授权链。
  // 上游已授权过的调用方（CoreAPI）用 `policyContext.permissionAuthorized` 标记，避免重复判定
  // （重复判定会二次提交审批卡）。ask 一律**不执行**：非交互入口没有就地审批 UI，
  // 如实返回「需审批」由调用方提示用户。
  const preAuthorized =
    (
      context as
        | { policyContext?: { permissionAuthorized?: boolean } }
        | undefined
    )?.policyContext?.permissionAuthorized === true;
  if (!preAuthorized) {
    const sessionId =
      typeof (context as { sessionId?: unknown } | undefined)?.sessionId ===
      'string'
        ? (context as { sessionId: string }).sessionId
        : undefined;
    // F13（2026-11-22）：按**真名**授权并带上工具对象 —— 别名调用此前会绕过
    // 按真名配置的 rules（F3 的同类遗漏，本入口在 ToolManager 内）。
    const contextMetadata = (
      context as { metadata?: Record<string, unknown> } | undefined
    )?.metadata;
    const outcome = await authorizeToolCall(PermissionManager.getInstance(), {
      toolName: tool.name,
      args: (execInput ?? {}) as Record<string, unknown>,
      context: {
        ...(sessionId ? { sessionId } : {}),
        ...(contextMetadata ? { metadata: contextMetadata } : {}),
        ...(workMode ? { workMode } : {}),
        tool,
        userId: getRequestPrincipal().userId,
        userRoles: getEffectivePermissionRoles(),
      },
    });
    if (!outcome.allowed) {
      logger.warn('工具执行被权限层拒绝（执行入口统一授权）', {
        toolName: name,
        kind: outcome.kind,
        reason: outcome.reason,
      });
      if (outcome.kind === 'ask') {
        const submitted = outcome.submittedToInbox === true;
        const inboxId =
          typeof outcome.inboxItemId === 'string'
            ? outcome.inboxItemId
            : undefined;
        return createToolResult(null, {
          success: false,
          error: submitted
            ? `工具 ${name} 需要人工审批：已提交审批卡${
                inboxId ? `（inboxId: ${inboxId}）` : ''
              }；请在收件箱批准后重试`
            : `工具 ${name} 需要人工审批：${outcome.reason ?? '等待批准'}（当前入口未提交审批卡；请配置放行规则或改用可审批入口后重试）`,
          // F28（2026-11-22）：机器可读拦截码；审批已提交时带 pendingApproval/inboxId
          metadata: {
            reason: 'permission_ask',
            errorCode: TOOL_ERROR_CODES.APPROVAL_REQUIRED,
            ...(submitted ? { pendingApproval: true } : {}),
            ...(inboxId ? { inboxId } : {}),
            ...(outcome.commandHash
              ? { commandHash: outcome.commandHash }
              : {}),
          },
        });
      }
      return createToolResult(null, {
        success: false,
        error: `工具 ${name} 被权限拒绝：${outcome.reason ?? '不在允许范围内'}`,
        failureKind: 'permission_denied',
        metadata: {
          reason: 'permission_denied',
          errorCode:
            outcome.denyInfo?.code ?? TOOL_ERROR_CODES.PERMISSION_DENIED,
          ...(outcome.denyInfo ? { permissionDeny: outcome.denyInfo } : {}),
        },
      });
    }
  }

  try {
    // F5（2026-11-22）：统一超时 + 取消 —— 工具拿到派生 controller，超时即 abort 底层。
    const execContext =
      context && typeof context === 'object' ? { ...context } : context;
    const rawResult = await runWithToolDeadline(
      (controller) =>
        optimizedExecuteTool(
          tool,
          execInput,
          execContext && typeof execContext === 'object'
            ? { ...execContext, abortController: controller }
            : execContext,
          onProgress
        ),
      {
        parentSignal:
          context && typeof context === 'object'
            ? (context as { abortController?: AbortController }).abortController
                ?.signal
            : undefined,
        onTimeout: (timeoutMs) =>
          logger.warn('工具执行超时，已取消底层执行', {
            toolName: name,
            timeoutMs,
          }),
      }
    );
    profileCheckpoint(`tool_execute_${name}_end`);
    let result = rawResult as ToolResult;
    // optimizedExecuteTool 捕获异常后返回 `{ error, toolName }`（缺 success:false）；
    // 统一归一为结构化失败，避免被当作成功空输出。
    if (
      result &&
      typeof result === 'object' &&
      result.success === undefined &&
      typeof result.error === 'string'
    ) {
      result = {
        ...result,
        success: false,
        status: result.status ?? ('failure' as ToolResult['status']),
        failureKind: result.failureKind ?? 'tool_error',
      };
    }
    if (result && typeof result === 'object' && result.success !== false) {
      const outputSchemaError = validateToolOutputShape(tool, result);
      if (outputSchemaError) {
        logger.warn(
          '工具出参不符合 outputSchema 声明（ToolManager fail-closed）',
          {
            toolName: tool.name,
            error: outputSchemaError,
          }
        );
        result = buildOutputSchemaFailureResult(
          tool.name,
          outputSchemaError,
          result
        );
      }
    }
    return result;
  } catch (error) {
    profileCheckpoint(`tool_execute_${name}_end`);
    throw error;
  }
}
