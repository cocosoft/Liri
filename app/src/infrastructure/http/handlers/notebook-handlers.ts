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
import { rename, stat } from 'fs/promises';
import { randomIdSuffix } from '@openliri/infra/utils/common';
import { notebookManager } from '@openliri/tool-code';
import {
  MarkdownCellImpl,
  type MarkdownCell,
  type NotebookImpl,
} from '@openliri/tool-office';
import { readRequestBody, sendError } from './handler-utils';
import {
  appendNoteAudit,
  assertExpectedRevision,
  assertMarkdownAllowed,
  canonicalizeExistingMarkdown,
  decodeMarkdownId,
  externalMarkdownGrants,
  grantExternalMarkdownPath,
  invalidateMarkdownDetailCache,
  invalidMarkdownIdError,
  isEditableAsNote,
  isNoteNotebook,
  isWithinAllowedMarkdownRoots,
  listMarkdownSummaries,
  listSnapshotsForKey,
  MARKDOWN_ID_PREFIX,
  markdownErrorStatus,
  MarkdownNoteError,
  migrateSnapshotKey,
  moveToTrash,
  normalizeNoteScope,
  normalizeNoteSource,
  normalizeNoteTags,
  NOTE_METADATA_KEY,
  noteKeyFor,
  parseNoteListOptions,
  readMarkdownDetail,
  readSnapshot,
  resolveMarkdownPath,
  snapshotKeyForId,
  toDetail,
  toSummary,
  upsertMarkdownTags,
  writeConflict,
  writeJson,
  writeMarkdownFile,
  writeSnapshot,
} from './notebook-store';

export {
  handleMoveNotebook,
  handleListNoteAudit,
  handleGetNotebookSettings,
  handleUpdateNotebookSettings,
  handleGetNotebookDigest,
  handleListNotebookStats,
  handleSearchNotebooks,
  handleListNotebookTrash,
  handlePurgeNotebookTrash,
  handleRestoreNotebookTrash,
} from './notebook-extra-handlers';
export type { NoteSearchHit } from './notebook-extra-handlers';
export {
  __expireMarkdownGrantsForTest,
  __resetMarkdownSecurityForTest,
} from './notebook-store';
export async function handleListNotebooks(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const options = parseNoteListOptions(req.url);
    const notebookSummaries = notebookManager.getNotebooks().map(toSummary);
    const markdownSummaries = await listMarkdownSummaries();
    const scoped = [...notebookSummaries, ...markdownSummaries]
      .filter((note) => !options.scope || note.scope === options.scope)
      .filter(
        (note) =>
          !options.tag ||
          note.tags.some((tag) => tag.toLowerCase() === options.tag)
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const total = scoped.length;
    const notebooks =
      options.limit !== undefined
        ? scoped.slice(options.offset, options.offset + options.limit)
        : scoped;
    writeJson(res, 200, { notebooks, total });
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
      source?: unknown;
      scope?: unknown;
      tags?: unknown;
    };
    const content = typeof body.content === 'string' ? body.content : '';
    const trimmedTitle =
      typeof body.title === 'string' ? body.title.trim() : '';
    const title = trimmedTitle || '未命名笔记';
    const notebook = notebookManager.createNotebook(title) as NotebookImpl;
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
        expectedRevision?: unknown;
        tags?: unknown;
      };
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
    const body = JSON.parse(await readRequestBody(req)) as {
      title?: unknown;
      content?: unknown;
      expectedRevision?: unknown;
      source?: unknown;
      scope?: unknown;
      tags?: unknown;
    };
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
    sendError(res, err);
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
    const body = JSON.parse(await readRequestBody(req)) as {
      ids?: unknown;
    };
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
    const markdownCells = notebook.cells.filter(
      (cell) => cell.type === 'markdown'
    ) as MarkdownCell[];
    if (markdownCells.length > 0) {
      markdownCells[0].content = snapshot.content;
      markdownCells[0].updatedAt = new Date();
    } else {
      notebook.addCell(
        new MarkdownCellImpl(
          `cell-${Date.now()}-${randomIdSuffix(9)}`,
          snapshot.content
        )
      );
    }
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
    const body = JSON.parse(await readRequestBody(req)) as {
      title?: unknown;
    };
    if (typeof body.title !== 'string' || body.title.trim().length === 0) {
      throw new MarkdownNoteError('title is required', 400);
    }
    const safeTitle = body.title
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
      .trim()
      .slice(0, 80);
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
    if (existsSync(targetPath)) {
      throw new MarkdownNoteError('Target note already exists', 409);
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
