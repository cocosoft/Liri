/**
 * Notebook工具实现
 */

// C1（2026-10-09）：cell id 熵源改用 crypto
import { feature as buildFeature } from 'bun:bundle';
import { randomIdSuffix } from '@openliri/infra/utils/common';
import {
  NotebookTool,
  Notebook,
  CodeCell,
  MarkdownCell,
  CellExecutionResult,
  CellExecutionState,
  CellOutput,
  CodeCellImpl,
  MarkdownCellImpl,
} from '@openliri/notebook';
import { notebookManager } from './NotebookManager.js';
import { REPLToolImpl } from '../repl/REPLToolImpl.js';
import { REPLSessionStatus } from '../repl/types/index.js';
import type { REPLSession } from '../repl/types/index.js';
import { replSessionManager } from '../repl/REPLSessionManager';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:notebook:NotebookToolImpl');

/**
 * Notebook工具实现
 */
export class NotebookToolImpl implements NotebookTool {
  /** P0-1: REPL 会话闲置回收阈值（10min 无执行即回收，防子进程常驻泄漏） */
  private static readonly REPL_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

  private replTool: REPLToolImpl;

  /** 串行化单元格执行，避免并发调用在共享 REPL 会话上交错 */
  private executionQueue: Promise<void> = Promise.resolve();

  private enqueueExecution<T>(task: () => Promise<T>): Promise<T> {
    const run = this.executionQueue.then(task, task);
    this.executionQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * 构造函数
   */
  constructor() {
    this.replTool = new REPLToolImpl();
  }

  /**
   * 创建Notebook
   */
  async createNotebook(name: string): Promise<Notebook> {
    return notebookManager.createNotebook(name);
  }

  /**
   * 打开Notebook
   */
  async openNotebook(path: string): Promise<Notebook> {
    return notebookManager.openNotebook(path);
  }

  /**
   * 保存Notebook
   */
  async saveNotebook(notebook: Notebook): Promise<void> {
    notebookManager.saveNotebook(notebook);
  }

  /**
   * 保存Notebook到指定路径
   */
  async saveNotebookAs(notebook: Notebook, path: string): Promise<void> {
    notebookManager.saveNotebookAs(notebook, path);
  }

  /**
   * 添加代码单元格
   */
  async addCodeCell(
    notebook: Notebook,
    code: string,
    language: string
  ): Promise<CodeCell> {
    const id = `cell-${Date.now()}-${randomIdSuffix(9)}`;
    const cell = new CodeCellImpl(id, code, language);
    (notebook as any).addCell(cell);
    return cell;
  }

  /**
   * 添加Markdown单元格
   */
  async addMarkdownCell(
    notebook: Notebook,
    content: string
  ): Promise<MarkdownCell> {
    const id = `cell-${Date.now()}-${randomIdSuffix(9)}`;
    const cell = new MarkdownCellImpl(id, content);
    (notebook as any).addCell(cell);
    return cell;
  }

  /**
   * 执行单元格
   * P0-1: 复用 replSessionManager 中的 RUNNING 会话（不再自维护 Map、不复用已 STOPPED 会话）；
   *       每次执行前回收闲置超时会话，防止子进程常驻泄漏。
   */
  async executeCell(
    cell: CodeCell,
    notebookId?: string
  ): Promise<CellExecutionResult> {
    return this.enqueueExecution(() =>
      this.executeCellUnlocked(cell, notebookId)
    );
  }

  private async executeCellUnlocked(
    cell: CodeCell,
    notebookId?: string
  ): Promise<CellExecutionResult> {
    const startTime = Date.now();
    cell.executionState = CellExecutionState.RUNNING;

    try {
      // P0-1: 惰性回收闲置超时的 REPL 会话
      this.recycleIdleReplSessions();

      // P0-1 / kernel 隔离：仅复用同语言且同归属（notebook）的 RUNNING 会话；
      // 残留的 STOPPED/ERROR 会话不被复用，直接重建。无 notebookId 的旧调用归入默认归属。
      const ownerKey = notebookId
        ? `notebook:${notebookId}`
        : 'notebook:default';
      const running = replSessionManager
        .getSessionsByLanguage(cell.language)
        .find(
          (s) =>
            s.status === REPLSessionStatus.RUNNING &&
            (s.options.ownerKey ?? 'notebook:default') === ownerKey
        );
      const session =
        running ?? (await this.replTool.startREPL(cell.language, { ownerKey }));

      // 执行代码
      const result = await this.replTool.executeCode(session, cell.code);

      // 处理输出
      const output: CellOutput[] = [];
      if (result.output) {
        output.push({
          type: 'text',
          content: result.output,
        });
      }

      if (result.error) {
        output.push({
          type: 'error',
          content: result.error,
        });
      }

      cell.output = output;
      cell.executionState = result.success
        ? CellExecutionState.SUCCEEDED
        : CellExecutionState.FAILED;
      cell.executionTime = Date.now() - startTime;

      return {
        cellId: cell.id,
        success: result.success,
        output,
        error: result.error,
        executionTime: cell.executionTime,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      cell.executionState = CellExecutionState.FAILED;
      cell.executionTime = Date.now() - startTime;
      cell.output = [
        {
          type: 'error',
          content: errorMessage,
        },
      ];

      return {
        cellId: cell.id,
        success: false,
        error: errorMessage,
        executionTime: cell.executionTime,
      };
    }
  }

  /**
   * P0-1: 回收闲置超时的 REPL 会话（进程 kill + 从管理器移除），防止子进程常驻泄漏。
   * 默认 10min 无执行即回收；回收失败不影响主流程。
   *
   * 2026-11-27：清单查询与回收顺序收敛到 `REPLToolImpl.reclaimIdleSessions`
   *（查询 → `stopREPL`：kill 子进程 + `ProcessRegistry` 收终态 + 释放 Windows 会话授权）。
   */
  private recycleIdleReplSessions(): void {
    void this.replTool
      .reclaimIdleSessions(NotebookToolImpl.REPL_IDLE_TIMEOUT_MS)
      .catch(() => {
        // 进程可能已退出或已在别处被回收，忽略
      });
  }

  /**
   * 执行所有单元格
   */
  async executeAllCells(notebook: Notebook): Promise<CellExecutionResult[]> {
    return this.enqueueExecution(async () => {
      const results: CellExecutionResult[] = [];
      for (const cell of notebook.cells) {
        if (cell.type === 'code') {
          const result = await this.executeCellUnlocked(
            cell as CodeCell,
            notebook.id
          );
          results.push(result);
        }
      }
      return results;
    });
  }

  /**
   * 导出Notebook
   */
  async exportNotebook(
    notebook: Notebook,
    format: 'html' | 'pdf' | 'markdown'
  ): Promise<Buffer> {
    switch (format) {
      case 'markdown':
        return this.exportToMarkdown(notebook);
      case 'html':
        return this.exportToHTML(notebook);
      case 'pdf':
        return await this.exportToPDF(notebook);
      default:
        throw new AppError(
          `Unsupported format: ${format}`,
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH,
          '1000'
        );
    }
  }

  /**
   * 导出为Markdown
   */
  private exportToMarkdown(notebook: Notebook): Buffer {
    let markdown = `# ${notebook.name}\n\n`;

    for (const cell of notebook.cells) {
      if (cell.type === 'markdown') {
        const mdCell = cell as MarkdownCell;
        markdown += `${mdCell.content}\n\n`;
      } else if (cell.type === 'code') {
        const codeCell = cell as CodeCell;
        markdown += `\`\`\`${codeCell.language}\n${codeCell.code}\n\`\`\`\n\n`;

        if (codeCell.output) {
          for (const output of codeCell.output) {
            if (output.type === 'text') {
              markdown += `\`\`\`\n${output.content}\n\`\`\`\n\n`;
            } else if (output.type === 'error') {
              markdown += `\`\`\`\nError: ${output.content}\n\`\`\`\n\n`;
            }
          }
        }
      }
    }

    return Buffer.from(markdown, 'utf8');
  }

  /**
   * 导出为HTML
   */
  private exportToHTML(notebook: Notebook): Buffer {
    const safeName = this.escapeHtml(notebook.name);
    let html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>${safeName}</title>
  <style>
    body { font-family: Arial, sans-serif; margin: 40px; }
    h1 { color: #333; }
    .cell { margin: 20px 0; padding: 15px; border: 1px solid #ddd; }
    .code-cell { background-color: #f5f5f5; }
    .markdown-cell { background-color: #fff; white-space: pre-wrap; }
    pre { background-color: #f0f0f0; padding: 10px; overflow-x: auto; }
    code { font-family: 'Courier New', monospace; }
    .output { margin-top: 10px; padding: 10px; background-color: #e8f4f8; }
    .error { margin-top: 10px; padding: 10px; background-color: #ffe8e8; color: #c00; }
  </style>
</head>
<body>
  <h1>${safeName}</h1>
`;

    for (const cell of notebook.cells) {
      if (cell.type === 'markdown') {
        const mdCell = cell as MarkdownCell;
        // 安全导出：markdown/渲染内容来自用户或模型，统一按纯文本转义，避免 HTML 注入
        html += `
  <div class="cell markdown-cell">
    ${this.escapeHtml(mdCell.renderedContent || mdCell.content)}
  </div>
`;
      } else if (cell.type === 'code') {
        const codeCell = cell as CodeCell;
        html += `
  <div class="cell code-cell">
    <pre><code>${this.escapeHtml(codeCell.code)}</code></pre>
`;

        if (codeCell.output) {
          for (const output of codeCell.output) {
            if (output.type === 'text') {
              html += `
    <div class="output">
      <pre>${this.escapeHtml(output.content as string)}</pre>
    </div>
`;
            } else if (output.type === 'error') {
              html += `
    <div class="error">
      <pre>${this.escapeHtml(output.content as string)}</pre>
    </div>
`;
            }
          }
        }
        html += `
  </div>
`;
      }
    }

    html += `
</body>
</html>
`;

    return Buffer.from(html, 'utf8');
  }

  /**
   * 导出为 PDF（真实可打开的 PDF 文件）
   * 复用 @openliri/tool-office PDFTool 的同一套字体解析与 PDF 构建器。
   */
  private async exportToPDF(notebook: Notebook): Promise<Buffer> {
    const markdown = this.exportToMarkdown(notebook).toString('utf8');
    // T6：PDF 导出属于 office 能力；默认变体裁剪时按需降级报错，不静态拖入 tool-office。
    const pdfModule = buildFeature('DROP_OFFICE')
      ? null
      : await import('@openliri/tool-office/PDFTool');
    if (!pdfModule) {
      throw new AppError(
        '导出 PDF 需要 office-doc 能力包（当前构建已裁剪）',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
    const pdf = pdfModule.generatePdfBufferFromText(notebook.name, markdown);
    if (!pdf) {
      throw new AppError(
        '导出 PDF 失败：当前内容无可用 PDF 字体',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
    return pdf;
  }

  /**
   * 转义HTML
   */
  private escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  /**
   * 获取所有Notebook
   */
  async getNotebooks(): Promise<Notebook[]> {
    return notebookManager.getNotebooks();
  }

  /**
   * 删除Notebook
   */
  async deleteNotebook(notebook: Notebook): Promise<void> {
    notebookManager.deleteNotebook(notebook);
  }
}
