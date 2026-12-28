/**
 * SessionAgentOps 工具查询/执行基类（P3-3 #1824/#1828 自 sessionAgentOps.ts 抽出）
 */
import { getRequestPrincipal } from '@openliri/kernel/identity/requestScope.js';
import { resolveBareSessionWorkspace } from '@openliri/infra/environment';
import { handleError, AppError, ErrorCodes } from '@openliri/infra/error';
import {
  resolveSessionApprovalMode,
  type PermissionMode,
} from '@openliri/infra/permission';
import type {
  getConverterEngine,
  FileTypeDetector,
  ConversionResult,
  FileInfo,
  ConversionOptions,
  ToolVisibilityReport,
} from '@modules/tools';
import type {
  ToolInfo,
  ToolCallSpec,
  ToolResult,
  SessionInfo,
  SessionCreateParams,
  AgentProgress,
  ConvertFileParams,
} from './CoreAPI';
import {
  authorizeToolCall,
  getEffectivePermissionRole,
  getEffectivePermissionRoles,
  type ToolPermissionPort,
} from '@openliri/infra/permission';
import type { ToolManager } from '@modules/tools';
import {
  resolveWorkspaceStatus,
  mapToolExecutionResult,
} from './sessionAgentOpsSupport';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('runtime:api:CoreAPIImpl');

import type { SessionAgentOpsDeps } from './sessionAgentOpsSupport';

export class SessionAgentOpsToolsBase {
  constructor(protected readonly deps: SessionAgentOpsDeps) {}

  async listTools(): Promise<ToolInfo[]> {
    const registrations = this.deps.getToolManager().getTools();

    return registrations.map((reg) => ({
      name: reg.definition.name,
      description: reg.definition.description,
      parameters: reg.definition.parameters
        ? Object.fromEntries(
            reg.definition.parameters.map((p) => [
              p.name,
              {
                type: p.type,
                description: p.description,
                required: p.required,
              },
            ])
          )
        : {},
      enabled: reg.definition.enabled ?? true,
    }));
  }

  /**
   * P1（2026-10-16，方案 `dev_docs/20261016/工具可见性治理方案`）：**工具可见性报表**（只读）。
   *
   * 解释"某个工具为什么现在不可见"（归档 / 未登记类别 / 不在本任务白名单 / 未进生成物 /
   * 恒保留）；口径与 `filterToolsByTask` **逐条一致**（由 `toolVisibilityReport` 单实现，测试交叉钉死）。
   * 不参与任何执行路径 ⇒ **零行为变更**。
   *
   * ⚠️ 分层：实现体是 app 层的**纯函数** ⇒ 方法内动态导入（见文件顶部注释）。
   * `extraCategories` 来自 HTTP 查询串（字符串），故此处用 `isKnownToolCategory` **校验**：
   * 非合法类别一律丢弃并告警（不把任意字符串塞进白名单 ⇒ 报表不会谎报可见）。
   */
  async getToolVisibilityReport(query?: {
    taskType?: string;
    extraCategories?: readonly string[];
  }): Promise<ToolVisibilityReport[]> {
    const visibilityOps = await this.deps.getToolVisibilityOps();
    const raw = query?.extraCategories ?? [];
    const extraCategories = raw.filter((category) =>
      visibilityOps.isKnownToolCategory(category)
    );
    if (extraCategories.length !== raw.length) {
      logger.warn('getToolVisibilityReport() 丢弃了未知类别', {
        requested: raw,
        accepted: extraCategories,
      });
    }
    // C-3b T3（2026-10-18）：附带工具描述 —— 与模型侧 `getToolSchemas()` 同一描述源
    // （`Tool.getInfo().description`，经 `resolveToolParam` 解析）；采集失败不阻断报表。
    const descriptions = new Map<string, string>();
    // 2026-12-02：同时采集**本进程已注册**的工具名（与生成物口径分离）——设置页据此
    // 标注"当前未加载"（如 mcp_tool 在 MCP 未连接时只有名字、没有实例）。
    const loadedNames = new Set<string>();
    try {
      for (const tool of this.deps.getToolManager().getAllTools()) {
        const info = tool.getInfo();
        if (info?.name) loadedNames.add(info.name);
        if (
          info?.name &&
          typeof info.description === 'string' &&
          info.description.trim() !== ''
        ) {
          descriptions.set(info.name, info.description);
        }
      }
    } catch (err) {
      logger.warn('getToolVisibilityReport() 工具描述采集失败（报表仍返回）', {
        error: String(err),
      });
    }
    return visibilityOps.attachToolDescriptions(
      visibilityOps.resolveToolVisibilityReport({
        taskType: query?.taskType,
        extraCategories,
        // P2：报表与覆写**同源**（同一份 `settings.tools` 既驱动判定也驱动展示）；
        // 归一化由 `readToolVisibilityOverrides` 单实现承担（含未知名 / 非法值 / mandatory 的 off）。
        overrides: visibilityOps.readToolVisibilityOverrides(),
        // C2（2026-11-21）：报表与真实下发面同源 —— 设置页切到 minimal/full 后，
        // 报表的"可见/隐藏"必须跟着变（否则用户看到的是标准档的解释）。
        surface: visibilityOps.readToolSurfaceProfile(),
        // 2026-12-02：运行期实况（采集失败 ⇒ 不传，报表不声称"已/未加载"）
        ...(loadedNames.size > 0 ? { runtimeLoaded: loadedNames } : {}),
      }),
      descriptions
    );
  }

  async getTool(name: string): Promise<ToolInfo | undefined> {
    const reg = this.deps.getToolManager().getTool(name);
    if (!reg) {
      return undefined;
    }

    return {
      name: reg.definition.name,
      description: reg.definition.description,
      parameters: reg.definition.parameters
        ? Object.fromEntries(
            reg.definition.parameters.map((p) => [
              p.name,
              {
                type: p.type,
                description: p.description,
                required: p.required,
              },
            ])
          )
        : {},
      enabled: reg.definition.enabled ?? true,
    };
  }

  /**
   * 执行工具（自 `CoreAPIImpl` 纯搬迁，C3-S1）
   */
  async executeTool(
    sessionId: string,
    toolCall: ToolCallSpec
  ): Promise<ToolResult> {
    const startTime = Date.now();
    logger.info('CoreAPIImpl.executeTool() 入口', {
      toolName: toolCall.name,
      sessionId,
      hasArgs: !!toolCall.arguments,
    });

    try {
      // ── P1（2026-11-03）：HTTP/CoreAPI 路径的**权限门** ──
      // 此前本路径直呼 `ToolManager.executeTool`，不经过任何规则/审批（方案 §2 B2）。
      // 现与 Agent 主链共用**唯一授权入口** `authorizeToolCall`：
      // · 无权限管理器 ⇒ **fail-closed**（不执行，也不伪造审批通道）；
      // · `ask` ⇒ 审批卡已由权限层提交，本次**不执行**，如实回传「等待批准」；
      // · `deny` ⇒ 拒绝，附结构化依据（LRO-07 口径）。
      const permissionManager = this.deps.getPermissionManager?.();
      if (!permissionManager) {
        logger.warn(
          'CoreAPIImpl.executeTool(): 权限管理器未注入 ⇒ fail-closed 拒绝执行',
          { toolName: toolCall.name, sessionId }
        );
        return {
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          success: false,
          data: null,
          result: null,
          error:
            '权限检查不可用（权限管理器未注入）：本次调用未执行。' +
            '请先初始化权限子系统后重试。',
          // 2026-12-02（治理复核）：未执行必须有明确归因；权限子系统缺失属环境不可用。
          failureKind: 'env_unavailable',
          executionTime: Date.now() - startTime,
        };
      }

      // F3（2026-11-22）：解析**已注册工具对象**（`getInner().getTool` 内含别名解析）——
      // 授权层据此按声明式派生风险，并以真名匹配 `tool_rules`（此前只传字符串名 ⇒
      // 别名调用绕过按真名配置的 deny / ask，风险退回名字启发式）。
      const registeredTool = this.deps
        .getToolManager()
        .getInner()
        .getTool(toolCall.name);
      // 2026-12-02（治理复核）：**先校验必填参数，再授权**。
      // 缺参调用注定失败（`ToolManager.executeTool` 随后会拒绝）⇒ 不应先向用户发审批卡。
      // 真机实测：`bash {}` 经本入口会留下「待批准」卡，批准后仍因缺参失败（审批噪音）。
      const inputFailure = this.deps
        .getToolManager()
        .getInner()
        .validateToolInput(toolCall.name, toolCall.arguments);
      if (inputFailure) {
        logger.warn(
          'CoreAPIImpl.executeTool(): 缺少必填参数 ⇒ 不进入审批/执行',
          {
            toolName: toolCall.name,
            sessionId,
          }
        );
        return {
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          success: false,
          data: null,
          result: null,
          error: inputFailure.error ?? '缺少必填参数，本次调用未执行',
          failureKind: inputFailure.failureKind ?? 'tool_error',
          executionTime: Date.now() - startTime,
        };
      }
      // 2026-12-13：授权口径与聊天主链**同源**（`resolveSessionApprovalMode`，单一判定）。
      // 此前本入口既没有 `approvalMode`（本地会话缺省的 `auto-local` 永不生效），也没有把
      // **实际写盘基准**纳入边界 ⇒ 同一会话在聊天链与 HTTP 直调链上两种结果
      //（真机 `session_mxllit2mf23deaa552` 排查结论）。
      const session = this.deps.getSessionManager().getSession(sessionId);
      const metadata = session?.metadata as Record<string, unknown> | undefined;
      const approvalMode = resolveSessionApprovalMode({
        declared: metadata?.approvalMode,
        sessionType: (session as { type?: unknown } | undefined)?.type,
        metaSessionType: metadata?.sessionType,
      });
      // 2026-12-13（用户裁定）：相对路径基准与聊天主链**一致** —— 会话工作区优先，
      // 裸会话按 `resolveBareSessionWorkspace` 回落（开发版=项目根，编译版=会话目录），
      // 不再落到 `resolveOutputDir()`（此前同一会话：聊天写到工作区、HTTP 直调写到 output 目录）。
      // 授权边界与实际写盘基准（下面的 `options.cwd`）同源。
      const declaredRoots = resolveWorkspaceStatus(metadata).roots;
      const executionCwd =
        declaredRoots[0] ?? resolveBareSessionWorkspace(sessionId);
      const workspaceRoots =
        declaredRoots.length > 0 ? declaredRoots : [executionCwd];
      const authorization = await authorizeToolCall(
        permissionManager as ToolPermissionPort,
        {
          toolName: registeredTool?.name ?? toolCall.name,
          args: (toolCall.arguments as Record<string, unknown>) ?? {},
          // 多租户 P0（2026-11-03 收敛）：角色显式取自请求作用域，无作用域 ⇒ 无角色
          context: {
            sessionId,
            ...(registeredTool ? { tool: registeredTool } : {}),
            // 2026-11-11：身份位与聊天主链同源（本地=admin；用户级 RBAC 依赖 userId）
            userId: getRequestPrincipal().userId,
            userRole: getEffectivePermissionRole() ?? undefined,
            // P2-6（2026-11-11）：RBAC 按角色并集判定（多角色用户全部绑定生效）
            userRoles: getEffectivePermissionRoles(),
            // 会话级审批模式（与聊天链同一函数：本地会话缺省 auto-local，渠道/无人值守 ask）
            approvalMode,
            workspacePath: workspaceRoots[0],
            workspaceRoots,
          },
        }
      );
      if (!authorization.allowed) {
        if (authorization.kind === 'ask') {
          logger.warn('CoreAPIImpl.executeTool(): 需要审批 ⇒ 本次不执行', {
            toolName: toolCall.name,
            sessionId,
            submittedToInbox: authorization.submittedToInbox,
            inboxItemId: authorization.inboxItemId,
          });
          return {
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            // 2026-12-02（治理复核）：未执行 ⇒ 显式 success=false（此前缺该字段，
            // 消费方按 `error` 猜测；与成功/异常路径的 DTO 口径保持一致）。
            success: false,
            data: null,
            result: {
              pendingApproval: true,
              ...(authorization.inboxItemId
                ? { inboxItemId: authorization.inboxItemId }
                : {}),
              ...(authorization.submittedToInbox
                ? {}
                : { approvalChannelDown: true }),
            },
            error:
              `工具「${toolCall.name}」需要用户批准，本次调用未执行：${authorization.reason}` +
              (authorization.submittedToInbox
                ? '（审批卡已提交，批准后请重新发起调用）'
                : '（审批通道不可用，本次调用未排队）'),
            // F28（2026-11-22）：机器可读拦截码
            metadata: { reason: 'permission_ask' },
            executionTime: Date.now() - startTime,
          };
        }
        logger.warn('CoreAPIImpl.executeTool(): 权限拒绝 ⇒ 本次不执行', {
          toolName: toolCall.name,
          sessionId,
          reason: authorization.reason,
        });
        return {
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          success: false,
          data: null,
          result: authorization.denyInfo
            ? { permissionDeny: authorization.denyInfo }
            : null,
          error: `Permission denied: ${authorization.reason}`,
          metadata: { reason: 'permission_denied' },
          // 2026-12-02（治理复核）：拒绝是失败，必须有机器可读归因（INV-EC-O2）。
          failureKind: 'permission_denied',
          executionTime: Date.now() - startTime,
        };
      }

      const rawResult = await this.deps
        .getToolManager()
        .executeTool(
          toolCall.name,
          toolCall.arguments as Record<string, unknown>,
          {
            sessionId,
            policyContext: { permissionAuthorized: true },
            // 与授权边界同源：工具相对路径基准 = 会话工作区（裸会话按运行形态回落）
            options: { cwd: executionCwd },
          }
        );
      const response = mapToolExecutionResult(
        toolCall,
        rawResult,
        Date.now() - startTime
      );
      logger.info('CoreAPIImpl.executeTool() 出口', {
        toolName: toolCall.name,
        success: response.success,
        hasData: !!response.data,
        error: response.error,
        executionTime: response.executionTime,
      });
      return response;
    } catch (error) {
      const errorResponse = {
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        success: false,
        data: null,
        result: null,
        error: error instanceof Error ? error.message : String(error),
        executionTime: Date.now() - startTime,
      };
      handleError(error, {
        module: 'runtime:api',
        action: 'executeTool执行异常',
        context: {
          toolName: toolCall.name,
          executionTime: errorResponse.executionTime,
        },
      });
      return errorResponse;
    }
  }
}
