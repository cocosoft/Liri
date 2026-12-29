/**
 * Notebook HTTP handlers — 笔记 / 笔记本 / Markdown 文件轻量读写接口
 *
 * 笔记以标准 .ipynb 落在 NotebookManager 的 notebooks 目录中；Markdown 文件
 * 通过签名 id 读写（外部路径需 open-md 登记短期授权）。覆盖前写快照、删除进回收站，
 * 更新可带 expectedRevision 做乐观并发。共享类型/存储辅助见 ./notebook-store。
 */
import type http from 'http';
import path from 'path';
import { existsSync } from 'fs';
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  unlink,
} from 'fs/promises';
import { randomIdSuffix } from '@openliri/infra/utils/common';
import { REQUEST_URL_PARSE_BASE } from '@openliri/kernel';
import { isPathWithin, resolveDataSubDir } from '@openliri/infra/environment';
import {
  filterNoteSearch,
  noteScopePriority,
  notebookManager,
} from '@openliri/tool-code';
import {
  MarkdownCellImpl,
  type MarkdownCell,
  type NotebookImpl,
} from '@openliri/tool-office';
import { readRequestBody, sendError } from './handler-utils';
import {
  allowedMarkdownRoots,
  appendNoteAudit,
  assertExpectedRevision,
  assertMarkdownAllowed,
  canonicalizeExistingMarkdown,
  decodeMarkdownId,
  externalMarkdownGrants,
  extractNoteFolderFromPath,
  getMarkdownDetailCacheStats,
  grantExternalMarkdownPath,
  invalidateMarkdownDetailCache,
  invalidMarkdownIdError,
  isEditableAsNote,
  isMarkdownPath,
  isNoteNotebook,
  isWithinAllowedMarkdownRoots,
  listMarkdownDetails,
  listMarkdownSummaries,
  listSnapshotsForKey,
  listTrashItems,
  MARKDOWN_ID_PREFIX,
  markdownErrorStatus,
  MarkdownNoteError,
  migrateSnapshotKey,
  moveFile,
  moveToTrash,
  normalizeNoteScope,
  normalizeNoteSource,
  normalizeNoteTags,
  normalizeRealPath,
  NOTE_AUDIT_FILE,
  NOTE_SCOPE_VALUES,
  NOTE_SOURCE_VALUES,
  notebooksDataRoot,
  NOTE_METADATA_KEY,
  NotebookSummary,
  noteContent,
  noteKeyFor,
  noteSearchMetrics,
  parseNoteListOptions,
  readMarkdownDetail,
  readSnapshot,
  readTrashItem,
  removeSnapshotsForTrashItem,
  resolveMarkdownPath,
  SAFE_ID_PATTERN,
  snapshotKeyForId,
  snapshotsRoot,
  toDetail,
  toMarkdownSummary,
  toSummary,
  trashMetaPath,
  trashRoot,
  upsertMarkdownTags,
  upsertMarkdownTitle,
  writeConflict,
  writeJson,
  writeMarkdownFile,
  writeSnapshot,
} from './notebook-store';
export {
  __expireMarkdownGrantsForTest,
  __resetMarkdownSecurityForTest,
} from './notebook-store';

/** 解析笔记写接口请求体：非法 JSON 或非普通对象统一返回 400 */
async function parseJsonObjectBody(
  req: http.IncomingMessage
): Promise<Record<string, unknown>> {
  const raw = await readRequestBody(req);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new MarkdownNoteError('Invalid JSON body', 400);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MarkdownNoteError('Request body must be a JSON object', 400);
  }
  return parsed as Record<string, unknown>;
}

/** 用整篇正文替换笔记的 Markdown 单元：首个单元写入新正文，移除其余旧单元 */
function replaceNotebookMarkdownContent(
  notebook: NotebookImpl,
  content: string
): void {
  const markdownCells = notebook.cells.filter(
    (cell) => cell.type === 'markdown'
  ) as MarkdownCell[];
  const [first, ...extra] = markdownCells;
  if (!first) {
    notebook.addCell(
      new MarkdownCellImpl(`cell-${Date.now()}-${randomIdSuffix(9)}`, content)
    );
    return;
  }
  first.content = content;
  first.updatedAt = new Date();
  for (const cell of extra) notebook.removeCell(cell.id);
}

function validateNoteWriteFields(body: Record<string, unknown>): void {
  if (body.title !== undefined && typeof body.title !== 'string') {
    throw new MarkdownNoteError('title must be a string', 400);
  }
  if (body.content !== undefined && typeof body.content !== 'string') {
    throw new MarkdownNoteError('content must be a string', 400);
  }
  if (
    body.tags !== undefined &&
    typeof body.tags !== 'string' &&
    !(
      Array.isArray(body.tags) &&
      body.tags.every((tag) => typeof tag === 'string')
    )
  ) {
    throw new MarkdownNoteError('tags must be a string or string array', 400);
  }
  if (
    body.source !== undefined &&
    (typeof body.source !== 'string' || !NOTE_SOURCE_VALUES.has(body.source))
  ) {
    throw new MarkdownNoteError('Invalid source', 400);
  }
  if (
    body.scope !== undefined &&
    (typeof body.scope !== 'string' || !NOTE_SCOPE_VALUES.has(body.scope))
  ) {
    throw new MarkdownNoteError('Invalid scope', 400);
  }
}

export async function handleListNotebooks(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const options = parseNoteListOptions(req.url);
    const notebookSummaries = notebookManager
      .getRefreshedNotebooks()
      .map(toSummary);
    const markdownSummaries = await listMarkdownSummaries();
    const scopedAll = [...notebookSummaries, ...markdownSummaries]
      .filter((note) => !options.scope || note.scope === options.scope)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const scoped = options.tag
      ? scopedAll.filter((note) =>
          note.tags.some((tag) => tag.toLowerCase() === options.tag)
        )
      : scopedAll;
    const total = scoped.length;
    const notebooks =
      options.limit !== undefined
        ? scoped.slice(options.offset, options.offset + options.limit)
        : options.offset > 0
          ? scoped.slice(options.offset)
          : scoped;
    const facets = {
      tags: Array.from(
        new Set(scopedAll.flatMap((note) => note.tags ?? []))
      ).sort((a, b) => a.localeCompare(b)),
      folders: Array.from(
        new Set(
          scopedAll
            .map((note) => extractNoteFolderFromPath(note.path))
            .filter((folder) => folder.length > 0)
        )
      ).sort((a, b) => a.localeCompare(b)),
    };
    writeJson(res, 200, { notebooks, total, facets });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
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
    const notebook = notebookManager.refreshNotebook(id);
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
    const body = await parseJsonObjectBody(req);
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
    const body = await parseJsonObjectBody(req);
    validateNoteWriteFields(body);
    const content = typeof body.content === 'string' ? body.content : '';
    const trimmedTitle =
      typeof body.title === 'string' ? body.title.trim() : '';
    const title = trimmedTitle || '未命名笔记';
    const notebook = notebookManager.createNotebook(title) as NotebookImpl;
    try {
      notebook.metadata = {
        ...notebook.metadata,
        [NOTE_METADATA_KEY]: true,
        liriSource: normalizeNoteSource(body.source),
        liriScope: normalizeNoteScope(body.scope),
        liriTags: normalizeNoteTags(body.tags),
      };
      notebook.addCell(
        new MarkdownCellImpl(`cell-${Date.now()}-${randomIdSuffix(9)}`, content)
      );
      notebookManager.saveNotebook(notebook);
    } catch (saveErr) {
      notebookManager.forgetNotebook(notebook.id);
      throw saveErr;
    }
    await appendNoteAudit({
      timestamp: Date.now(),
      action: 'create',
      target: {
        id: notebook.id,
        title: notebook.name,
        path: notebook.path,
        format: 'notebook',
      },
      result: 'success',
    });
    writeJson(res, 200, { notebook: toDetail(notebook) });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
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
      const body = await parseJsonObjectBody(req);
      validateNoteWriteFields(body);
      if (typeof body.content !== 'string') {
        throw new MarkdownNoteError('content is required', 400);
      }
      const expectedRevision = assertExpectedRevision(body.expectedRevision);
      const canonicalPath = await canonicalizeExistingMarkdown(markdownPath);
      if (canonicalPath !== markdownPath) {
        throw new MarkdownNoteError(
          'Markdown path changed since the note was opened; reopen it',
          403
        );
      }
      await assertMarkdownAllowed(canonicalPath, true);
      const current = await readMarkdownDetail(canonicalPath);
      if (
        expectedRevision !== undefined &&
        expectedRevision !== current.revision
      ) {
        await appendNoteAudit({
          timestamp: Date.now(),
          action: 'conflict',
          target: {
            id,
            title: current.title,
            path: canonicalPath,
            format: 'markdown',
          },
          result: 'failure',
          reason: 'expectedRevision mismatch',
        });
        writeConflict(res, current);
        return;
      }
      await writeSnapshot(noteKeyFor('md', canonicalPath), {
        title: current.title,
        content: current.content,
        format: 'markdown',
        path: canonicalPath,
      });
      const nextContent =
        body.tags !== undefined
          ? upsertMarkdownTags(body.content, normalizeNoteTags(body.tags))
          : body.content;
      await writeMarkdownFile(canonicalPath, nextContent);
      const updatedDetail = await readMarkdownDetail(canonicalPath);
      await appendNoteAudit({
        timestamp: Date.now(),
        action: 'update',
        target: {
          id,
          title: updatedDetail.title,
          path: canonicalPath,
          format: 'markdown',
        },
        result: 'success',
      });
      writeJson(res, 200, {
        notebook: updatedDetail,
      });
    } catch (err) {
      sendError(res, err, markdownErrorStatus(err));
    }
    return;
  }
  try {
    const notebook = notebookManager.refreshNotebook(id) as
      | NotebookImpl
      | undefined;
    if (!notebook) {
      sendError(res, new Error('Notebook not found'), 404);
      return;
    }
    const body = await parseJsonObjectBody(req);
    validateNoteWriteFields(body);
    const expectedRevision = assertExpectedRevision(body.expectedRevision);
    const current = toDetail(notebook);
    if (
      expectedRevision !== undefined &&
      expectedRevision !== current.revision
    ) {
      await appendNoteAudit({
        timestamp: Date.now(),
        action: 'conflict',
        target: {
          id: notebook.id,
          title: current.title,
          path: notebook.path,
          format: 'notebook',
        },
        result: 'failure',
        reason: 'expectedRevision mismatch',
      });
      writeConflict(res, current);
      return;
    }
    if (typeof body.content === 'string' && !isEditableAsNote(notebook)) {
      sendError(
        res,
        new Error('Notebook contains code cells; edit it via notebook tool'),
        400
      );
      return;
    }
    await writeSnapshot(noteKeyFor('notebook', notebook.id), {
      title: current.title,
      content: current.content,
      format: 'notebook',
      path: notebook.path,
    });
    if (
      body.source !== undefined ||
      body.scope !== undefined ||
      body.tags !== undefined
    ) {
      notebook.metadata = {
        ...notebook.metadata,
        ...(body.source !== undefined
          ? { liriSource: normalizeNoteSource(body.source) }
          : {}),
        ...(body.scope !== undefined
          ? { liriScope: normalizeNoteScope(body.scope) }
          : {}),
        ...(body.tags !== undefined
          ? { liriTags: normalizeNoteTags(body.tags) }
          : {}),
      };
    }
    if (typeof body.title === 'string' && body.title.trim().length > 0) {
      notebook.name = body.title.trim();
    }
    if (typeof body.content === 'string') {
      replaceNotebookMarkdownContent(notebook, body.content);
    }
    notebook.updatedAt = new Date();
    notebookManager.saveNotebook(notebook);
    const updatedDetail = toDetail(notebook);
    await appendNoteAudit({
      timestamp: Date.now(),
      action: 'update',
      target: {
        id: notebook.id,
        title: updatedDetail.title,
        path: notebook.path,
        format: 'notebook',
      },
      result: 'success',
    });
    writeJson(res, 200, { notebook: updatedDetail });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
  }
}

async function deleteNoteInternal(id: string): Promise<string | undefined> {
  if (id.startsWith(MARKDOWN_ID_PREFIX)) {
    const markdownPath = decodeMarkdownId(id);
    if (!markdownPath) throw invalidMarkdownIdError();
    const canonicalPath = await canonicalizeExistingMarkdown(markdownPath);
    if (canonicalPath !== markdownPath) {
      throw new MarkdownNoteError(
        'Markdown path changed since the note was opened; reopen it',
        403
      );
    }
    await assertMarkdownAllowed(canonicalPath, true);
    const current = await readMarkdownDetail(canonicalPath);
    await writeSnapshot(noteKeyFor('md', canonicalPath), {
      title: current.title,
      content: current.content,
      format: 'markdown',
      path: canonicalPath,
    });
    const trash = await moveToTrash(
      {
        format: 'markdown',
        title: current.title,
        originalPath: canonicalPath,
        notebookId: id,
      },
      canonicalPath
    );
    invalidateMarkdownDetailCache(canonicalPath);
    await appendNoteAudit({
      timestamp: Date.now(),
      action: 'delete',
      target: {
        id,
        title: current.title,
        path: canonicalPath,
        format: 'markdown',
      },
      result: 'success',
    });
    return trash.trashId;
  }
  const notebook = notebookManager.refreshNotebook(id);
  if (!notebook) throw new MarkdownNoteError('Notebook not found', 404);
  if (!isNoteNotebook(notebook)) {
    throw new MarkdownNoteError(
      'Only notes created from the Notes page can be deleted here',
      400
    );
  }
  const current = toDetail(notebook);
  await writeSnapshot(noteKeyFor('notebook', notebook.id), {
    title: current.title,
    content: current.content,
    format: 'notebook',
    path: notebook.path,
  });
  let trashId: string | undefined;
  if (notebook.path && existsSync(notebook.path)) {
    const trash = await moveToTrash(
      {
        format: 'notebook',
        title: current.title,
        originalPath: notebook.path,
        notebookId: notebook.id,
      },
      notebook.path
    );
    trashId = trash.trashId;
  }
  notebookManager.forgetNotebook(notebook.id);
  await appendNoteAudit({
    timestamp: Date.now(),
    action: 'delete',
    target: {
      id: notebook.id,
      title: current.title,
      path: notebook.path,
      format: 'notebook',
    },
    result: 'success',
  });
  return trashId;
}

export async function handleDeleteNotebook(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  id: string
): Promise<void> {
  try {
    const trashId = await deleteNoteInternal(id);
    writeJson(res, 200, { success: true, trashId });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
  }
}

/** 批量删除笔记（逐项执行，成功/失败分别返回；上限 100 条） */
export async function handleBatchDeleteNotebooks(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await parseJsonObjectBody(req);
    if (
      !Array.isArray(body.ids) ||
      body.ids.length === 0 ||
      body.ids.some((id) => typeof id !== 'string')
    ) {
      throw new MarkdownNoteError('ids must be a non-empty string array', 400);
    }
    if (body.ids.length > 100) {
      throw new MarkdownNoteError('Too many ids (max 100)', 400);
    }
    const deleted: string[] = [];
    const failed: Array<{ id: string; message: string }> = [];
    for (const id of body.ids as string[]) {
      try {
        await deleteNoteInternal(id);
        deleted.push(id);
      } catch (err) {
        // @ignore-catch — 单条删除失败汇总到 failed 列表并随响应返回
        failed.push({
          id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    writeJson(res, 200, { deleted, failed });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
  }
}

export async function handleListSnapshots(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  id: string
): Promise<void> {
  try {
    const key = snapshotKeyForId(id);
    writeJson(res, 200, { snapshots: await listSnapshotsForKey(key) });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
  }
}

export async function handleRestoreSnapshot(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  id: string,
  snapshotId: string
): Promise<void> {
  try {
    const key = snapshotKeyForId(id);
    const snapshot = await readSnapshot(key, snapshotId);
    if (id.startsWith(MARKDOWN_ID_PREFIX)) {
      const markdownPath = decodeMarkdownId(id);
      if (!markdownPath) throw invalidMarkdownIdError();
      const canonicalPath = await canonicalizeExistingMarkdown(markdownPath);
      if (canonicalPath !== markdownPath) {
        throw new MarkdownNoteError(
          'Markdown path changed since the note was opened; reopen it',
          403
        );
      }
      await assertMarkdownAllowed(canonicalPath, true);
      const current = await readMarkdownDetail(canonicalPath);
      await writeSnapshot(key, {
        title: current.title,
        content: current.content,
        format: 'markdown',
        path: canonicalPath,
      });
      await writeMarkdownFile(canonicalPath, snapshot.content);
      const restoredDetail = await readMarkdownDetail(canonicalPath);
      await appendNoteAudit({
        timestamp: Date.now(),
        action: 'restore-snapshot',
        target: {
          id,
          title: restoredDetail.title,
          path: canonicalPath,
          format: 'markdown',
        },
        result: 'success',
      });
      writeJson(res, 200, {
        notebook: restoredDetail,
      });
      return;
    }
    const notebook = notebookManager.refreshNotebook(id) as
      | NotebookImpl
      | undefined;
    if (!notebook) throw new MarkdownNoteError('Notebook not found', 404);
    if (!isEditableAsNote(notebook)) {
      throw new MarkdownNoteError(
        'Notebook contains code cells; restore via notebook tool',
        400
      );
    }
    const current = toDetail(notebook);
    await writeSnapshot(key, {
      title: current.title,
      content: current.content,
      format: 'notebook',
      path: notebook.path,
    });
    if (snapshot.title) notebook.name = snapshot.title;
    replaceNotebookMarkdownContent(notebook, snapshot.content);
    notebook.updatedAt = new Date();
    notebookManager.saveNotebook(notebook);
    const snapshotDetail = toDetail(notebook);
    await appendNoteAudit({
      timestamp: Date.now(),
      action: 'restore-snapshot',
      target: {
        id: notebook.id,
        title: snapshotDetail.title,
        path: notebook.path,
        format: 'notebook',
      },
      result: 'success',
    });
    writeJson(res, 200, { notebook: snapshotDetail });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
  }
}

/** 重命名 Markdown 笔记（同目录内移动文件；不改正文，保留扩展名） */
export async function handleRenameNotebook(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  id: string
): Promise<void> {
  try {
    if (!id.startsWith(MARKDOWN_ID_PREFIX)) {
      throw new MarkdownNoteError(
        'Only markdown notes support rename here; use update for notebooks',
        400
      );
    }
    const markdownPath = decodeMarkdownId(id);
    if (!markdownPath) throw invalidMarkdownIdError();
    const body = await parseJsonObjectBody(req);
    if (typeof body.title !== 'string' || body.title.trim().length === 0) {
      throw new MarkdownNoteError('title is required', 400);
    }
    const safeTitle = Array.from(
      body.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim()
    )
      .slice(0, 80)
      .join('');
    if (!safeTitle) throw new MarkdownNoteError('Invalid title', 400);

    const canonicalPath = await canonicalizeExistingMarkdown(markdownPath);
    if (canonicalPath !== markdownPath) {
      throw new MarkdownNoteError(
        'Markdown path changed since the note was opened; reopen it',
        403
      );
    }
    await assertMarkdownAllowed(canonicalPath, true);
    const current = await readMarkdownDetail(canonicalPath);
    const ext = path.extname(canonicalPath) || '.md';
    const targetPath = path.resolve(
      path.dirname(canonicalPath),
      `${safeTitle}${ext}`
    );
    if (targetPath === canonicalPath) {
      writeJson(res, 200, { notebook: current });
      return;
    }
    let caseOnlyRename = false;
    if (existsSync(targetPath)) {
      const existingTarget = await canonicalizeExistingMarkdown(targetPath);
      if (existingTarget.toLowerCase() !== canonicalPath.toLowerCase()) {
        throw new MarkdownNoteError('Target note already exists', 409);
      }
      caseOnlyRename = true;
    }
    await writeSnapshot(noteKeyFor('md', canonicalPath), {
      title: current.title,
      content: current.content,
      format: 'markdown',
      path: canonicalPath,
    });
    if (caseOnlyRename) {
      const tempPath = path.resolve(
        path.dirname(canonicalPath),
        `.rename-${Date.now()}-${randomIdSuffix(6)}${ext}`
      );
      await rename(canonicalPath, tempPath);
      try {
        await rename(tempPath, targetPath);
      } catch (err) {
        try {
          await rename(tempPath, canonicalPath);
        } catch {
          // @ignore-catch — 回滚失败不覆盖原始重命名错误
        }
        throw err;
      }
    } else {
      await rename(canonicalPath, targetPath);
    }
    const nextContent = upsertMarkdownTitle(current.content, safeTitle);
    if (nextContent !== current.content) {
      await writeMarkdownFile(targetPath, nextContent);
    }
    invalidateMarkdownDetailCache(canonicalPath);
    invalidateMarkdownDetailCache(targetPath);
    await migrateSnapshotKey(
      noteKeyFor('md', canonicalPath),
      noteKeyFor('md', targetPath)
    );
    if (!isWithinAllowedMarkdownRoots(targetPath)) {
      // 外部已授权文件在同目录重命名后延续短期授权
      grantExternalMarkdownPath(targetPath);
      externalMarkdownGrants.delete(canonicalPath);
    }
    const renamed = await readMarkdownDetail(targetPath);
    await appendNoteAudit({
      timestamp: Date.now(),
      action: 'rename',
      target: {
        id: renamed.id,
        title: renamed.title,
        path: targetPath,
        format: 'markdown',
      },
      result: 'success',
    });
    writeJson(res, 200, { notebook: renamed });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
  }
}

function normalizeNoteFolder(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new MarkdownNoteError('folder must be a string', 400);
  }
  const normalized = raw.replace(/\\/g, '/').trim();
  if (!normalized) return '';
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new MarkdownNoteError('folder must be a relative path', 400);
  }
  const parts = normalized
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== '.');
  if (parts.length > 5) {
    throw new MarkdownNoteError('folder too deep (max 5 levels)', 400);
  }
  const safeParts: string[] = [];
  for (const part of parts) {
    if (part === '..') {
      throw new MarkdownNoteError('Invalid folder path', 400);
    }
    const cleaned = part.replace(/[<>:"|?*\u0000-\u001f]/g, '').trim();
    if (!cleaned) {
      throw new MarkdownNoteError('Invalid folder segment', 400);
    }
    if (Array.from(cleaned).length > 80) {
      throw new MarkdownNoteError('folder segment too long (max 80)', 400);
    }
    safeParts.push(cleaned);
  }
  const joined = safeParts.join(path.sep);
  if (Array.from(joined).length > 200) {
    throw new MarkdownNoteError('folder too long (max 200)', 400);
  }
  return joined;
}

/** 移动 Markdown 笔记到同根目录下的子文件夹（创建缺失目录；拒绝穿越/越界） */
export async function handleMoveNotebook(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  id: string
): Promise<void> {
  try {
    if (!id.startsWith(MARKDOWN_ID_PREFIX)) {
      throw new MarkdownNoteError('Only markdown notes support move here', 400);
    }
    const markdownPath = decodeMarkdownId(id);
    if (!markdownPath) throw invalidMarkdownIdError();
    const body = await parseJsonObjectBody(req);
    const folder = normalizeNoteFolder(body.folder);
    const canonicalPath = await canonicalizeExistingMarkdown(markdownPath);
    if (canonicalPath !== markdownPath) {
      throw new MarkdownNoteError(
        'Markdown path changed since the note was opened; reopen it',
        403
      );
    }
    await assertMarkdownAllowed(canonicalPath, true);
    const root = allowedMarkdownRoots().find((candidate) =>
      isPathWithin(candidate, canonicalPath)
    );
    if (!root) {
      throw new MarkdownNoteError(
        'Only notes inside allowed roots can be moved',
        403
      );
    }
    const rootReal = normalizeRealPath(await realpath(root));
    const targetDir = path.resolve(rootReal, folder);
    if (!isPathWithin(rootReal, targetDir)) {
      // 统一 realpath 判定后，父级符号链接越界会在创建目录前直接命中 ⇒ 与既有 403 口径一致
      throw new MarkdownNoteError('Invalid folder path', 403);
    }
    let existingDir = targetDir;
    while (!existsSync(existingDir)) {
      const parent = path.dirname(existingDir);
      if (parent === existingDir) break;
      existingDir = parent;
    }
    const existingDirReal = normalizeRealPath(await realpath(existingDir));
    if (!isPathWithin(rootReal, existingDirReal)) {
      throw new MarkdownNoteError('Invalid folder path', 403);
    }
    if (!(await stat(existingDir)).isDirectory()) {
      throw new MarkdownNoteError('Target folder is not a directory', 409);
    }
    const current = await readMarkdownDetail(canonicalPath);
    const resolvedTargetDir = existsSync(targetDir)
      ? normalizeRealPath(await realpath(targetDir))
      : targetDir;
    const targetPath = path.resolve(
      resolvedTargetDir,
      path.basename(canonicalPath)
    );
    if (targetPath === canonicalPath) {
      writeJson(res, 200, { notebook: current });
      return;
    }
    if (existsSync(targetPath)) {
      throw new MarkdownNoteError('Target note already exists', 409);
    }
    await mkdir(targetDir, { recursive: true });
    const targetDirReal = normalizeRealPath(await realpath(targetDir));
    if (!isPathWithin(rootReal, targetDirReal)) {
      throw new MarkdownNoteError('Invalid folder path', 403);
    }
    await writeSnapshot(noteKeyFor('md', canonicalPath), {
      title: current.title,
      content: current.content,
      format: 'markdown',
      path: canonicalPath,
    });
    await rename(canonicalPath, targetPath);
    invalidateMarkdownDetailCache(canonicalPath);
    invalidateMarkdownDetailCache(targetPath);
    await migrateSnapshotKey(
      noteKeyFor('md', canonicalPath),
      noteKeyFor('md', targetPath)
    );
    const moved = await readMarkdownDetail(targetPath);
    await appendNoteAudit({
      timestamp: Date.now(),
      action: 'move',
      target: {
        id: moved.id,
        title: moved.title,
        path: targetPath,
        format: 'markdown',
      },
      result: 'success',
    });
    writeJson(res, 200, { notebook: moved });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
  }
}

/** 读取最近笔记审计日志（新的在前；损坏行跳过） */
export async function handleListNoteAudit(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string
): Promise<void> {
  try {
    const parsedUrl = new URL(url, REQUEST_URL_PARSE_BASE);
    const limitParam = parsedUrl.searchParams.get('limit');
    let limit = 50;
    if (limitParam !== null && limitParam !== '') {
      const value = Number(limitParam);
      if (!Number.isInteger(value) || value <= 0) {
        throw new MarkdownNoteError('limit must be a positive integer', 400);
      }
      limit = Math.min(value, 500);
    }
    const auditPath = path.join(resolveDataSubDir(''), NOTE_AUDIT_FILE);
    if (!existsSync(auditPath)) {
      writeJson(res, 200, { entries: [] });
      return;
    }
    const raw = await readFile(auditPath, 'utf8');
    const entries: unknown[] = [];
    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
    for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
      try {
        const parsed: unknown = JSON.parse(lines[i]);
        if (
          parsed === null ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed)
        ) {
          continue;
        }
        entries.push(parsed);
      } catch {
        // @ignore-catch — 损坏的审计行跳过
      }
    }
    writeJson(res, 200, { entries });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
  }
}

async function countStoredSnapshots(): Promise<number> {
  if (!existsSync(snapshotsRoot())) return 0;
  let total = 0;
  try {
    const dirs = await readdir(snapshotsRoot(), { withFileTypes: true });
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      try {
        total += (await listSnapshotsForKey(dir.name)).length;
      } catch {
        // @ignore-catch — 单个笔记的快照目录不可读跳过
      }
    }
  } catch {
    // @ignore-catch — 快照根目录不可读按 0 计
  }
  return total;
}

interface NoteAutoCaptureSettings {
  enabled: boolean;
  useLlm: boolean;
  maxNotes: number;
}

async function readAutoCaptureSettings(): Promise<NoteAutoCaptureSettings> {
  const { configManager } = await import('@openliri/infra/config');
  const maxRaw = configManager.getValue<number>(
    'notes.autoCapture.maxNotes',
    50
  );
  return {
    enabled:
      configManager.getValue<boolean>('notes.autoCapture.enabled', false) ===
      true,
    useLlm:
      configManager.getValue<boolean>('notes.autoCapture.useLlm', false) ===
      true,
    maxNotes:
      typeof maxRaw === 'number' && Number.isFinite(maxRaw) && maxRaw >= 1
        ? Math.min(1000, Math.floor(maxRaw))
        : 50,
  };
}

export async function handleGetNotebookSettings(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    writeJson(res, 200, {
      settings: { autoCapture: await readAutoCaptureSettings() },
    });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
  }
}

export async function handleUpdateNotebookSettings(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await parseJsonObjectBody(req);
    if (
      !body.autoCapture ||
      typeof body.autoCapture !== 'object' ||
      Array.isArray(body.autoCapture)
    ) {
      throw new MarkdownNoteError('autoCapture settings are required', 400);
    }
    const raw = body.autoCapture as Record<string, unknown>;
    let enabled: boolean | undefined;
    let useLlm: boolean | undefined;
    let maxNotes: number | undefined;
    if (raw.enabled !== undefined) {
      if (typeof raw.enabled !== 'boolean') {
        throw new MarkdownNoteError('autoCapture.enabled must be boolean', 400);
      }
      enabled = raw.enabled;
    }
    if (raw.useLlm !== undefined) {
      if (typeof raw.useLlm !== 'boolean') {
        throw new MarkdownNoteError('autoCapture.useLlm must be boolean', 400);
      }
      useLlm = raw.useLlm;
    }
    if (raw.maxNotes !== undefined) {
      if (
        typeof raw.maxNotes !== 'number' ||
        !Number.isFinite(raw.maxNotes) ||
        !Number.isInteger(raw.maxNotes) ||
        raw.maxNotes < 1 ||
        raw.maxNotes > 1000
      ) {
        throw new MarkdownNoteError(
          'autoCapture.maxNotes must be an integer between 1 and 1000',
          400
        );
      }
      maxNotes = raw.maxNotes;
    }
    const { configManager } = await import('@openliri/infra/config');
    if (enabled !== undefined) {
      configManager.setConfigValue('notes.autoCapture.enabled', enabled);
    }
    if (useLlm !== undefined) {
      configManager.setConfigValue('notes.autoCapture.useLlm', useLlm);
    }
    if (maxNotes !== undefined) {
      configManager.setConfigValue('notes.autoCapture.maxNotes', maxNotes);
    }
    writeJson(res, 200, {
      settings: { autoCapture: await readAutoCaptureSettings() },
    });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
  }
}

export async function handleGetNotebookDigest(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsedUrl = new URL(req.url ?? '/', REQUEST_URL_PARSE_BASE);
    const limitParam = parsedUrl.searchParams.get('limit');
    let limit = 50;
    if (limitParam !== null && limitParam !== '') {
      const value = Number(limitParam);
      if (!Number.isInteger(value) || value <= 0) {
        throw new MarkdownNoteError('limit must be a positive integer', 400);
      }
      limit = Math.min(500, value);
    }
    const summaries = [
      ...notebookManager.getRefreshedNotebooks().map(toSummary),
      ...(await listMarkdownSummaries()),
    ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const entries = summaries.slice(0, limit).map((summary) => ({
      id: summary.id,
      title: summary.title,
      summary: summary.preview,
      tags: summary.tags,
      scope: summary.scope,
      source: summary.source,
      updatedAt: summary.updatedAt,
      path: summary.path,
      format: summary.format,
    }));
    writeJson(res, 200, { entries, total: summaries.length });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
  }
}

export async function handleListNotebookStats(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const notebookSummaries = notebookManager
      .getRefreshedNotebooks()
      .map(toSummary);
    const markdownSummaries = await listMarkdownSummaries();
    const all = [...notebookSummaries, ...markdownSummaries];
    const byFormat: Record<string, number> = {};
    const bySource: Record<string, number> = {};
    const byScope: Record<string, number> = {};
    for (const note of all) {
      byFormat[note.format] = (byFormat[note.format] ?? 0) + 1;
      bySource[note.source] = (bySource[note.source] ?? 0) + 1;
      byScope[note.scope] = (byScope[note.scope] ?? 0) + 1;
    }
    const trash = await listTrashItems();
    const snapshots = await countStoredSnapshots();
    const avgSearchMs =
      noteSearchMetrics.count > 0
        ? Math.round(
            (noteSearchMetrics.totalMs / noteSearchMetrics.count) * 100
          ) / 100
        : 0;
    writeJson(res, 200, {
      stats: {
        total: all.length,
        byFormat,
        bySource,
        byScope,
        trashed: trash.length,
        snapshots,
        autoNotes: bySource['auto-memory'] ?? 0,
        cache: getMarkdownDetailCacheStats(),
        search: {
          count: noteSearchMetrics.count,
          avgMs: avgSearchMs,
          lastMs: noteSearchMetrics.lastMs,
        },
      },
    });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
  }
}

export interface NoteSearchHit extends NotebookSummary {
  snippet?: string;
}

/**
 * 服务端笔记搜索：覆盖 `.ipynb` 笔记、允许根内 Markdown 与知识库速记，
 * 命中标题或正文时返回摘要与正文片段。
 */
export async function handleSearchNotebooks(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string
): Promise<void> {
  const startedAt = Date.now();
  try {
    const parsedUrl = new URL(url, REQUEST_URL_PARSE_BASE);
    const query = (parsedUrl.searchParams.get('q') ?? '').trim();
    if (!query) throw new MarkdownNoteError('q is required', 400);
    const options = parseNoteListOptions(url);
    const entries: Array<{ summary: NotebookSummary; content: string }> = [];
    for (const notebook of notebookManager.getRefreshedNotebooks()) {
      entries.push({
        summary: toSummary(notebook),
        content: noteContent(notebook),
      });
    }
    for (const detail of await listMarkdownDetails()) {
      entries.push({
        summary: toMarkdownSummary(detail),
        content: detail.content,
      });
    }
    const candidates = entries
      .filter(
        ({ summary }) => !options.scope || summary.scope === options.scope
      )
      .filter(
        ({ summary }) =>
          !options.tag ||
          summary.tags.some((tag) => tag.toLowerCase() === options.tag)
      )
      .map(({ summary, content }) => ({
        summary,
        title: summary.title,
        content,
      }))
      .sort(
        (a, b) =>
          noteScopePriority(b.summary.scope) -
          noteScopePriority(a.summary.scope)
      );
    const hits: NoteSearchHit[] = filterNoteSearch(
      query,
      candidates,
      options.limit ?? 20,
      options.offset ?? 0
    ).map(({ summary, snippet }) => ({
      ...summary,
      ...(snippet ? { snippet } : {}),
    }));
    const elapsed = Math.max(0, Date.now() - startedAt);
    noteSearchMetrics.count += 1;
    noteSearchMetrics.totalMs += elapsed;
    noteSearchMetrics.lastMs = elapsed;
    writeJson(res, 200, { notes: hits });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
  }
}

export async function handleListNotebookTrash(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    writeJson(res, 200, { trash: await listTrashItems() });
  } catch (err) {
    sendError(res, err);
  }
}

/** 永久删除回收站条目（指定 trashId 或清空回收站） */
export async function handlePurgeNotebookTrash(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  trashId?: string
): Promise<void> {
  try {
    if (trashId !== undefined) {
      if (!SAFE_ID_PATTERN.test(trashId)) {
        throw new MarkdownNoteError('Invalid trashId', 400);
      }
      const meta = await readTrashItem(trashId);
      if (existsSync(meta.trashFilePath)) await unlink(meta.trashFilePath);
      if (existsSync(trashMetaPath(trashId))) {
        await unlink(trashMetaPath(trashId));
      }
      await removeSnapshotsForTrashItem(meta);
      await appendNoteAudit({
        timestamp: Date.now(),
        action: 'purge-trash',
        target: {
          id: meta.notebookId,
          title: meta.title,
          path: meta.originalPath,
          format: meta.format,
        },
        result: 'success',
      });
      writeJson(res, 200, { success: true });
      return;
    }
    const items = await listTrashItems();
    let purged = 0;
    const protectedPaths = new Set<string>();
    for (const meta of items) {
      try {
        if (existsSync(meta.trashFilePath)) await unlink(meta.trashFilePath);
        if (existsSync(trashMetaPath(meta.trashId))) {
          await unlink(trashMetaPath(meta.trashId));
        }
        await removeSnapshotsForTrashItem(meta);
        await appendNoteAudit({
          timestamp: Date.now(),
          action: 'purge-trash',
          target: {
            id: meta.notebookId,
            title: meta.title,
            path: meta.originalPath,
            format: meta.format,
          },
          result: 'success',
        });
        purged += 1;
      } catch {
        // @ignore-catch — 单条清理失败不阻断其余条目，但保留其 meta/data 供重试
        protectedPaths.add(path.resolve(meta.trashFilePath));
        protectedPaths.add(path.resolve(trashMetaPath(meta.trashId)));
      }
    }
    const trashDir = trashRoot();
    if (existsSync(trashDir)) {
      let residualNames: string[] = [];
      try {
        residualNames = await readdir(trashDir);
      } catch {
        // @ignore-catch — 回收站目录不可读时跳过残留清理
      }
      for (const name of residualNames) {
        const residualPath = path.join(trashDir, name);
        if (protectedPaths.has(path.resolve(residualPath))) continue;
        try {
          const info = await stat(residualPath);
          if (info.isFile()) await unlink(residualPath);
        } catch {
          // @ignore-catch — 单个残留文件清理失败不阻断其余条目
        }
      }
    }
    writeJson(res, 200, { success: true, purged });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
  }
}

export async function handleRestoreNotebookTrash(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await parseJsonObjectBody(req);
    const meta = await readTrashItem(body.trashId);
    if (!existsSync(meta.trashFilePath)) {
      throw new MarkdownNoteError('Trash file not found', 404);
    }
    const trashFileInfo = await stat(meta.trashFilePath);
    if (!trashFileInfo.isFile()) {
      throw new MarkdownNoteError('Trash file is not a file', 400);
    }
    if (existsSync(meta.originalPath)) {
      throw new MarkdownNoteError('Original path already exists', 409);
    }
    if (meta.format === 'markdown') {
      if (
        !isMarkdownPath(meta.originalPath) ||
        !path.isAbsolute(meta.originalPath) ||
        path.resolve(meta.originalPath) !== meta.originalPath
      ) {
        throw new MarkdownNoteError('Invalid markdown trash entry', 400);
      }
      if (!isWithinAllowedMarkdownRoots(meta.originalPath)) {
        const signedPath = decodeMarkdownId(meta.notebookId ?? '');
        if (signedPath === meta.originalPath) {
          grantExternalMarkdownPath(meta.originalPath);
        }
      }
      await assertMarkdownAllowed(meta.originalPath, true);
      await moveFile(meta.trashFilePath, meta.originalPath);
      await unlink(trashMetaPath(meta.trashId));
      invalidateMarkdownDetailCache(meta.originalPath);
      const restoredDetail = await readMarkdownDetail(meta.originalPath);
      await appendNoteAudit({
        timestamp: Date.now(),
        action: 'restore-trash',
        target: {
          id: meta.notebookId,
          title: restoredDetail.title,
          path: meta.originalPath,
          format: 'markdown',
        },
        result: 'success',
      });
      writeJson(res, 200, {
        success: true,
        notebook: restoredDetail,
      });
      return;
    }
    if (
      path.extname(meta.originalPath).toLowerCase() !== '.ipynb' ||
      !path.isAbsolute(meta.originalPath) ||
      path.resolve(meta.originalPath) !== meta.originalPath ||
      !isPathWithin(notebooksDataRoot(), meta.originalPath)
    ) {
      throw new MarkdownNoteError('Invalid notebook trash entry', 400);
    }
    await moveFile(meta.trashFilePath, meta.originalPath);
    await unlink(trashMetaPath(meta.trashId));
    const restored = notebookManager.openNotebook(meta.originalPath);
    const restoredDetail = toDetail(restored);
    await appendNoteAudit({
      timestamp: Date.now(),
      action: 'restore-trash',
      target: {
        id: restored.id,
        title: restoredDetail.title,
        path: meta.originalPath,
        format: 'notebook',
      },
      result: 'success',
    });
    writeJson(res, 200, { success: true, notebook: restoredDetail });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
  }
}
