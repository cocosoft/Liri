/**
 * JupyterNotebookConverter — 内部 Notebook ⇄ 标准 Jupyter nbformat 4.x 转换器
 *
 * P1-1: NotebookManager 保存/打开时按格式识别选择序列化器；
 *       IpynbConverter 复用本转换器，消除两套 cell_type/source 解析逻辑。
 */

import { NotebookImpl } from './types/Notebook.js';
// C1（2026-10-09）：notebook/cell id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
import { CodeCellImpl, MarkdownCellImpl } from './types/Cell.js';
import { CELL_OUTPUT_TYPES, CellExecutionState } from './types/NotebookTool.js';
import type {
  Notebook,
  Cell,
  CodeCell,
  MarkdownCell,
  CellOutput,
} from './types/NotebookTool.js';

/** 将 Jupyter source（string | string[]）归一化为字符串 */
function sourceToString(source: unknown): string {
  if (Array.isArray(source)) return source.join('');
  return typeof source === 'string' ? source : '';
}

/** 将文本拆分为 Jupyter source 行数组（每行保留换行，末行除外） */
function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split('\n').map((line) => line + '\n');
  lines[lines.length - 1] = lines[lines.length - 1]!.replace(/\n$/, '');
  return lines;
}

/** 深拷贝 JSON 值（Jupyter output 均为 JSON 安全结构） */
function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** 写入 nbformat 前剔除内部元数据标记，避免污染标准文件 */
function stripInternalMetadata(
  metadata: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!metadata) return {};
  const { originalCellType: _internal, ...rest } = metadata;
  return { ...rest };
}

/** 标准 Jupyter outputs → 内部 CellOutput（保留原始结构用于无损往返） */
function parseJupyterOutputs(raw: unknown): CellOutput[] {
  if (!Array.isArray(raw)) return [];
  const outputs: CellOutput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const metadata = { jupyterOutput: cloneJson(obj) };
    const outputType = obj.output_type;
    if (outputType === 'stream') {
      outputs.push({
        type: 'text',
        content: sourceToString(obj.text),
        metadata,
      });
    } else if (outputType === CELL_OUTPUT_TYPES.error) {
      const ename = typeof obj.ename === 'string' ? obj.ename : 'Error';
      const evalue = typeof obj.evalue === 'string' ? obj.evalue : '';
      outputs.push({
        type: CELL_OUTPUT_TYPES.error,
        content: evalue ? `${ename}: ${evalue}` : ename,
        metadata,
      });
    } else if (
      outputType === 'execute_result' ||
      outputType === 'display_data'
    ) {
      const data =
        obj.data && typeof obj.data === 'object'
          ? (obj.data as Record<string, unknown>)
          : {};
      if (data['text/html'] !== undefined) {
        outputs.push({
          type: 'html',
          content: sourceToString(data['text/html']),
          metadata,
        });
      } else if (data['image/png'] !== undefined) {
        outputs.push({
          type: 'image',
          content: sourceToString(data['image/png']),
          metadata,
        });
      } else if (data['image/jpeg'] !== undefined) {
        outputs.push({
          type: 'image',
          content: sourceToString(data['image/jpeg']),
          metadata,
        });
      } else {
        outputs.push({
          type: 'text',
          content: sourceToString(data['text/plain']),
          metadata,
        });
      }
    } else {
      outputs.push({
        type: 'text',
        content: sourceToString(obj.text) || JSON.stringify(obj),
        metadata,
      });
    }
  }
  return outputs;
}

/** 内部 CellOutput → 标准 Jupyter outputs（优先还原原始结构） */
function serializeJupyterOutputs(
  outputs: CellOutput[] | undefined
): Record<string, unknown>[] {
  if (!outputs || outputs.length === 0) return [];
  return outputs.map((output) => {
    const original = output.metadata?.jupyterOutput;
    if (original && typeof original === 'object') {
      return cloneJson(original as Record<string, unknown>);
    }
    const content =
      typeof output.content === 'string'
        ? output.content
        : Buffer.isBuffer(output.content)
          ? output.content.toString('utf8')
          : String(output.content);
    if (output.type === CELL_OUTPUT_TYPES.error) {
      return {
        output_type: CELL_OUTPUT_TYPES.error,
        ename: 'Error',
        evalue: content,
        traceback: [content],
      };
    }
    if (output.type === 'html') {
      return {
        output_type: 'display_data',
        data: { 'text/html': content },
        metadata: {},
      };
    }
    if (output.type === 'image') {
      return {
        output_type: 'display_data',
        data: { 'image/png': content },
        metadata: {},
      };
    }
    return {
      output_type: 'stream',
      name: 'stdout',
      text: [content],
    };
  });
}

/** kernelspec 缺 display_name 时按语言补默认显示名（nbformat 4.x 必填） */
const KERNELSPEC_DISPLAY_NAME: Record<string, string> = {
  python: 'Python 3',
  javascript: 'JavaScript (Node.js)',
  typescript: 'TypeScript',
  bash: 'Bash',
  powershell: 'PowerShell',
};

/**
 * Jupyter Notebook 转换器
 */
export class JupyterNotebookConverter {
  /**
   * 识别数据是否为标准 Jupyter nbformat（含 nbformat 字段或 cells[].cell_type）
   */
  static isJupyterFormat(data: unknown): boolean {
    if (!data || typeof data !== 'object') return false;
    const obj = data as Record<string, unknown>;
    if (typeof obj.nbformat === 'number') return true;
    if (Array.isArray(obj.cells) && obj.cells.length > 0) {
      const first = obj.cells[0] as Record<string, unknown>;
      if (first && typeof first.cell_type === 'string') return true;
    }
    return false;
  }

  /**
   * 内部 Notebook → 标准 Jupyter nbformat 4.x
   */
  static toJupyter(notebook: Notebook): object {
    const metadata: Record<string, unknown> = {
      title: notebook.name,
      ...(notebook.metadata ?? {}),
    };
    // nbformat 4.x schema 要求 kernelspec 必填 display_name；
    // 内部默认 kernelspec 仅有 language/name，此处补齐避免 validate 失败
    const kernelspec = metadata.kernelspec as
      | Record<string, unknown>
      | undefined;
    if (kernelspec && typeof kernelspec.display_name !== 'string') {
      const language = String(kernelspec.language ?? 'python').toLowerCase();
      metadata.kernelspec = {
        ...kernelspec,
        display_name: KERNELSPEC_DISPLAY_NAME[language] ?? 'Python 3',
      };
    }
    return {
      cells: notebook.cells.map((cell) => {
        if (cell.type === 'code') {
          const codeCell = cell as CodeCell;
          const metadata = stripInternalMetadata(codeCell.metadata);
          if (codeCell.metadata?.originalCellType === 'raw') {
            return {
              id: cell.id,
              cell_type: 'raw',
              metadata,
              source: splitLines(codeCell.code),
            };
          }
          return {
            id: cell.id,
            cell_type: 'code',
            metadata,
            execution_count: codeCell.executionCount ?? null,
            source: splitLines(codeCell.code),
            outputs: serializeJupyterOutputs(codeCell.output),
          };
        }
        const markdownCell = cell as MarkdownCell;
        return {
          id: cell.id,
          cell_type: 'markdown',
          metadata: stripInternalMetadata(markdownCell.metadata),
          source: splitLines(markdownCell.content),
        };
      }),
      metadata,
      nbformat: 4,
      nbformat_minor: 5,
    };
  }

  /**
   * 标准 Jupyter nbformat JSON → 内部 Notebook（raw 单元归入 code，语言取 metadata.language）
   */
  static fromJupyter(data: unknown): NotebookImpl {
    const obj = (data ?? {}) as Record<string, unknown>;
    const cellsData = Array.isArray(obj.cells) ? obj.cells : [];
    const metadata = (obj.metadata as Record<string, unknown>) ?? {};

    const notebookName =
      typeof metadata.title === 'string' ? metadata.title : 'Untitled';
    const notebook = new NotebookImpl(
      `notebook-${Date.now()}-${randomIdSuffix(9)}`,
      notebookName
    );
    notebook.cells = cellsData.map((cellData) =>
      JupyterNotebookConverter.cellFromJupyter(cellData)
    );
    notebook.metadata = metadata;
    return notebook;
  }

  /**
   * 单个标准 cell → 内部 Cell
   */
  private static cellFromJupyter(data: unknown): Cell {
    const obj = (data ?? {}) as Record<string, unknown>;
    const cellType = obj.cell_type ?? 'code';
    const source = sourceToString(obj.source);
    const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
    const id = rawId || `cell-${Date.now()}-${randomIdSuffix(9)}`;
    const metadata: Record<string, unknown> = {
      ...((obj.metadata as Record<string, unknown>) ?? {}),
      // 保留原始 cell_type，供 IpynbConverter 等下游区分 raw
      originalCellType: cellType,
    };

    if (cellType === 'markdown') {
      const cell = new MarkdownCellImpl(id, source);
      cell.metadata = metadata;
      cell.executionState = CellExecutionState.IDLE;
      return cell;
    }

    // code / raw
    const language =
      typeof obj.language === 'string'
        ? obj.language
        : (metadata.language as string) || 'python';
    const cell = new CodeCellImpl(id, source, language);
    cell.metadata = metadata;
    cell.executionState = CellExecutionState.IDLE;
    if (cellType !== 'raw') {
      cell.executionCount =
        typeof obj.execution_count === 'number' ? obj.execution_count : null;
      cell.output = parseJupyterOutputs(obj.outputs);
    }
    return cell;
  }
}
