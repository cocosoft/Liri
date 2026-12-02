/**
 * LSP客户端
 */

import { LSPServer, LSPServerConfig } from './LSPServer.js';
import {
  ServerStatus,
  Position,
  Location,
  CompletionItem,
  TextEdit,
  Diagnostic,
} from './types/index.js';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('tools:lspClient');

/**
 * 单次 LSP 请求的超时（毫秒）。
 *
 * 缺失该超时 ⇒ 若服务器既不响应也不退出，`sendRequest` 返回的 Promise **永不 settle**
 * （`pendingRequests` 条目随之泄漏）⇒ 工具调用挂起。口径对齐 `@modules/lsp` 的 30s。
 */
export const LSP_REQUEST_TIMEOUT_MS = 30_000;

/** 挂起中的请求（含超时句柄，便于响应到达时清除） */
interface PendingRequest {
  resolve: (value: any) => void;
  reject: (error: any) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * LSP客户端
 */
export class LSPClient {
  private server: LSPServer;
  private requestId: number = 0;
  private pendingRequests: Map<number, PendingRequest> = new Map();
  private initialized: boolean = false;
  private readonly requestTimeoutMs: number;
  /** 原始配置（`initialize` 需要 `initializationOptions`；2026-12-02 B1） */
  private readonly config: LSPServerConfig;

  /**
   * 构造函数
   * @param requestTimeoutMs 单次请求超时（缺省 {@link LSP_REQUEST_TIMEOUT_MS}；测试可注入短值）
   */
  constructor(
    config: LSPServerConfig,
    requestTimeoutMs: number = LSP_REQUEST_TIMEOUT_MS
  ) {
    this.server = new LSPServer(config);
    this.config = config;
    this.requestTimeoutMs = requestTimeoutMs;
    this.setupMessageHandler();
  }

  /**
   * 启动客户端
   */
  async start(): Promise<void> {
    await this.server.start();
    await this.initialize();
  }

  /**
   * 停止客户端
   */
  async stop(): Promise<void> {
    await this.shutdown();
    await this.exit();
    await this.server.stop();
  }

  /**
   * 初始化
   */
  private async initialize(): Promise<void> {
    const result = await this.sendRequest('initialize', {
      processId: process.pid,
      rootUri: null,
      // 2026-12-02（B1）：按配置透传（ts 的 `typescript.tsdk` 依赖此项）
      ...(this.config.initializationOptions
        ? { initializationOptions: this.config.initializationOptions }
        : {}),
      capabilities: {
        textDocument: {
          completion: {
            dynamicRegistration: true,
          },
          definition: {
            dynamicRegistration: true,
          },
          references: {
            dynamicRegistration: true,
          },
          documentSymbol: {
            dynamicRegistration: true,
          },
          formatting: {
            dynamicRegistration: true,
          },
        },
      },
    });

    await this.sendNotification('initialized', {});
    this.initialized = true;
  }

  /**
   * 关闭
   */
  private async shutdown(): Promise<void> {
    if (this.initialized) {
      try {
        await this.sendRequest('shutdown', {});
      } catch {
        // @ignore-catch — 关闭握手**尽力而为**：服务器此刻可能已僵死，超时不应阻断
        // `stop()`/子进程回收（否则会掩盖工具原始结果/错误）。
      }
    }
  }

  /**
   * 退出
   */
  private async exit(): Promise<void> {
    if (this.initialized) {
      await this.sendNotification('exit', {});
    }
  }

  /**
   * 发送请求
   */
  async sendRequest(method: string, params: any): Promise<unknown> {
    const id = ++this.requestId;

    return new Promise((resolve, reject) => {
      // 超时兜底：服务器不响应/僵死时必须在有限时间内结算，否则调用**永久挂起**且
      // `pendingRequests` 条目泄漏（原实现无超时）。
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(
          new Error(
            `LSP request timed out after ${this.requestTimeoutMs}ms: ${method}`
          )
        );
      }, this.requestTimeoutMs);

      this.pendingRequests.set(id, { resolve, reject, timer });

      const message = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params,
      });

      this.server.send(message);
    });
  }

  /**
   * 发送通知
   */
  sendNotification(method: string, params: any): void {
    const message = JSON.stringify({
      jsonrpc: '2.0',
      method,
      params,
    });

    this.server.send(message);
  }

  /**
   * 设置消息处理器
   */
  private setupMessageHandler(): void {
    this.server.onMessage((message: string) => {
      try {
        const data = JSON.parse(message);

        if (data.id) {
          // 响应
          const request = this.pendingRequests.get(data.id);
          if (request) {
            clearTimeout(request.timer); // 响应到达 ⇒ 取消超时兜底
            if (data.error) {
              request.reject(new Error(data.error.message || 'Request failed'));
            } else {
              request.resolve(data.result);
            }
            this.pendingRequests.delete(data.id);
          }
        } else if (data.method) {
          // 通知
          this.handleNotification(data.method, data.params);
        }
      } catch (error) {
        void handleError(error, {
          module: 'tools:lsp',
          action: 'parseMessage',
        });
      }
    });
  }

  /**
   * 处理通知
   */
  private handleNotification(method: string, params: any): void {
    // 处理各种通知
    switch (method) {
      case 'textDocument/publishDiagnostics':
        // 处理诊断信息
        break;
      case 'window/showMessage':
        // 处理显示消息
        break;
      case 'window/showMessageRequest':
        // 处理消息请求
        break;
      case 'workspace/applyEdit':
        // 处理应用编辑
        break;
      default:
        // 其他通知
        break;
    }
  }

  /**
   * 获取代码补全
   */
  async getCompletions(
    document: string,
    position: Position
  ): Promise<CompletionItem[]> {
    const result = await this.sendRequest('textDocument/completion', {
      textDocument: {
        uri: 'file:///tmp/temp.ts',
      },
      position,
    });

    return (
      ((result as Record<string, unknown>)?.items as CompletionItem[]) || []
    );
  }

  /**
   * 获取代码定义
   */
  async getDefinition(
    document: string,
    position: Position
  ): Promise<Location[]> {
    const result = await this.sendRequest('textDocument/definition', {
      textDocument: {
        uri: 'file:///tmp/temp.ts',
      },
      position,
    });

    const r = result as Location | Location[];
    return Array.isArray(r) ? r : r ? [r] : [];
  }

  /**
   * 获取代码引用
   */
  async getReferences(
    document: string,
    position: Position
  ): Promise<Location[]> {
    const result = await this.sendRequest('textDocument/references', {
      textDocument: {
        uri: 'file:///tmp/temp.ts',
      },
      position,
      context: {
        includeDeclaration: true,
      },
    });

    return (result as Location[]) || [];
  }

  /**
   * 获取代码诊断
   */
  async getDiagnostics(document: string): Promise<Diagnostic[]> {
    // 这里需要先发送文本变更通知
    await this.sendNotification('textDocument/didChange', {
      textDocument: {
        uri: 'file:///tmp/temp.ts',
        version: 1,
      },
      contentChanges: [
        {
          text: document,
        },
      ],
    });

    // 诊断会通过通知返回，这里返回空数组作为示例
    return [];
  }

  /**
   * 格式化代码
   */
  async formatDocument(document: string): Promise<string> {
    const result = await this.sendRequest('textDocument/formatting', {
      textDocument: {
        uri: 'file:///tmp/temp.ts',
      },
      options: {
        tabSize: 2,
        insertSpaces: true,
      },
    });

    const edits = result as TextEdit[];
    if (!edits || edits.length === 0) {
      return document;
    }

    // 应用格式化
    let formatted = document;
    for (const edit of edits.reverse()) {
      const start = this.getOffset(formatted, edit.range.start);
      const end = this.getOffset(formatted, edit.range.end);
      formatted =
        formatted.substring(0, start) + edit.newText + formatted.substring(end);
    }

    return formatted;
  }

  /**
   * 获取字符偏移量
   */
  private getOffset(text: string, position: Position): number {
    const lines = text.split('\n');
    let offset = 0;

    for (let i = 0; i < position.line; i++) {
      offset += lines[i].length + 1; // +1 for newline
    }

    return offset + position.character;
  }

  /**
   * 获取服务器状态
   */
  getServerStatus(): ServerStatus {
    return this.server.getStatus();
  }

  /**
   * 获取悬停信息
   */
  async getHover(document: string, position: Position): Promise<string | null> {
    const result = await this.sendRequest('textDocument/hover', {
      textDocument: {
        uri: 'file:///tmp/temp.ts',
      },
      position,
    });

    const r = result as Record<string, unknown> | undefined;
    return (r?.contents as string) || null;
  }

  /**
   * 重命名符号
   */
  async renameSymbol(
    document: string,
    position: Position,
    newName: string
  ): Promise<Location[]> {
    const result = await this.sendRequest('textDocument/rename', {
      textDocument: {
        uri: 'file:///tmp/temp.ts',
      },
      position,
      newName,
    });

    const r = result as Record<string, unknown> | undefined;
    if (r?.changes) {
      const changes = r.changes as Record<string, unknown>;
      const locations: Location[] = [];
      for (const [uri, edits] of Object.entries(changes)) {
        for (const edit of edits as any) {
          locations.push({
            uri,
            range: edit.range,
          });
        }
      }
      return locations;
    }

    return [];
  }

  /**
   * 获取代码操作
   */
  async getCodeActions(document: string, position: Position): Promise<any[]> {
    const result = await this.sendRequest('textDocument/codeAction', {
      textDocument: {
        uri: 'file:///tmp/temp.ts',
      },
      range: {
        start: position,
        end: position,
      },
      context: {
        diagnostics: [],
      },
    });

    return (result as any[]) || [];
  }

  /**
   * 获取实现位置
   */
  async getImplementation(
    document: string,
    position: Position
  ): Promise<Location[]> {
    const result = await this.sendRequest('textDocument/implementation', {
      textDocument: {
        uri: 'file:///tmp/temp.ts',
      },
      position,
    });

    const impl = result as Location | Location[];
    return Array.isArray(impl) ? impl : impl ? [impl] : [];
  }

  /**
   * 获取类型定义
   */
  async getTypeDefinition(
    document: string,
    position: Position
  ): Promise<Location[]> {
    const result = await this.sendRequest('textDocument/typeDefinition', {
      textDocument: {
        uri: 'file:///tmp/temp.ts',
      },
      position,
    });

    const typeDef = result as Location | Location[];
    return Array.isArray(typeDef) ? typeDef : typeDef ? [typeDef] : [];
  }

  /**
   * 重启服务器
   */
  async restartServer(): Promise<void> {
    await this.server.restart();
    await this.initialize();
  }
}
