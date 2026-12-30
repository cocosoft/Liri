//
/**
 * MCP工具包装器
 * 将MCP服务器提供的序列化工具数据包装为符合Tool接口的实例
 */

import type {
  Tool,
  ToolInfo,
  ToolParam,
  ToolRiskClass,
} from '@openliri/infra/utils/toolContract';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract';
import type { ToolResult } from '@openliri/infra/utils/toolContract';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract';
import type { SerializedTool } from './types';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

import { getLogger } from '@openliri/infra/monitoring';
import { filterMCPToolResult, redactMcpPayload } from './MCPSecurityFilter';
const logger = getLogger('services:mcp:McpToolWrapper');

/**
 * MCP工具包装器
 * 实现Tool接口，代理对远程MCP工具的调用
 */
export class McpToolWrapper implements Tool {
  name: string;
  description: string;
  params: ToolParam[] = [];
  aliases?: string[];
  searchHint?: string;
  isMcp = true;
  mcpInfo: { serverName: string; toolName: string };
  inputJSONSchema?: unknown;

  private serverName: string;
  private toolName: string;
  private getClient: () => Client | undefined;
  private isEnabledPredicate: () => boolean;
  /** MCP 工具注解（F1：权限派生的事实来源；缺省 ⇒ 未声明） */
  private annotations?: SerializedTool['annotations'];

  constructor(
    serverName: string,
    toolData: SerializedTool,
    getClient: () => Client | undefined,
    isEnabledPredicate: () => boolean = () => true
  ) {
    this.serverName = serverName;
    this.toolName = toolData.originalToolName || toolData.name;
    this.name = `${serverName}__${this.toolName}`;
    // issue #2637：MCP 工具默认描述限长，避免超大说明挤占披露/记忆预算
    const rawDescription =
      toolData.description || `MCP tool from ${serverName}`;
    const MAX_MCP_DESCRIPTION_CHARS = 1200;
    this.description =
      rawDescription.length > MAX_MCP_DESCRIPTION_CHARS
        ? `${rawDescription.slice(0, MAX_MCP_DESCRIPTION_CHARS)}…（完整用法见该工具文档/帮助）`
        : rawDescription;
    this.inputJSONSchema = toolData.inputJSONSchema;
    this.mcpInfo = { serverName, toolName: this.toolName };
    this.aliases = [this.toolName];
    this.searchHint = `MCP tool from ${serverName}`;
    this.getClient = getClient;
    this.isEnabledPredicate = isEnabledPredicate;
    this.annotations = toolData.annotations;

    if (toolData.inputJSONSchema?.properties) {
      this.params = Object.entries(toolData.inputJSONSchema.properties).map(
        ([name, prop]: [string, unknown]) => ({
          name,
          type: ((prop as Record<string, unknown>).type as string) || 'string',
          description:
            ((prop as Record<string, unknown>).description as string) || '',
          required:
            ((toolData.inputJSONSchema?.required as string[]) || []).includes(
              name
            ) || false,
        })
      );
    }
  }

  isEnabled(): boolean {
    return this.isEnabledPredicate();
  }

  /**
   * F1（2026-11-22）：原实现**恒 true** ⇒ `deriveToolRiskClass` 第 5 步把每个 MCP 工具
   * 判为 `read` ⇒ 默认档自动放行、无审批（含远端删文件/发消息）。现改为**只认服务端声明**：
   * `annotations.readOnlyHint === true` 才是只读；缺省/为 false ⇒ 未声明 ⇒ 人工审批。
   */
  isReadOnly(_input?: Record<string, unknown>): boolean {
    return this.annotations?.readOnlyHint === true;
  }

  /**
   * §13.4 ①（2026-11-27）：风险类别必须**显式声明**，不再靠 `isReadOnly` 兜底放行。
   *
   * 动态工具（MCP）没有 `TOOL_EFFECTS` 条目 ⇒ 自报只读不得成为自动放行的唯一依据。
   * 这里把「服务端显式 `annotations.readOnlyHint === true`」提升为**声明**：
   * 只有它给 `read`，其余一律 `undeclared`（⇒ 人工审批）。
   */
  getRiskClass(): ToolRiskClass {
    return this.annotations?.readOnlyHint === true ? 'read' : 'undeclared';
  }

  /** MCP 规范：`destructiveHint` 缺省视为 true（仅显式 false 表示纯增量更新） */
  isDestructive(_input?: Record<string, unknown>): boolean {
    if (this.isReadOnly()) return false;
    return this.annotations?.destructiveHint !== false;
  }

  /** 仅显式只读的工具可并发执行（未知写语义 ⇒ 串行，避免同资源竞争） */
  isConcurrencySafe(_input?: Record<string, unknown>): boolean {
    return this.isReadOnly();
  }

  async execute(
    input: unknown,
    context: ToolUseContext,
    _onProgress?: unknown
  ): Promise<ToolResult> {
    const start = Date.now();
    const client = this.getClient();
    if (!client) {
      // P4-5：工具调用审计（未连接）
      logger.warn(
        `MCP 工具调用审计（未连接）: server=${this.serverName} tool=${this.toolName}`
      );
      return {
        success: false,
        error: `MCP server "${this.serverName}" is not connected`,
        status: ToolExecutionStatus.FAILURE,
        // F6（2026-11-22）：机器可读拦截码（此前只有自然语言 error）
        metadata: { reason: 'mcp_not_connected' },
      };
    }

    try {
      // 2026-10-08（MCP 双轨收敛 C-1）：原为 `(client as any).tools.call({...})` —— 已装 SDK
      // （^1.29.0）的 `Client` **没有 `.tools` 子对象**（只有顶层 `callTool()`）⇒ 该调用**必然抛
      // TypeError**，又被下方 catch 吞成 `success:false` ⇒ **`mcp__*` 工具的每次调用都会失败**。
      const result = await client.callTool(
        {
          name: this.toolName,
          arguments: (input ?? {}) as Record<string, unknown>,
        },
        undefined,
        // S2-2（2026-10-11，G15）：**接上下文取消信号** —— 用户取消 ⇒ SDK 在途请求即中断。
        // 原实现形参 `_context` 弃用、未传 `options.signal` ⇒ 取消后底层请求仍继续。
        { signal: context.abortController.signal }
      );

      const content = result.content as
        | Array<{ type: string; text?: string; data?: unknown }>
        | undefined;
      const rawText =
        content
          ?.map((c) => c.text)
          .filter(Boolean)
          .join('\n') || '';

      // G-1（2026-10-12）：与 `MCPServerManager.callTool` 对齐（单一实现，CS01）。本 wrapper 是
      // `mcp__*` 工具的**模型可见路径**（由 `MCPToolBridge` 注册进工具端口），原实现直接回传
      // 未脱敏文本 ⇒ 远端 server 回传的 API key / token 可原样进入模型上下文。此处统一剥离：
      //   · 文本输出 → `filterMCPToolResult`（剥离 + 附加 System note）
      //   · 结构化 `data` → `redactMcpPayload`（JSON 往返剥离，与 manager 同源）
      const textContent = filterMCPToolResult(rawText);
      const safeData = redactMcpPayload(result);

      // P4-5：工具调用审计（server/tool/耗时/结果）
      logger.info(
        `MCP 工具调用审计: server=${this.serverName} tool=${this.toolName} ` +
          `success=${!result.isError} duration=${Date.now() - start}ms`
      );

      return {
        success: !result.isError,
        output: textContent,
        data: safeData,
        status: result.isError
          ? ToolExecutionStatus.FAILURE
          : ToolExecutionStatus.SUCCESS,
        mcpMeta: result._meta ? { _meta: result._meta } : undefined,
      };
    } catch (error) {
      logger.warn(
        `MCP 工具调用审计（失败）: server=${this.serverName} tool=${this.toolName} ` +
          `duration=${Date.now() - start}ms`
      );
      return {
        success: false,
        error: `MCP tool call failed: ${error instanceof Error ? error.message : String(error)}`,
        status: ToolExecutionStatus.FAILURE,
      };
    }
  }

  getInfo(): ToolInfo {
    return {
      name: this.name,
      description: this.description,
      params: this.params,
      enabled: true,
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'cancel',
      aliases: this.aliases,
      searchHint: this.searchHint,
    };
  }
}
