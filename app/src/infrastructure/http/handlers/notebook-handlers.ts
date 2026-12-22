/**
 * Notebook HTTP handlers — 笔记 / 笔记本 / Markdown 文件轻量读写接口
 *
 * 笔记以标准 .ipynb 落在 NotebookManager 的 notebooks 目录中；Markdown 文件
 * 可直接通过 `md:<base64url(path)>` 形式的 id 被列出、读取并按原路径保存。
 * 含代码单元的 notebook 在前端只读展示，避免笔记编辑器误删代码单元。
 */
import type http from 'http';
import path from 'path';
import { existsSync } from 'fs';
import { readFile, readdir, rename, stat, writeFile } from 'fs/promises';
import { randomIdSuffix } from '@openliri/infra/utils/common';
import {
  resolveDataSubDir,
  resolveOutputDir,
  resolvePyappHome,
} from '@openliri/infra/environment';
import { notebookManager } from '@openliri/tool-code';
import {
  MarkdownCellImpl,
  type MarkdownCell,
  type Notebook,
  type NotebookImpl,
} from '@openliri/tool-office';
import { readRequestBody, sendError } from './handler-utils';

const NOTE_METADATA_KEY = 'liriNote';
const MARKDOWN_ID_PREFIX = 'md:';

interface NotebookSummary {
  id: string;
  title: string;
  preview: string;
  updatedAt: string;
  path?: string;
  cellCount: number;
  editable: boolean;
  isNote: boolean;
  format: 'notebook' | 'markdown';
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
    format: 'notebook',
  };
}

function toDetail(notebook: Notebook): NotebookDetail {
  return {
    ...toSummary(notebook),
    content: noteContent(notebook),
  };
}

function isMarkdownPath(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext === '.md' || ext === '.markdown';
}

function markdownId(filePath: string): string {
  return `${MARKDOWN_ID_PREFIX}${Buffer.from(filePath, 'utf8').toString('base64url')}`;
}

function decodeMarkdownId(id: string): string | null {
  if (!id.startsWith(MARKDOWN_ID_PREFIX)) return null;
  try {
    const decoded = Buffer.from(
      id.slice(MARKDOWN_ID_PREFIX.length),
      'base64url'
    ).toString('utf8');
    return decoded ? path.resolve(decoded) : null;
  } catch {
    // @ignore-catch — 非法的 base64 id 按非 Markdown 笔记处理
    return null;
  }
}

function resolveMarkdownPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('path is required');
  }
  const candidate = path.isAbsolute(trimmed)
    ? trimmed
    : path.resolve(resolvePyappHome(), trimmed);
  const resolved = path.resolve(candidate);
  if (!isMarkdownPath(resolved)) {
    throw new Error('Only .md / .markdown files are supported');
  }
  return resolved;
}

function markdownErrorStatus(err: unknown): number {
  const code = (err as { code?: string } | null)?.code;
  if (code === 'ENOENT') return 404;
  if (
    err instanceof Error &&
    /path is required|Only \.md|not a file|Markdown files cannot/.test(
      err.message
    )
  ) {
    return 400;
  }
  return 500;
}

async function readMarkdownDetail(filePath: string): Promise<NotebookDetail> {
  const info = await stat(filePath);
  if (!info.isFile()) {
    throw new Error('Markdown path is not a file');
  }
  const content = await readFile(filePath, 'utf8');
  const title = path.basename(filePath).replace(/\.(md|markdown)$/i, '');
  return {
    id: markdownId(filePath),
    title,
    preview: content
      .replace(/[#>*_`\-[\]()!]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120),
    updatedAt: info.mtime.toISOString(),
    path: filePath,
    cellCount: 0,
    editable: true,
    isNote: false,
    format: 'markdown',
    content,
  };
}

async function listMarkdownSummaries(): Promise<NotebookSummary[]> {
  const dirs = [
    resolveDataSubDir('notebooks'),
    path.join(resolveOutputDir(), 'notebooks'),
  ];
  const seen = new Set<string>();
  const result: NotebookSummary[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      // @ignore-catch — 单个笔记目录不可读时跳过，不影响其它目录
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !isMarkdownPath(entry.name)) continue;
      const fullPath = path.resolve(dir, entry.name);
      if (seen.has(fullPath)) continue;
      seen.add(fullPath);
      try {
        const detail = await readMarkdownDetail(fullPath);
        result.push({
          id: detail.id,
          title: detail.title,
          preview: detail.preview,
          updatedAt: detail.updatedAt,
          path: detail.path,
          cellCount: detail.cellCount,
          editable: detail.editable,
          isNote: detail.isNote,
          format: detail.format,
        });
      } catch {
        // @ignore-catch — 单个不可读 Markdown 文件不影响其它笔记列表
      }
    }
  }
  return result;
}

async function writeMarkdownFile(
  filePath: string,
  content: string
): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, content, 'utf8');
  await rename(tempPath, filePath);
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
    const notebookSummaries = notebookManager.getNotebooks().map(toSummary);
    const markdownSummaries = await listMarkdownSummaries();
    const notebooks = [...notebookSummaries, ...markdownSummaries].sort(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt)
    );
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
  const markdownPath = decodeMarkdownId(id);
  if (markdownPath) {
    try {
      writeJson(res, 200, {
        notebook: await readMarkdownDetail(markdownPath),
      });
    } catch (err) {
      sendError(res, err, markdownErrorStatus(err));
    }
    return;
  }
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

export async function handleOpenMarkdown(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readRequestBody(req)) as { path?: unknown };
    if (typeof body.path !== 'string' || body.path.trim().length === 0) {
      sendError(res, new Error('path is required'), 400);
      return;
    }
    const target = resolveMarkdownPath(body.path);
    writeJson(res, 200, { notebook: await readMarkdownDetail(target) });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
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
  const markdownPath = decodeMarkdownId(id);
  if (markdownPath) {
    try {
      const body = JSON.parse(await readRequestBody(req)) as {
        content?: unknown;
      };
      if (typeof body.content !== 'string') {
        sendError(res, new Error('content is required'), 400);
        return;
      }
      await writeMarkdownFile(markdownPath, body.content);
      writeJson(res, 200, {
        notebook: await readMarkdownDetail(markdownPath),
      });
    } catch (err) {
      sendError(res, err, markdownErrorStatus(err));
    }
    return;
  }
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
  if (decodeMarkdownId(id)) {
    sendError(res, new Error('Markdown files cannot be deleted here'), 400);
    return;
  }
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
