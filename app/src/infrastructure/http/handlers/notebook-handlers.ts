/**
 * Notebook HTTP handlers — 笔记/笔记本轻量读写接口
 *
 * 笔记以标准 .ipynb 落在 NotebookManager 的 notebooks 目录中，前端笔记面板通过
 * `/v1/notebooks` 直接读写这些 notebook；含代码单元的 notebook 在前端只读展示，
 * 避免笔记编辑器误删代码单元。
 */
import type http from 'http';
import { randomIdSuffix } from '@openliri/infra/utils/common';
import { notebookManager } from '@openliri/tool-code';
import {
  MarkdownCellImpl,
  type MarkdownCell,
  type Notebook,
  type NotebookImpl,
} from '@openliri/tool-office';
import { readRequestBody, sendError } from './handler-utils';

const NOTE_METADATA_KEY = 'liriNote';

interface NotebookSummary {
  id: string;
  title: string;
  preview: string;
  updatedAt: string;
  path?: string;
  cellCount: number;
  editable: boolean;
  isNote: boolean;
}

interface NotebookDetail extends NotebookSummary {
  content: string;
}

function noteContent(notebook: Notebook): string {
  return notebook.cells
    .filter((cell) => cell.type === 'markdown')
    .map((cell) => (cell as MarkdownCell).content)
    .join('\n\n');
}

function isEditableAsNote(notebook: Notebook): boolean {
  return notebook.cells.every((cell) => cell.type === 'markdown');
}

function isNoteNotebook(notebook: Notebook): boolean {
  return notebook.metadata?.[NOTE_METADATA_KEY] === true;
}

function toSummary(notebook: Notebook): NotebookSummary {
  return {
    id: notebook.id,
    title: notebook.name,
    preview: noteContent(notebook).replace(/\s+/g, ' ').trim().slice(0, 120),
    updatedAt: new Date(notebook.updatedAt).toISOString(),
    path: notebook.path,
    cellCount: notebook.cells.length,
    editable: isEditableAsNote(notebook),
    isNote: isNoteNotebook(notebook),
  };
}

function toDetail(notebook: Notebook): NotebookDetail {
  return {
    ...toSummary(notebook),
    content: noteContent(notebook),
  };
}

function writeJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown
): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

export async function handleListNotebooks(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const notebooks = notebookManager
      .getNotebooks()
      .map(toSummary)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    writeJson(res, 200, { notebooks });
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleGetNotebook(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  id: string
): Promise<void> {
  try {
    const notebook = notebookManager.getNotebook(id);
    if (!notebook) {
      sendError(res, new Error('Notebook not found'), 404);
      return;
    }
    writeJson(res, 200, { notebook: toDetail(notebook) });
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleCreateNotebook(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readRequestBody(req)) as {
      title?: unknown;
      content?: unknown;
    };
    const content = typeof body.content === 'string' ? body.content : '';
    const trimmedTitle =
      typeof body.title === 'string' ? body.title.trim() : '';
    const title = trimmedTitle || '未命名笔记';
    const notebook = notebookManager.createNotebook(title) as NotebookImpl;
    notebook.metadata = {
      ...notebook.metadata,
      [NOTE_METADATA_KEY]: true,
    };
    notebook.addCell(
      new MarkdownCellImpl(`cell-${Date.now()}-${randomIdSuffix(9)}`, content)
    );
    notebookManager.saveNotebook(notebook);
    writeJson(res, 200, { notebook: toDetail(notebook) });
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleUpdateNotebook(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  id: string
): Promise<void> {
  try {
    const notebook = notebookManager.getNotebook(id) as
      | NotebookImpl
      | undefined;
    if (!notebook) {
      sendError(res, new Error('Notebook not found'), 404);
      return;
    }
    const body = JSON.parse(await readRequestBody(req)) as {
      title?: unknown;
      content?: unknown;
    };
    if (typeof body.content === 'string' && !isEditableAsNote(notebook)) {
      sendError(
        res,
        new Error('Notebook contains code cells; edit it via notebook tool'),
        400
      );
      return;
    }
    if (typeof body.title === 'string' && body.title.trim().length > 0) {
      notebook.name = body.title.trim();
    }
    if (typeof body.content === 'string') {
      const markdownCells = notebook.cells.filter(
        (cell) => cell.type === 'markdown'
      ) as MarkdownCell[];
      if (markdownCells.length > 0) {
        markdownCells[0].content = body.content;
        markdownCells[0].updatedAt = new Date();
      } else {
        notebook.addCell(
          new MarkdownCellImpl(
            `cell-${Date.now()}-${randomIdSuffix(9)}`,
            body.content
          )
        );
      }
    }
    notebook.updatedAt = new Date();
    notebookManager.saveNotebook(notebook);
    writeJson(res, 200, { notebook: toDetail(notebook) });
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleDeleteNotebook(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  id: string
): Promise<void> {
  try {
    const notebook = notebookManager.getNotebook(id);
    if (!notebook) {
      sendError(res, new Error('Notebook not found'), 404);
      return;
    }
    if (!isNoteNotebook(notebook)) {
      sendError(
        res,
        new Error('Only notes created from the Notes page can be deleted here'),
        400
      );
      return;
    }
    notebookManager.deleteNotebook(notebook);
    writeJson(res, 200, { success: true });
  } catch (err) {
    sendError(res, err);
  }
}
