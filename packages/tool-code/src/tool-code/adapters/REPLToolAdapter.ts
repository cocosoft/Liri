/**
 * REPL工具适配器
 */

import type {
  Tool,
  ToolInfo,
  ToolParam,
  ToolValidationResult,
  InterruptBehavior,
} from '@openliri/infra/utils/toolContract/Tool';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import type { ToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import { ToolTag } from '@openliri/infra/utils/toolContract/Tool';
import { REPLToolImpl } from '../repl/REPLToolImpl.js';
import type { REPLSession } from '../repl/types/index.js';
import { REPL_OUTPUT_JSON_SCHEMA } from './schemas.js';
// S6（2026-11-28）：隔离自证 —— 与 REPL 执行门控同源（写隔离是否真的生效）
import { isShellWriteIsolationEffective } from '@modules/sandbox';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:adapters:REPLToolAdapter');

/**
 * REPL工具适配器
 */
export class REPLToolAdapter implements Tool {
  /**
   * 工具名称
   */
  name = 'repl';

  /** PR-0：非 `BaseTool`（无 `getRiskClass()`）⇒ 显式声明风险（lint:tool-risk 规则 3） */
  readonly riskClass = 'shell' as const;

  /**
   * 工具描述
   */
  description = '交互式编程环境，支持多种编程语言';

  /**
   * 工具参数
   */
  params: ToolParam[] = [
    {
      name: 'action',
      type: 'string',
      description: '操作类型：start, execute, stop, languages',
      required: true,
      enum: ['start', 'execute', 'stop', 'languages'],
      example: 'execute',
    },
    {
      name: 'language',
      type: 'string',
      description: '编程语言',
      required: false,
      example: 'python',
    },
    {
      name: 'code',
      type: 'string',
      description: '要执行的代码',
      required: false,
      example: 'print("Hello, World!")',
    },
    {
      name: 'sessionId',
      type: 'string',
      description: '会话ID',
      required: false,
      example: 'session-123',
    },
  ];

  /**
   * 工具别名
   */
  aliases = ['interactive', 'console'];

  /**
   * 搜索提示
   */
  searchHint = '交互式编程环境';

  /**
   * 搜索提示数组
   */
  searchTips = ['python', 'javascript', 'typescript', 'bash', 'powershell'];

  /**
   * 是否启用
   */
  enabled = true;

  /**
   * 是否只读
   */
  readOnly = false;

  /**
   * 沙箱能力声明（2026-10-23）：REPL 的 `execute` 动作会**执行任意代码**
   * ⇒ 与 `bash` / `code_run` 同口径声明 `execution`。
   *
   * 影响（有意为之，更严格）：风险由 `write` 升为 `shell` —— 会话级「自动执行」
   * 与沙箱豁免都不覆盖它；命令类审批按 shell 档走。
   */
  sandboxLevel = 'execution' as const;

  /**
   * S6（2026-11-28）：隔离自证 —— REPL 子进程在 SG-1 已强制走平台写隔离
   *（`replSandboxSpawn`），此处复用同一能力判据；不生效 ⇒ 不自证（权限层弹卡）。
   */
  sandboxCoversAsk(): boolean {
    return isShellWriteIsolationEffective();
  }

  /**
   * 是否破坏性
   */
  destructive = false;

  /**
   * 是否并发安全
   */
  concurrencySafe = true;

  /**
   * 是否延迟加载
   */
  deferred = false;

  /**
   * 是否始终加载
   */
  alwaysLoad = false;

  /**
   * 检查工具是否启用
   */
  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * 检查工具是否只读
   */
  isReadOnly(): boolean {
    return this.readOnly;
  }

  /**
   * 检查工具是否并发安全
   */
  isConcurrencySafe(): boolean {
    return this.concurrencySafe;
  }

  /**
   * 中断行为
   */
  interruptBehavior(): InterruptBehavior {
    return 'block';
  }

  /**
   * 最大结果大小
   */
  maxResultSizeChars = 10000;

  /** U-03（2026-11-23）：模型可见出参结构（按 action 分支变化，见 `schemas.ts`） */
  outputJsonSchema = REPL_OUTPUT_JSON_SCHEMA;

  /**
   * REPL工具实例
   */
  private replTool: REPLToolImpl;

  /**
   * REPL会话映射
   */
  private sessions: Map<string, REPLSession> = new Map();

  /**
   * 构造函数
   */
  constructor() {
    this.replTool = new REPLToolImpl();
  }

  /**
   * 验证参数
   */
  validateParams(params: Record<string, unknown>): ToolValidationResult {
    if (!params.action) {
      return { result: false, message: 'Missing required parameter: action' };
    }

    if (params.action === 'start' && !params.language) {
      return {
        result: false,
        message: 'Missing required parameter: language for start action',
      };
    }

    if (params.action === 'execute' && (!params.code || !params.sessionId)) {
      return {
        result: false,
        message:
          'Missing required parameters: code and sessionId for execute action',
      };
    }

    if (params.action === 'stop' && !params.sessionId) {
      return {
        result: false,
        message: 'Missing required parameter: sessionId for stop action',
      };
    }

    return { result: true };
  }

  /**
   * 执行工具
   */
  async execute(
    params: Record<string, unknown>,
    context: ToolUseContext
  ): Promise<ToolResult> {
    try {
      const action = params.action as string;
      const language = params.language as string | undefined;
      const code = params.code as string | undefined;
      const sessionId = params.sessionId as string | undefined;

      switch (action) {
        case 'start':
          // P1-3（2026-12-05）：REPL 进程 cwd = 工具实际执行 cwd（安装版不再落到安装目录）
          const session = await this.replTool.startREPL(language!, {
            cwd: context.options?.cwd,
          });
          this.sessions.set(session.id, session);
          return {
            success: true,
            data: {
              sessionId: session.id,
              language: session.language,
            },
            output: `REPL session started for ${language}`,
          };

        case 'execute':
          const sessionToExecute = this.sessions.get(sessionId!);
          if (!sessionToExecute) {
            return {
              success: false,
              error: `Session not found: ${sessionId}`,
              output: `会话不存在: ${sessionId}`,
            };
          }
          const executionResult = await this.replTool.executeCode(
            sessionToExecute,
            code!
          );
          return {
            success: executionResult.success,
            data: executionResult,
            output: executionResult.success
              ? '代码执行成功'
              : `代码执行失败: ${executionResult.error}`,
          };

        case 'stop':
          const sessionToStop = this.sessions.get(sessionId!);
          if (!sessionToStop) {
            return {
              success: false,
              error: `Session not found: ${sessionId}`,
              output: `会话不存在: ${sessionId}`,
            };
          }
          await this.replTool.stopREPL(sessionToStop);
          this.sessions.delete(sessionId!);
          return {
            success: true,
            output: `REPL session stopped: ${sessionId}`,
          };

        case 'languages':
          const languages = this.replTool.getSupportedLanguages();
          return {
            success: true,
            data: { languages },
            output: `Supported languages: ${languages.join(', ')}`,
          };

        default:
          return {
            success: false,
            error: `Unknown action: ${action}`,
            output: `未知操作: ${action}`,
          };
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        output: `REPL tool failed: ${error}`,
      };
    }
  }

  /**
   * 获取工具信息
   */
  getInfo(): ToolInfo {
    return {
      name: this.name,
      description: this.description,
      params: this.params,
      aliases: this.aliases,
      searchTips: this.searchTips,
      searchHint: this.searchHint,
      enabled: this.enabled,
      readOnly: this.readOnly,
      destructive: this.destructive,
      concurrencySafe: this.concurrencySafe,
      // U-03（2026-10-19）：显式效果声明 —— 执行任意代码（可触达网络/外部系统）⇒ 非幂等、对外可见
      idempotent: false,
      sideEffect: 'external',
      deferred: this.deferred,
      alwaysLoad: this.alwaysLoad,
      interruptBehavior: this.interruptBehavior(),
      maxResultSizeChars: this.maxResultSizeChars,
      tags: [ToolTag.CODE],
      // U-03（2026-11-23）：出参结构进快照（懒加载未解包时模型也能看到）
      outputJsonSchema: this.outputJsonSchema,
    };
  }

  /**
   * 初始化工具
   */
  async initialize(): Promise<void> {
    // 初始化逻辑
  }

  /**
   * 清理工具
   */
  async cleanup(): Promise<void> {
    // 清理所有会话
    for (const session of this.sessions.values()) {
      await this.replTool.stopREPL(session);
    }
    this.sessions.clear();
  }
}
