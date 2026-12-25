/**
 * Notebook HTTP handlers — 笔记 / 笔记本 / Markdown 文件轻量读写接口
 *
 * 笔记以标准 .ipynb 落在 NotebookManager 的 notebooks 目录中；Markdown 文件
 * 可直接通过 `md:<base64url(path)>` 形式的 id 被列出、读取并按原路径保存。
 * 含代码单元的 notebook 在前端只读展示，避免笔记编辑器误删代码单元。
 */
import type http from 'http';
import path from 'path';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { existsSync } from 'fs';
import {
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  writeFile,
} from 'fs/promises';
import { randomIdSuffix } from '@openliri/infra/utils/common';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import {
  isPathWithin,
  resolveDataSubDir,
  resolveKnowledgeDir,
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
/** 外部 `.md`（Tauri 对话框/用户显式打开）短期授权：默认 30 分钟、最多 100 条 */
const DEFAULT_EXTERNAL_MD_GRANT_TTL_MS = 30 * 60 * 1000;
const MAX_EXTERNAL_MD_GRANTS = 100;

/** 进程级签名密钥：id 不可被客户端伪造；重启后由重新拉取列表/打开路径重新签发 */
const MARKDOWN_ID_SECRET = randomBytes(32);
const externalMdGrantTtlMs = DEFAULT_EXTERNAL_MD_GRANT_TTL_MS;
const externalMarkdownGrants = new Map<string, number>();

/** 结构化的 Markdown 笔记错误（携带 HTTP 状态，避免按错误文案正则判态） */
class MarkdownNoteError extends AppError {
  readonly status: number;

  constructor(message: string, status: number) {
    const category =
      status === 403
        ? ErrorCategory.PERMISSION
        : status === 404
          ? ErrorCategory.DATA
          : ErrorCategory.VALIDATION;
    super(message, category, ErrorSeverity.LOW, String(status));
    this.name = 'MarkdownNoteError';
    this.status = status;
  }
}

/** 测试辅助：立即令所有外部授权过期 */
export function __expireMarkdownGrantsForTest(): void {
  const expiredAt = Date.now() - 1;
  for (const grantPath of externalMarkdownGrants.keys()) {
    externalMarkdownGrants.set(grantPath, expiredAt);
  }
}

/** 测试辅助：清空外部授权 */
export function __resetMarkdownSecurityForTest(): void {
  externalMarkdownGrants.clear();
}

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

function normalizeRealPath(filePath: string): string {
  if (filePath.startsWith('\\\\?\\UNC\\')) return `\\\\${filePath.slice(8)}`;
  if (filePath.startsWith('\\\\?\\')) return filePath.slice(4);
  return filePath;
}

function signMarkdownPath(canonicalPath: string): string {
  return createHmac('sha256', MARKDOWN_ID_SECRET)
    .update(canonicalPath)
    .digest('base64url');
}

function markdownId(canonicalPath: string): string {
  const encoded = Buffer.from(canonicalPath, 'utf8').toString('base64url');
  return `${MARKDOWN_ID_PREFIX}${encoded}.${signMarkdownPath(canonicalPath)}`;
}

function decodeMarkdownId(id: string): string | null {
  if (!id.startsWith(MARKDOWN_ID_PREFIX)) return null;
  const payload = id.slice(MARKDOWN_ID_PREFIX.length);
  const dot = payload.lastIndexOf('.');
  if (dot <= 0 || dot === payload.length - 1) return null;
  const encodedPath = payload.slice(0, dot);
  const signature = payload.slice(dot + 1);
  let decoded: string;
  try {
    decoded = Buffer.from(encodedPath, 'base64url').toString('utf8');
  } catch {
    // @ignore-catch — 非法的 base64 id 按无效 Markdown 笔记 id 处理
    return null;
  }
  if (!decoded) return null;
  const resolved = path.resolve(decoded);
  const expected = signMarkdownPath(resolved);
  const providedBuf = Buffer.from(signature, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (
    providedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return null;
  }
  return resolved;
}

function resolveMarkdownPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new MarkdownNoteError('path is required', 400);
  }
  const candidate = path.isAbsolute(trimmed)
    ? trimmed
    : path.resolve(resolvePyappHome(), trimmed);
  const resolved = path.resolve(candidate);
  if (!isMarkdownPath(resolved)) {
    throw new MarkdownNoteError(
      'Only .md / .markdown files are supported',
      400
    );
  }
  return resolved;
}

/** 允许的 Markdown 笔记根：数据目录笔记、输出目录笔记、知识库根 */
function allowedMarkdownRoots(): string[] {
  return [
    resolveDataSubDir('notebooks'),
    path.join(resolveOutputDir(), 'notebooks'),
    resolveKnowledgeDir(),
  ];
}

function isWithinAllowedMarkdownRoots(canonicalPath: string): boolean {
  return allowedMarkdownRoots().some((root) =>
    isPathWithin(root, canonicalPath)
  );
}

function pruneExpiredMarkdownGrants(now: number): void {
  for (const [grantPath, expiresAt] of externalMarkdownGrants) {
    if (expiresAt <= now) externalMarkdownGrants.delete(grantPath);
  }
}

function grantExternalMarkdownPath(canonicalPath: string): void {
  const now = Date.now();
  pruneExpiredMarkdownGrants(now);
  if (externalMarkdownGrants.size >= MAX_EXTERNAL_MD_GRANTS) {
    const oldest = externalMarkdownGrants.keys().next().value;
    if (oldest !== undefined) externalMarkdownGrants.delete(oldest);
  }
  externalMarkdownGrants.set(canonicalPath, now + externalMdGrantTtlMs);
}

function hasActiveMarkdownGrant(canonicalPath: string, now: number): boolean {
  const expiresAt = externalMarkdownGrants.get(canonicalPath);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    externalMarkdownGrants.delete(canonicalPath);
    return false;
  }
  return true;
}

async function assertMarkdownAllowed(
  canonicalPath: string,
  forWrite = false
): Promise<void> {
  if (isWithinAllowedMarkdownRoots(canonicalPath)) return;
  if (hasActiveMarkdownGrant(canonicalPath, Date.now())) return;
  throw new MarkdownNoteError(
    forWrite ? 'Markdown path is not writable' : 'Markdown path is not allowed',
    403
  );
}

async function canonicalizeExistingMarkdown(filePath: string): Promise<string> {
  try {
    return normalizeRealPath(await realpath(filePath));
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'ENOENT') {
      throw new MarkdownNoteError('Markdown file not found', 404);
    }
    throw err;
  }
}

function markdownErrorStatus(err: unknown): number {
  if (err instanceof MarkdownNoteError) return err.status;
  const code = (err as { code?: string } | null)?.code;
  if (code === 'ENOENT') return 404;
  if (code === 'EISDIR' || code === 'ENOTDIR') return 400;
  return 500;
}

function invalidMarkdownIdError(): MarkdownNoteError {
  return new MarkdownNoteError('Invalid markdown note id', 400);
}

async function readMarkdownDetail(filePath: string): Promise<NotebookDetail> {
  const canonicalPath = await canonicalizeExistingMarkdown(filePath);
  await assertMarkdownAllowed(canonicalPath);
  const info = await stat(canonicalPath);
  if (!info.isFile()) {
    throw new MarkdownNoteError('Markdown path is not a file', 400);
  }
  const content = await readFile(canonicalPath, 'utf8');
  const title = path.basename(canonicalPath).replace(/\.(md|markdown)$/i, '');
  return {
    id: markdownId(canonicalPath),
    title,
    preview: content
      .replace(/[#>*_`\-[\]()!]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120),
    updatedAt: info.mtime.toISOString(),
    path: canonicalPath,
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
  if (id.startsWith(MARKDOWN_ID_PREFIX)) {
    const markdownPath = decodeMarkdownId(id);
    if (!markdownPath) {
      sendError(res, invalidMarkdownIdError(), 400);
      return;
    }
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
      throw new MarkdownNoteError('path is required', 400);
    }
    const target = resolveMarkdownPath(body.path);
    const canonicalTarget = await canonicalizeExistingMarkdown(target);
    if (!isWithinAllowedMarkdownRoots(canonicalTarget)) {
      // 用户显式打开的外部 .md：必须是已存在的普通文件，登记短期授权后凭签名 id 读写
      const info = await stat(canonicalTarget);
      if (!info.isFile()) {
        throw new MarkdownNoteError('Markdown path is not a file', 400);
      }
      grantExternalMarkdownPath(canonicalTarget);
    }
    writeJson(res, 200, {
      notebook: await readMarkdownDetail(canonicalTarget),
    });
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
  if (id.startsWith(MARKDOWN_ID_PREFIX)) {
    const markdownPath = decodeMarkdownId(id);
    if (!markdownPath) {
      sendError(res, invalidMarkdownIdError(), 400);
      return;
    }
    try {
      const body = JSON.parse(await readRequestBody(req)) as {
        content?: unknown;
      };
      if (typeof body.content !== 'string') {
        throw new MarkdownNoteError('content is required', 400);
      }
      const canonicalPath = await canonicalizeExistingMarkdown(markdownPath);
      if (canonicalPath !== markdownPath) {
        throw new MarkdownNoteError(
          'Markdown path changed since the note was opened; reopen it',
          403
        );
      }
      await assertMarkdownAllowed(canonicalPath, true);
      await writeMarkdownFile(canonicalPath, body.content);
      writeJson(res, 200, {
        notebook: await readMarkdownDetail(canonicalPath),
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
  if (id.startsWith(MARKDOWN_ID_PREFIX)) {
    if (!decodeMarkdownId(id)) {
      sendError(res, invalidMarkdownIdError(), 400);
      return;
    }
    sendError(
      res,
      new MarkdownNoteError('Markdown files cannot be deleted here', 400),
      400
    );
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
