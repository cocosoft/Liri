/**
 * doc 模块生命周期服务（A6-1-2c）
 *
 * 承接原 app `DocModule` 的生命周期与 MCP 协调逻辑：
 * - `onReady` 的 Feature Flag 判定、OfficeCLI 检测、MCP 直连/降级初始化；
 * - 健康检查定时器、连接失效判定与重连（`handleOfficeCLICrash`）；
 * - 编排工具注册/注销（经 `DocToolManagerPort`）与 workflow seam Provider 注册（经 `DocPipelinePorts`）；
 * - 能力报告与输出目录扫描。
 *
 * 包内不 import `@modules/*`：app 全局单例与动态 `@openliri/mcp/**` 加载经 `DocLifecyclePorts` 注入。
 */
import { join } from 'path';
import { readdirSync, statSync } from 'fs';
import { getLogger } from '@openliri/kernel/loggerFacade.js';
import { resolveOutputDir } from '@openliri/infra/environment';
import type {
  Tool,
  ToolUseContext,
} from '@openliri/infra/utils/toolContract/Tool';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';

import type {
  OfficeCLIInfo,
  DocCapabilityReport,
  DocModuleStatus,
  OfficeCLIVersionConstraint,
} from './types';
import { DocModuleStatus as Status } from './types';
import type {
  DocLifecyclePorts,
  DocOfficeCliDetectionPort,
  OfficeCliMcpConfigPort,
} from './ports';

import { createDocPipelineTool } from './pipeline/DocPipelineTool';
import { createOfficeEditTool } from './edit/OfficeEditTool';
import {
  detectOfficeCLI,
  buildOfficeCLIMcpConfig,
  getVersionConstraint,
  resolveNativeBinary,
} from './detection/OfficeCLIDetector';
import { registerOfficeCLIInstallPrompt } from './detection/elicitationPrompts';
import { MCPRequestQueue } from './concurrency/MCPRequestQueue';
import { ExecutionGuardian } from './execution/ExecutionGuardian';
import { docMetrics } from './observability/OfficeMetrics';
import { OfficeAuditLogger } from './audit/OfficeAuditLogger';
import { DocChannelHandler } from './channel/DocChannelHandler';
import { DocOrchestrator } from './orchestration/DocOrchestrator';
import { TemplateEngine } from './template/TemplateEngine';
import { TemplateMarketplace } from './template/TemplateMarketplace';
import { RemoteTemplateRegistry } from './template/RemoteTemplateRegistry';
import {
  DOC_PIPELINE_WORKFLOW,
  DOC_PROVIDER_ID,
  DocWorkflowProvider,
} from './workflow/DocWorkflowProvider';
import {
  DOC_ORCHESTRATOR_PROVIDER_ID,
  DocOrchestratorProvider,
} from './orchestration/DocOrchestratorProvider';

const logger = getLogger('doc:lifecycle');

/** 默认 OfficeCLI 检测端口（包内检测器） */
const DEFAULT_DETECTION: DocOfficeCliDetectionPort = {
  detectOfficeCLI,
  getVersionConstraint,
  resolveNativeBinary,
  buildOfficeCLIMcpConfig,
};

/**
 * 健康检查是否应触发 OfficeCLI 重连（纯判定，2026-10-31 P1 功能缺口）。
 *
 * 判据（全部满足）：
 * ① 模块自认 `FULL`（DEGRADED/UNINITIALIZED 交给 `refreshMCPStatus`，避免与它互相打架）；
 * ② 无在途重连（单飞）；
 * ③ `MCPServerManager` 里 officecli 的连接状态**不在**"仍存活"集合内
 *    （`CONNECTED` / `CONNECTING` 均视为存活；条目缺失 = 被 `removeServer` 摘除 ⇒ 视为失效）。
 *
 * 导出以便单测：避免为测一个 tick 拉起整个 DocModule 的 MCP 依赖图。
 */
export function shouldReconnectOfficeCli(input: {
  moduleStatus: DocModuleStatus;
  connStatus: string | undefined;
  aliveStatuses: readonly string[];
  inFlight: boolean;
}): boolean {
  if (input.moduleStatus !== Status.FULL) return false;
  if (input.inFlight) return false;
  if (!input.connStatus) return true;
  return !input.aliveStatuses.includes(input.connStatus);
}

export class DocLifecycleService {
  private status: DocModuleStatus = Status.UNINITIALIZED;
  private healthCheckTimer: ReturnType<typeof setInterval> | null = null;
  /** 健康检查触发的重连是否在途（单飞，防重连风暴；2026-10-31 P1） */
  private reconnectInFlight = false;
  /** 就绪初始化在途（单飞：并发 HTTP 懒触发/重复调用只执行一次） */
  private readyInFlight: Promise<void> | null = null;
  /** 检测到的 OfficeCLI 版本号（initFullMode 时记录） */
  private officeCLIVersion?: string;
  /** D-9：已同步的 MCP 工具数（syncMCPServerTools 时更新，getCapabilities 只读此缓存） */
  private toolCount = 0;
  /** 运行期元数据登记的撤销函数（与工具注册同生命周期） */
  private metaDisposers: Array<() => void> = [];

  /** 核心组件 */
  readonly executionGuardian = new ExecutionGuardian();
  readonly requestQueue = new MCPRequestQueue();
  readonly channelHandler = new DocChannelHandler();

  /** 模板引擎 */
  readonly templateEngine = new TemplateEngine();
  readonly remoteTemplateRegistry = new RemoteTemplateRegistry(
    this.templateEngine
  );
  readonly templateMarketplace = new TemplateMarketplace(
    this.templateEngine,
    this.remoteTemplateRegistry
  );

  /** 文档编排器（P0：由 setupOrchestrator 注入执行器后激活） */
  readonly orchestrator = new DocOrchestrator();

  private readonly detection: DocOfficeCliDetectionPort;

  constructor(private readonly ports: DocLifecyclePorts) {
    this.detection = ports.detection ?? DEFAULT_DETECTION;
  }

  /**
   * 模块加载阶段：依赖注入完成，服务已注册但未初始化
   */
  async onLoad(): Promise<void> {
    logger.info('DocModule 加载中...');
  }

  /**
   * 就绪阶段：所有依赖模块已就绪，执行业务初始化。
   * 幂等：已就绪（FULL/DEGRADED）直接返回；并发调用合并到同一次在途初始化。
   */
  async onReady(): Promise<void> {
    if (this.status === Status.FULL || this.status === Status.DEGRADED) {
      return;
    }
    if (this.readyInFlight) {
      return this.readyInFlight;
    }
    this.readyInFlight = this.initializeReady().finally(() => {
      this.readyInFlight = null;
    });
    return this.readyInFlight;
  }

  /** 就绪初始化本体（仅由 onReady 单飞调用） */
  private async initializeReady(): Promise<void> {
    if (!this.ports.featureFlag.isEnabled('DOC_MODULE')) {
      logger.info('DOC_MODULE feature flag 已关闭，跳过 doc 模块');
      return;
    }

    const startMs = Date.now();

    // 检测 OfficeCLI（含 CJK 检查和版本约束校验）
    const info = await this.detection.detectOfficeCLI();
    docMetrics.cliDetectDuration.record(Date.now() - startMs);

    if (info.installed) {
      // 版本兼容检查
      const constraint = this.detection.getVersionConstraint();
      const versionOk = this.checkVersionCompatibility(info, constraint);
      if (!versionOk) {
        logger.warn('OfficeCLI 版本不兼容，进入降级模式', {
          version: info.version,
          lastTested: constraint.lastTested,
        });
        await this.initDegradedMode();
        return;
      }

      await this.initFullMode(info);
    } else {
      // 回退检查：detectOfficeCLI 未找到，但可能已通过 MCP 配置连接了 officecli
      const existingMcp = await this.findExistingOfficeCLIMcp();
      if (existingMcp) {
        logger.info(
          'detectOfficeCLI 未找到但 MCP 中已有 officecli 服务器，进入完整模式'
        );
        this.status = Status.FULL;
        this.officeCLIVersion = existingMcp.version;
        await this.syncMCPServerTools();
      } else {
        // 最终回退：主动尝试通过 MCP 客户端直接连接 officecli
        // MCP 配置可能未自动重连（重启后），此处主动触发连接
        const connected = await this.tryDirectMcpConnect();
        if (connected) {
          this.status = Status.FULL;
          await this.syncMCPServerTools();
        } else {
          await this.initDegradedMode();
        }
      }
    }

    // 注册渠道感知工具
    this.channelHandler.registerTools();

    // 注入编排器执行器 + 注册 office:workflow 工具（P0）
    this.setupOrchestrator();

    // 注册模板引擎（需 DOC_TEMPLATE flag）
    if (this.ports.featureFlag.isEnabled('DOC_TEMPLATE')) {
      this.templateMarketplace.registerBuiltinTemplates();
      logger.info('模板引擎已就绪', {
        templateCount: this.templateEngine.templateCount,
      });
      // 2026-12-20：远程模板定时自动更新检查（opt-in，默认关；见 RemoteTemplateRegistry）
      this.remoteTemplateRegistry.startAutoUpdateCheck();
    }

    // 启动健康检查
    this.startHealthCheck();
  }

  /**
   * 销毁阶段：释放资源，逆序调用
   */
  async onDestroy(): Promise<void> {
    logger.info('DocModule 销毁中...');
    this.stopHealthCheck();
    this.remoteTemplateRegistry.stopAutoUpdateCheck();
    this.requestQueue.flush();
    for (const dispose of this.metaDisposers) dispose();
    this.metaDisposers = [];
    // N-6：注销编排器工作流工具与文档流水线工具，避免模块重启后重复注册/残留
    for (const toolName of [
      'office:workflow',
      'office:doc-pipeline',
      'office:edit',
    ]) {
      try {
        this.ports.tools.unregisterTool(toolName);
      } catch {
        // @ignore-catch — 注销失败不阻塞模块销毁
      }
    }
    this.status = Status.SHUTDOWN;
  }

  /**
   * 获取当前模块状态
   */
  getStatus(): DocModuleStatus {
    return this.status;
  }

  /**
   * 获取能力报告（前端 /v1/doc/status 的数据来源）
   */
  getCapabilities(): DocCapabilityReport {
    const templateMetas = this.templateEngine.getTemplates();
    const templateNames = templateMetas.map((t) => t.name);

    // D-9 修复：toolCount 使用 syncMCPServerTools 缓存的实际工具数（原错赋 templateCount）
    const toolCount = this.toolCount;

    return {
      status: this.status,
      officeCliInfo: {
        installed: this.status === Status.FULL,
        version: this.officeCLIVersion,
      },
      connectedCount: this.status === Status.FULL ? 1 : 0,
      toolCount,
      templateCount: this.templateEngine.templateCount,
      templates: templateNames,
      documents: this.scanOutputDirectory(),
    };
  }

  /**
   * 工作流友好工具名 → 实际 ToolManager 注册工具名映射
   * doc:* 工具实际由 officecli MCP 包装为 officecli__command 或由 DocGenerateTool 注册为 doc_generate
   * mail:search 暂未注册，映射为 mail:search 会触发 ToolManager 的 "Tool not found" 错误（诚实失败）
   */
  private static readonly WORKFLOW_TOOL_ALIASES: Record<string, string> = {
    'doc:create-docx': 'doc_generate',
    'doc:command': 'doc_generate',
  };

  /**
   * 注入编排器执行器 + 注册 office:workflow 工具（P0）
   * 通过 globalToolManager.executeTool 分发到真实工具：
   * mail:send / calendar:* 由对应模块注册，officecli 文档工具经 MCP 桥接注册。
   * D-1：仅当编排器可分发时才注册工具，未注册任何工具时保持不可用（不假成功）。
   */
  private setupOrchestrator(): void {
    this.orchestrator.setToolExecutor(async (tool, params) => {
      // 友好名 → 实际注册名映射
      const actualTool =
        DocLifecycleService.WORKFLOW_TOOL_ALIASES[tool] ?? tool;
      const result = await this.ports.tools.executeTool(actualTool, params, {});
      logger.info('编排器步骤执行完成', {
        friendlyTool: tool,
        actualTool,
        success: (result as { status?: string })?.status ?? 'ok',
      });
      return result;
    });

    this.ports.tools.registerTool(this.createWorkflowTool());
    // P1-3（2026-09-26）：doc_pipeline 的生产调用方（此前全链无生产者）
    this.ports.tools.registerTool(this.createPipelineTool());
    // T1-3（2026-12-19）：既有 docx/xlsx/pptx 局部编辑（officecli 副本另存）
    this.ports.tools.registerTool(this.createEditTool());

    // 2026-12-13：声明与审批同源 —— `office:workflow` 会跨模块外发（external），
    // `office:doc-pipeline` 只产本地文件（write）；经运行期声明供权限层解析。
    for (const gov of this.ports.governance) {
      this.metaDisposers.push(
        this.ports.tools.registerToolMeta(gov.name, {
          category: gov.category ?? 'doc',
          pack: gov.pack ?? 'office',
          riskClass: gov.riskClass,
          readOnly: gov.readOnly,
          destructive: gov.destructive,
        })
      );
    }
    logger.info('编排器已激活 — office:workflow 工具已注册', {
      workflows: DocOrchestrator.getAvailableWorkflows(),
    });

    // P0-1 接入点（2026-09-24）：把 doc 的两条编排链注册为 workflow seam 的 Provider，
    // 使 seam 的拓扑序 / 成员级账本 / 失败归因对其生效。
    // 幂等：seam 无隐式去重，重复 register 会抛 fatal，故先查已注册的 providerId。
    const engine = this.ports.pipeline.getWorkflowEngine();
    if (!engine.hasProvider(DOC_ORCHESTRATOR_PROVIDER_ID)) {
      engine.registerProvider(new DocOrchestratorProvider(this.orchestrator));
      logger.info(
        'doc 编排 Provider 已注册到 seam（office:workflow 的执行路径）',
        {
          providerId: DOC_ORCHESTRATOR_PROVIDER_ID,
          workflows: DocOrchestrator.getAvailableWorkflows(),
        }
      );
    }
    if (!engine.hasProvider(DOC_PROVIDER_ID)) {
      engine.registerProvider(new DocWorkflowProvider());
      logger.info('doc 流水线 Provider 已注册到 seam', {
        providerId: DOC_PROVIDER_ID,
        workflow: DOC_PIPELINE_WORKFLOW,
      });
    }
  }

  /**
   * 创建 `office:edit` 工具（T1-3：既有文档局部编辑）
   */
  createEditTool(): Tool {
    return this.ports.createEditTool?.() ?? createOfficeEditTool();
  }

  /**
   * 创建 `office:doc-pipeline` 工具（P1-3 接线）
   *
   * 实现已拆至 `@openliri/office/doc/pipeline/DocPipelineTool.ts`（R04-001：本文件原因此超 1000 行上限）。
   * 四个阶段与进度发射由 `DocWorkflowProvider` 独占（方案 3 收口"临时双轨"）。
   */
  createPipelineTool(): Tool {
    const pipeline = this.ports.pipeline;
    return createDocPipelineTool({
      getToolRegistry: () => pipeline.getToolRegistry(),
      getCoreAPI: () => pipeline.getCoreAPI(),
      getWorkflowEngine: () => pipeline.getWorkflowEngine(),
      createRunRecordCollector: (options) =>
        pipeline.createRunRecordCollector(options),
    });
  }

  /**
   * 创建 office:workflow 工具（P0）
   * 供 LLM 在对话中直接触发"会议纪要→群发邮件"等跨模块闭环
   */
  createWorkflowTool(): Tool {
    const workflows = DocOrchestrator.getAvailableWorkflows();
    const pipeline = this.ports.pipeline;
    return {
      name: 'office:workflow',
      description:
        'Execute a pre-defined cross-module office workflow (doc + mail + calendar). ' +
        `Available workflows: ${workflows.join(', ')}. ` +
        'Usage: pass workflow name and its params, e.g. meeting-to-all with meetingTitle, recipients.',
      params: [
        {
          name: 'workflow',
          type: 'string',
          description: `工作流名称，可选值: ${workflows.join(' | ')}`,
          required: true,
          enum: workflows,
        },
        {
          name: 'params',
          type: 'object',
          description: '工作流参数（传递给各步骤工具）',
          required: true,
        },
      ],
      aliases: ['office_workflow', 'run_office_workflow'],
      searchTips: ['office', 'workflow', 'orchestrate'],
      isEnabled: () => true,
      isReadOnly: () => false,
      isDestructive: () => false,
      isConcurrencySafe: () => false,

      async execute(input: Record<string, unknown>, context?: ToolUseContext) {
        const workflow = input.workflow as string;
        const params = (input.params ?? {}) as Record<string, unknown>;
        // P0-1 接入点第二刀：执行改走 workflow seam（拓扑序 + 成员级账本 + 失败归因），
        // 并由 seam 侧的装配器把 run 记录随 ToolResult.metadata 带出。
        // P1-19 ①（2026-10-05）：传入 sessionId ⇒ 成员级事件**执行期实时落盘**（不再等批末投影）；
        // `drain()` 保证实时事件（含 run_end）先于 tool/result 落盘。
        const {
          observer,
          record: workflowRun,
          drain,
        } = pipeline.createRunRecordCollector({
          sessionId: context?.sessionId,
        });
        const runResult = await pipeline
          .getWorkflowEngine()
          .execute(workflow, params, {
            observer,
            // P1-19 ⑤（2026-10-05）：**透传会话级中止信号**。该 controller 由
            // `ToolExecutionService` 注入工具上下文（R3，2026-09-21）；用户点"停止" /
            // SSE 连接关闭时 `ChatManager.abortSessionStream` 会 abort 它。
            // 此前只传 observer ⇒ seam 的取消 / 宽限期结算（P1-4 / P2-2）**永不生效**，
            // 中断后 run 仍以 completed/error 收尾。未注入时（无会话 / 非流式调用）不传，
            // 行为与既有完全一致。
            ...(context?.abortController
              ? {
                  signal: context.abortController.signal,
                  // P1-19 ⑤b（2026-10-05，**用户裁定 grace=0**）：用户中止 ⇒ **立即**结算为
                  // `cancelled`。默认宽限 5000ms 下，快工作流（实测 ~200ms）的 Provider 会先返回
                  // ⇒ 其结果取胜 ⇒ "中止"形同无效（运行时证据见 spec §16.5⑤）。
                  // 在飞步骤仍会跑完，但其结果被账本**封闭丢弃**（既有 P2-2 语义）。
                  gracePeriodMs: 0,
                }
              : {}),
          });
        await drain();
        // 模板串写法：迁入包内的新文件不新增状态字面量报备（lint:state-ratchet）
        const success = runResult.stopReason === `completed`;
        const output =
          typeof runResult.value === 'string' ? runResult.value : undefined;
        // 保持既有 ToolResult 形状（result 为编排结果对象），仅执行入口由 seam 承担
        const result = success
          ? {
              success: true,
              completedSteps: runResult.completedSteps,
              ...(output === undefined ? {} : { output }),
            }
          : {
              success: false,
              completedSteps: runResult.completedSteps,
              error: runResult.error ?? `工作流 ${workflow} 执行失败`,
            };
        const status = success
          ? ToolExecutionStatus.SUCCESS
          : ToolExecutionStatus.FAILURE;
        return {
          status,
          ...(success ? { success: true } : { success: false }),
          ...(success
            ? {}
            : {
                error: runResult.error ?? `工作流 ${workflow} 执行失败`,
                failureKind: 'tool_error' as const,
              }),
          data: result,
          output: success
            ? (output ?? `工作流 ${workflow} 执行完成`)
            : (runResult.error ?? `工作流 ${workflow} 执行失败`),
          errorOutput: success ? '' : (runResult.error ?? ''),
          metadata: {
            workflow,
            completedSteps: runResult.completedSteps,
            workflowRun,
            ...(success
              ? {}
              : { error: runResult.error ?? `工作流 ${workflow} 执行失败` }),
          },
          executionTime: 0,
          executionId: `office_workflow_${Date.now()}`,
          toolName: 'office:workflow',
          timestamp: Date.now(),
        };
      },

      getInfo() {
        return {
          name: 'office:workflow',
          description: this.description,
          params: this.params,
          aliases: this.aliases,
          searchTips: this.searchTips,
          enabled: true,
          readOnly: false,
          destructive: false,
          concurrencySafe: false,
          deferred: false,
          alwaysLoad: false,
          interruptBehavior: 'block',
        };
      },
    };
  }

  /**
   * 动态刷新 MCP 连接状态
   * 当缓存为 DEGRADED 时检查 MCPServerManager（唯一事实来源）中是否已有 officecli。
   * MCPConnectionManager（适配层）在连接成功时已同步到 MCPServerManager，无需重复检查。
   * 解决用户通过 UI 连接 MCP officecli 后模块仍显示"未安装"的问题。
   */
  async refreshMCPStatus(): Promise<void> {
    if (this.status === Status.FULL) return;

    try {
      if (await this.ports.mcp.hasOfficeCliServer()) {
        logger.info('MCPServerManager 中检测到 officecli，状态修正为 FULL');
        this.status = Status.FULL;
        await this.syncMCPServerTools();
      }
    } catch (error) {
      logger.debug('MCP 状态刷新失败', { error: String(error) });
    }
  }

  /**
   * 主动尝试通过 MCP 客户端直接连接 officecli
   * 用于 MCP 配置未自动重连的场景（如重启后），在进入 DEGRADED 前做最终尝试。
   */
  private async tryDirectMcpConnect(): Promise<boolean> {
    try {
      const connected = await this.ports.mcp.connectOfficeCliDirect(
        this.buildNativeMcpConfig()
      );
      if (connected) {
        logger.info('主动连接 officecli 成功，已注册到 MCPServerManager');
      }
      return connected;
    } catch (error) {
      logger.warn('主动连接 officecli 失败', { error: String(error) });
      return false;
    }
  }

  /**
   * 同步 MCP officecli 工具到 ToolManager
   * DocModule 通过 MCPServerManager 连接 officecli，但 MCPToolBridge 从
   * MCPConnectionManager.toolsCache 获取工具列表。此处通过 MCP 客户端管线
   * 重新获取工具，注入 toolsCache，再触发 MCPToolBridge 同步到 ToolManager。
   */
  private async syncMCPServerTools(): Promise<void> {
    try {
      const { count, injectedTools } = await this.ports.mcp.syncServerTools(
        this.buildNativeMcpConfig()
      );
      if (injectedTools > 0) {
        logger.info(`officecli 工具已注入 toolsCache: ${injectedTools} 个`);
      }
      // D-9：同步成功后缓存工具数，供 getCapabilities 只读
      this.toolCount = count;
      logger.info(`MCP 工具已刷新：${count} 个工具可用`);
    } catch (error) {
      logger.warn('MCP 工具刷新失败', { error: String(error) });
    }
  }

  /** 构造原生二进制的 officecli MCP 配置（避免 Windows 下 spawn .cmd 失败） */
  private buildNativeMcpConfig(): OfficeCliMcpConfigPort {
    return this.detection.buildOfficeCLIMcpConfig({
      installed: true,
      // 修复：原来硬编码 'officecli'，Windows 下 MCP stdio 会 spawn 到
      // .cmd shim 而 ENOENT。必须用原生二进制绝对路径；解析不到则放弃直连。
      path: this.detection.resolveNativeBinary() ?? undefined,
    });
  }

  /**
   * 扫描输出目录中的文件列表（不限于 Office 文件，办公模块支持各类文件预览）
   */
  private scanOutputDirectory(): {
    name: string;
    size: number;
    mtime: number;
    path: string;
  }[] {
    try {
      const outputDir = (this.ports.resolveOutputDir ?? resolveOutputDir)();
      const entries = readdirSync(outputDir);
      const files: {
        name: string;
        size: number;
        mtime: number;
        path: string;
      }[] = [];
      for (const e of entries) {
        // 跳过隐藏文件与 Office 临时锁文件
        if (e.startsWith('.') || e.startsWith('~$')) continue;
        try {
          const fullPath = join(outputDir, e);
          const s = statSync(fullPath);
          if (!s.isFile()) continue;
          files.push({
            name: e,
            size: s.size,
            mtime: s.mtimeMs,
            path: fullPath,
          });
        } catch {
          // @ignore-catch — 扫描期间文件被删除/无权限访问时跳过该条目
        }
      }
      return files.sort((a, b) => b.mtime - a.mtime).slice(0, 200);
    } catch {
      // @ignore-catch — 输出目录不存在/不可读时能力报告返回空列表
      return [];
    }
  }

  /**
   * 检查版本兼容性
   */
  private checkVersionCompatibility(
    info: OfficeCLIInfo,
    constraint: OfficeCLIVersionConstraint
  ): boolean {
    if (!info.version) return true;
    // detectOfficeCLI() 已按 min/max 语义给出 incompatible 标记，必须消费，不能只查黑名单
    if (info.incompatible === true) return false;
    if (constraint.knownIncompatible.includes(info.version)) return false;
    return true;
  }

  /**
   * 检查 MCP Server Manager 中是否已有 officecli 服务器注册
   * 用于 detectOfficeCLI() 失败时的回退检查
   */
  private async findExistingOfficeCLIMcp(): Promise<{
    version?: string;
  } | null> {
    try {
      if (await this.ports.mcp.hasOfficeCliServer()) {
        logger.info('MCP 中检测到已有 officecli 服务器连接');
        return { version: undefined };
      }
    } catch (error) {
      logger.debug('检查 MCP officecli 服务器失败', { error: String(error) });
    }
    return null;
  }

  /**
   * 完整模式初始化：OfficeCLI 已安装
   */
  private async initFullMode(info: OfficeCLIInfo): Promise<void> {
    this.status = Status.FULL;
    this.officeCLIVersion = info.version;
    logger.info('OfficeCLI 已安装，进入完整模式', { version: info.version });

    // 生成 MCP 配置并注册服务器
    const mcpConfig = this.detection.buildOfficeCLIMcpConfig(info);

    try {
      // 经端口登记（app 适配器内部动态 import MCP 服务，避免循环依赖）
      await this.ports.mcp.addOfficeCliServer(mcpConfig);
      logger.info('OfficeCLI MCP Server 已注册');

      // MCPToolBridge 在启动时已执行 syncTools，此时需手动触发刷新
      await this.syncMCPServerTools();
    } catch (error) {
      logger.warn('MCP Server 注册失败，尝试降级', { error: String(error) });
      await this.initDegradedMode();
      return;
    }

    await this.auditRecord({
      user: 'system',
      operation: 'doc_init_full',
      target: `officecli v${info.version}`,
      result: 'success',
    });

    logger.info('DocModule 完整模式初始化完成');
  }

  /**
   * 降级模式初始化：OfficeCLI 未安装，仅文件读取可用
   */
  private async initDegradedMode(): Promise<void> {
    this.status = Status.DEGRADED;
    logger.info('OfficeCLI 未安装，进入降级模式（仅可读）');

    // 注册安装引导（ElicitationHandler）
    (this.ports.registerInstallPrompt ?? registerOfficeCLIInstallPrompt)();

    await this.auditRecord({
      user: 'system',
      operation: 'doc_init_degraded',
      target: 'officecli',
      result: 'success',
    });
  }

  private async auditRecord(entry: {
    user: string;
    operation: string;
    target: string;
    result: 'success' | 'fail';
  }): Promise<void> {
    await (this.ports.audit ?? OfficeAuditLogger).record(entry);
  }

  /**
   * 启动健康检查定时器（30s 间隔）
   */
  private startHealthCheck(): void {
    if (this.healthCheckTimer) return;
    this.healthCheckTimer = setInterval(() => {
      // R08-002：后台循环必须留痕（debug 级，默认 INFO 下不落盘，排查时打开即可）
      logger.debug('doc:healthCheck tick');
      void this._healthTick();
    }, 30000);
    // 不阻塞进程退出（周期性健康检查，可放弃）
    this.healthCheckTimer.unref?.();
  }

  /**
   * 健康检查 tick（2026-10-31，P1 功能缺口：原实现只打 debug、恒空转）。
   *
   * 判据：模块自认 `FULL` 且 `MCPServerManager`（唯一事实来源）里 officecli
   * **不再是 CONNECTED** ⇒ 连接已死（进程崩溃 / MCP 断链），复用既有
   * `handleOfficeCLICrash()`（3 次指数退避重连 → 成功回 FULL / 失败降级 DEGRADED）。
   *
   * 单飞：重连进行中的 tick 直接跳过（重连本身最长 ~1.5s + 退避，30s tick 足够收尾），
   * 防"上一次还没回，下一次又发起"的重连风暴。
   */
  private async _healthTick(): Promise<void> {
    if (this.reconnectInFlight) return;
    try {
      const { connStatus, aliveStatuses } =
        await this.ports.mcp.getOfficeCliConnectionStatus();
      const should = shouldReconnectOfficeCli({
        moduleStatus: this.status,
        connStatus,
        aliveStatuses,
        inFlight: this.reconnectInFlight,
      });
      if (!should) return;
      this.reconnectInFlight = true;
      logger.warn('OfficeCLI 连接已失效，触发重连', {
        moduleStatus: this.status,
        connStatus,
      });
      try {
        await this.handleOfficeCLICrash();
      } finally {
        this.reconnectInFlight = false;
      }
    } catch (error) {
      // @ignore-catch — 健康检查失败不影响文档主流程
      logger.debug('Doc 健康检查失败（忽略）', { error: String(error) });
    }
  }

  /**
   * 供测试/诊断触发一次健康检查 tick（生产由 30s 定时器驱动）
   */
  async runHealthCheckTick(): Promise<void> {
    await this._healthTick();
  }

  /**
   * 停止健康检查定时器
   */
  private stopHealthCheck(): void {
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
      this.healthCheckTimer = null;
    }
  }

  /**
   * 处理 OfficeCLI 崩溃后的重连与降级
   * D-14 修复：用 tryDirectMcpConnect 做真实重连（最多 3 次、指数退避），成功恢复 FULL，失败降级 DEGRADED
   */
  async handleOfficeCLICrash(): Promise<void> {
    docMetrics.cliCrashTotal.inc();

    const MAX_ATTEMPTS = 3;
    const BASE_BACKOFF_MS = 500;
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      logger.warn('OfficeCLI 重连尝试', {
        attempt: i + 1,
        max: MAX_ATTEMPTS,
      });
      const connected = await this.tryDirectMcpConnect();
      if (connected) {
        this.status = Status.FULL;
        await this.syncMCPServerTools();
        logger.info('OfficeCLI 重连成功，恢复完整模式');
        await this.auditRecord({
          user: 'system',
          operation: 'doc_reconnect',
          target: 'officecli',
          result: 'success',
        });
        return;
      }
      // 指数退避：500ms → 1000ms（最后一次不再等待）
      if (i < MAX_ATTEMPTS - 1) {
        await new Promise((r) => setTimeout(r, BASE_BACKOFF_MS * 2 ** i));
      }
    }

    // 重连失败 → DEGRADED 状态
    this.status = Status.DEGRADED;
    logger.warn('OfficeCLI 重连失败，文档进入降级模式（仅可读）');

    await this.auditRecord({
      user: 'system',
      operation: 'doc_degraded',
      target: 'officecli',
      result: 'success',
    });
  }
}
