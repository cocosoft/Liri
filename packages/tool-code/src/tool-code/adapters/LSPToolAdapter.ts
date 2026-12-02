/**
 * LSP工具适配器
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
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { LSPToolImpl } from '../lsp/LSPToolImpl.js';
import { LSP_OUTPUT_JSON_SCHEMA } from './schemas.js';
import {
  Position,
  CompletionItem,
  Location,
  Diagnostic,
} from '../lsp/types/index.js';
import { SymbolSearch } from '../lsp/SymbolSearch.js';
import type { SymbolInfo, SymbolSearchResult } from '../lsp/SymbolSearch.js';
import { ReferenceFinder } from '../lsp/ReferenceFinder.js';
import type { ReferenceResult } from '../lsp/ReferenceFinder.js';
import { HoverProvider } from '../lsp/HoverProvider.js';
import type { HoverResult } from '../lsp/HoverProvider.js';
import { CallHierarchy } from '../lsp/CallHierarchy.js';
import type {
  CallHierarchyItem,
  CallHierarchyNode,
} from '../lsp/CallHierarchy.js';
import { SymbolContext as SymbolContextProvider } from '../lsp/SymbolContext.js';
import type { SymbolContextResult } from '../lsp/SymbolContext.js';
import { lspEnvHint } from './lspEnvHint.js';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:adapters:LSPToolAdapter');

/**
 * LSP工具适配器
 */
export class LSPToolAdapter implements Tool {
  /**
   * 工具名称
   */
  name = 'lsp';

  /** PR-0：非 `BaseTool`（无 `getRiskClass()`）⇒ 显式声明风险（lint:tool-risk 规则 3） */
  readonly riskClass = 'write' as const;

  /**
   * 工具描述
   */
  description =
    'Language Server Protocol 工具，提供代码智能提示/定义跳转/引用/诊断/格式化/重命名等能力。' +
    '当目标文件在磁盘上时（绝大多数情况），必须优先使用 file_path 而非 document —— ' +
    '避免模型背诵数千行源码导致 output token 爆炸、JSON 截断与上下文溢出。';

  /**
   * 工具参数
   */
  params: ToolParam[] = [
    {
      name: 'action',
      type: 'string',
      description:
        '操作类型：completions, definition, references, diagnostics, format, hover, rename, codeAction, implementation, typeDefinition',
      required: true,
      enum: [
        'completions',
        'definition',
        'references',
        'diagnostics',
        'format',
        'hover',
        'rename',
        'codeAction',
        'implementation',
        'typeDefinition',
        'workspaceSymbol',
        'documentSymbol',
        'callHierarchy',
        'symbolContext',
      ],
      example: 'completions',
    },
    {
      name: 'file_path',
      type: 'string',
      description:
        '本地源代码文件路径（强烈推荐）。工具直接从磁盘读取文件内容 —— 0 输出 token，' +
        '不截断，不占上下文窗口。大多数场景必须使用此项。',
      required: false,
      example: 'packages/tool-office/src/tool-office/DocGenerateTool.ts',
    },
    {
      name: 'document',
      type: 'string',
      description:
        '源代码内容本身。仅用于 snippet 级别的小代码段（file_path 不存在时才使用此项）。' +
        '严禁为磁盘上已有文件背诵全文到此处 — 会导致 token 爆炸。',
      required: false,
      example: 'function hello() { console.log("Hello"); }',
    },
    {
      name: 'language',
      type: 'string',
      description: '编程语言',
      required: true,
      enum: [
        'typescript',
        'javascript',
        'python',
        'java',
        'csharp',
        'cpp',
        'go',
        'rust',
      ],
      example: 'typescript',
    },
    {
      name: 'position',
      type: 'object',
      description: '光标位置 {line, character}',
      required: false,
      example: { line: 0, character: 10 },
    },
    {
      name: 'newName',
      type: 'string',
      description: '新名称（用于rename操作）',
      required: false,
      example: 'newFunctionName',
    },
  ];

  /**
   * 工具别名
   */
  aliases = ['language-server', 'code-intelligence'];

  /**
   * 搜索提示
   */
  searchHint = '代码智能提示和分析';

  /**
   * 搜索提示数组
   */
  searchTips = [
    'code completion',
    'definition',
    'references',
    'diagnostics',
    'format',
  ];

  /**
   * 是否启用
   */
  enabled = true;

  /**
   * 是否只读
   */
  readOnly = false;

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
  outputJsonSchema = LSP_OUTPUT_JSON_SCHEMA;

  /**
   * LSP工具实例
   */
  private lspTool: LSPToolImpl;
  private symbolSearch: SymbolSearch;
  private referenceFinder: ReferenceFinder;
  private hoverProvider: HoverProvider;
  private callHierarchy: CallHierarchy;
  private symbolContextProvider: SymbolContextProvider;

  /**
   * 构造函数
   */
  constructor() {
    this.lspTool = new LSPToolImpl();
    this.symbolSearch = new SymbolSearch(this.lspTool);
    this.referenceFinder = new ReferenceFinder(this.lspTool);
    this.hoverProvider = new HoverProvider(this.lspTool);
    this.callHierarchy = new CallHierarchy(this.lspTool);
    this.symbolContextProvider = new SymbolContextProvider();
  }

  /**
   * 验证参数
   */
  validateParams(params: Record<string, unknown>): ToolValidationResult {
    if (!params.action) {
      return { result: false, message: 'Missing required parameter: action' };
    }

    // 文档内容：file_path（推荐，0 token）或 document（小 snippet）二选一
    const hasDoc =
      typeof params.document === 'string' && params.document.trim().length > 0;
    const hasFile =
      typeof params.file_path === 'string' &&
      params.file_path.trim().length > 0;
    if (!hasDoc && !hasFile) {
      return {
        result: false,
        message:
          'Missing required parameter: file_path (preferred for files on disk) or document (for small snippets only). Do NOT recite full source code into document — causes output token explosion.',
      };
    }

    if (!params.language) {
      return { result: false, message: 'Missing required parameter: language' };
    }

    const positionActions = [
      'completions',
      'definition',
      'references',
      'hover',
      'implementation',
      'typeDefinition',
      'callHierarchy',
    ];
    if (positionActions.includes(params.action as string) && !params.position) {
      return {
        result: false,
        message: 'Missing required parameter: position for this action',
      };
    }

    if (params.action === 'rename' && !params.newName) {
      return {
        result: false,
        message: 'Missing required parameter: newName for rename action',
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
      // 启动LSP服务器
      await this.lspTool.startServer();

      const action = params.action as string;
      const language = params.language as string;
      const position = params.position as Position | undefined;
      const newName = params.newName as string;

      // ========== 文档内容来源归一化 ==========
      // 1. file_path（推荐）：磁盘直接读，0 输出 token，不占上下文
      // 2. document：小 snippet 兼容
      const filePathRaw = params.file_path as string | undefined;
      const documentRaw = params.document as string | undefined;
      let effectiveDocument: string;
      if (filePathRaw && filePathRaw.trim().length > 0) {
        const abs = resolve(filePathRaw.trim());
        if (!existsSync(abs)) {
          return {
            success: false,
            output:
              `file_path 指向的文件不存在：${abs}\n` +
              `请确认路径无误，或改用 document 参数传入小片段源码。`,
          } as ToolResult;
        }
        effectiveDocument = readFileSync(abs, 'utf-8');
        logger.info('LSPToolAdapter: file_path 读取成功', {
          path: abs,
          bytes: Buffer.byteLength(effectiveDocument, 'utf-8'),
          action,
        });
      } else {
        // document 作为 fallback（小 snippet 用例）。
        // 注意：不做 trim，保持与未改前的行为一致（LSP 诊断/格式化依赖精确行号与换行符）。
        effectiveDocument = documentRaw ?? '';
      }
      const defaultUri =
        filePathRaw && filePathRaw.trim().length > 0
          ? `file://${resolve(filePathRaw.trim())}`
          : `file://${language}_snippet`;

      // P3-2（复杂度清理）：action 分派整体外移为 `dispatchLspAction`（**逐字搬迁**）
      const dispatched = await this.dispatchLspAction({
        action,
        params,
        document: effectiveDocument,
        defaultUri,
        position,
        newName,
        filePathRaw,
      });
      if (dispatched.kind === 'unknown-action') {
        return {
          success: false,
          error: `Unknown action: ${action}`,
          output: `未知操作: ${action}`,
        };
      }

      return {
        success: true,
        data: dispatched.result,
        output: `LSP ${action} completed successfully`,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 2026-12-02（B1 / INV-EC-A4）：缺 language server 时给出可照抄的安装/检查命令；
      // 其它错误原样返回（不猜、不掩盖）。
      const hint = lspEnvHint(
        message,
        typeof params.language === 'string' ? params.language : undefined
      );
      return {
        success: false,
        error: `${message}${hint}`,
        output: `LSP tool failed: ${message}${hint}`,
      };
    } finally {
      // 停止LSP服务器
      await this.lspTool.stopServer();
    }
  }

  /**
   * P3-2（复杂度清理）：**action 分派**（从 `execute` 逐字外移）。
   *
   * 每个 action 的调用目标、入参与参数回落链（`query → symbol`、`line/character → position → 0`、
   * `file_path → filePath → ''`）均未变；未知 action 由调用方转成双文案失败结果。
   */
  private async dispatchLspAction(args: {
    action: string;
    params: Record<string, unknown>;
    document: string;
    defaultUri: string;
    position: Position | undefined;
    newName: string;
    filePathRaw: string | undefined;
  }): Promise<{ kind: 'ok'; result: unknown } | { kind: 'unknown-action' }> {
    const {
      action,
      params,
      document: effectiveDocument,
      defaultUri,
      position,
      newName,
      filePathRaw,
    } = args;

    switch (action) {
      case 'completions':
        return {
          kind: 'ok',
          result: await this.lspTool.getCompletions(
            effectiveDocument,
            position as Position
          ),
        };
      case 'definition':
        return {
          kind: 'ok',
          result: await this.lspTool.getDefinition(
            effectiveDocument,
            position as Position
          ),
        };
      case 'references':
        return {
          kind: 'ok',
          result: await this.lspTool.getReferences(
            effectiveDocument,
            position as Position
          ),
        };
      case 'diagnostics':
        return {
          kind: 'ok',
          result: await this.lspTool.getDiagnostics(effectiveDocument),
        };
      case 'format':
        return {
          kind: 'ok',
          result: await this.lspTool.formatDocument(effectiveDocument),
        };
      case 'hover':
        return {
          kind: 'ok',
          result: await this.lspTool.getHover(
            effectiveDocument,
            position as Position
          ),
        };
      case 'rename':
        return {
          kind: 'ok',
          result: await this.lspTool.renameSymbol(
            effectiveDocument,
            position as Position,
            newName
          ),
        };
      case 'codeAction':
        return {
          kind: 'ok',
          result: await this.lspTool.getCodeActions(
            effectiveDocument,
            position as Position
          ),
        };
      case 'implementation':
        return {
          kind: 'ok',
          result: await this.lspTool.getImplementation(
            effectiveDocument,
            position as Position
          ),
        };
      case 'typeDefinition':
        return {
          kind: 'ok',
          result: await this.lspTool.getTypeDefinition(
            effectiveDocument,
            position as Position
          ),
        };
      case 'workspaceSymbol': {
        const query =
          (params.query as string) || (params.symbol as string) || '';
        return {
          kind: 'ok',
          result: await this.symbolSearch.searchWorkspaceSymbols(query),
        };
      }
      case 'documentSymbol':
        return {
          kind: 'ok',
          result: await this.symbolSearch.getDocumentSymbols(
            (params.uri as string) || defaultUri
          ),
        };
      case 'callHierarchy': {
        const p = position as Record<string, unknown> | undefined;
        const uri = (params.uri as string) || defaultUri;
        const items = await this.callHierarchy.prepareCallHierarchy(
          uri,
          (params.line as number) ?? (p?.line as number) ?? 0,
          (params.character as number) ?? (p?.character as number) ?? 0
        );
        const result = await this.callHierarchy.buildCallHierarchy(
          uri,
          (params.line as number) ?? (p?.line as number) ?? 0,
          (params.character as number) ?? (p?.character as number) ?? 0
        );
        void items;
        return { kind: 'ok', result };
      }
      case 'symbolContext':
        return {
          kind: 'ok',
          result: await this.symbolContextProvider.getSymbolContext(
            effectiveDocument,
            (params.line as number) ??
              ((position as unknown as Record<string, unknown>)
                ?.line as number) ??
              0,
            (params.character as number) ??
              ((position as unknown as Record<string, unknown>)
                ?.character as number) ??
              0,
            (filePathRaw && resolve(filePathRaw.trim())) ||
              (params.filePath as string) ||
              ''
          ),
        };
      default:
        return { kind: 'unknown-action' };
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
      // U-03（2026-10-19）：显式效果声明 —— hover/definition 只读，但 rename/format 会改本地文件
      // ⇒ 非幂等、副作用限本机（与 `readOnly = false` 一致）
      idempotent: false,
      sideEffect: 'local',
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
    await this.lspTool.stopServer();
  }

  /**
   * 获取用户可见的工具名称
   */
  userFacingName(input?: Partial<any>): string {
    const action = (input?.action as string) || '';
    const language = (input?.language as string) || '';
    if (action && language) {
      return `LSP: ${action} (${language})`;
    }
    return this.name;
  }

  /**
   * 获取活动描述
   */
  getActivityDescription(input?: Partial<any>): string | null {
    const action = (input?.action as string) || '';
    const language = (input?.language as string) || '';
    if (action && language) {
      switch (action) {
        case 'completions':
          return `Getting code completions for ${language}`;
        case 'definition':
          return `Finding definition in ${language} code`;
        case 'references':
          return `Finding references in ${language} code`;
        case 'diagnostics':
          return `Getting diagnostics for ${language} code`;
        case 'format':
          return `Formatting ${language} code`;
        case 'workspaceSymbol':
          return `Searching workspace symbols`;
        case 'documentSymbol':
          return `Getting document symbols`;
        case 'callHierarchy':
          return `Building call hierarchy`;
        case 'symbolContext':
          return `Extracting symbol context`;
        default:
          return `Performing LSP action: ${action} on ${language} code`;
      }
    }
    return null;
  }

  /**
   * 获取工具使用摘要
   */
  getToolUseSummary(input?: Partial<any>): string | null {
    const action = (input?.action as string) || '';
    const language = (input?.language as string) || '';
    if (action && language) {
      switch (action) {
        case 'completions':
          return `Get code completions for ${language}`;
        case 'definition':
          return `Find definition in ${language} code`;
        case 'references':
          return `Find references in ${language} code`;
        case 'diagnostics':
          return `Get diagnostics for ${language} code`;
        case 'format':
          return `Format ${language} code`;
        default:
          return `Perform LSP action: ${action} on ${language} code`;
      }
    }
    return null;
  }
}
