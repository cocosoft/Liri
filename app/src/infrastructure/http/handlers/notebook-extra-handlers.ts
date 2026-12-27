/**
 * Notebook 移动/审计/设置/搜索/回收站 HTTP handlers（P2 切片 17 / issue #1570 自 notebook-handlers.ts 抽出）
 */ import type http from 'http';
import path from 'path';
import { existsSync } from 'fs';
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  unlink,
} from 'fs/promises';
import { REQUEST_URL_PARSE_BASE } from '@openliri/kernel';
import { isPathWithin, resolveDataSubDir } from '@openliri/infra/environment';
import {
  filterNoteSearch,
  noteScopePriority,
  notebookManager,
} from '@openliri/tool-code';
import { readRequestBody, sendError } from './handler-utils';
import {
  allowedMarkdownRoots,
  appendNoteAudit,
  assertMarkdownAllowed,
  canonicalizeExistingMarkdown,
  decodeMarkdownId,
  getMarkdownDetailCacheStats,
  invalidateMarkdownDetailCache,
  invalidMarkdownIdError,
  listMarkdownDetails,
  listMarkdownSummaries,
  listTrashItems,
  MARKDOWN_ID_PREFIX,
  markdownErrorStatus,
  MarkdownNoteError,
  migrateSnapshotKey,
  moveFile,
  normalizeRealPath,
  NOTE_AUDIT_FILE,
  NotebookSummary,
  noteContent,
  noteKeyFor,
  noteSearchMetrics,
  parseNoteListOptions,
  readMarkdownDetail,
  readTrashItem,
  SAFE_ID_PATTERN,
  snapshotsRoot,
  toDetail,
  toMarkdownSummary,
  toSummary,
  trashMetaPath,
  writeJson,
  writeSnapshot,
} from './notebook-store';

function normalizeNoteFolder(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new MarkdownNoteError('folder must be a string', 400);
  }
  const normalized = raw.replace(/\\/g, '/').trim();
  if (!normalized) return '';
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
    safeParts.push(cleaned);
  }
  return safeParts.join(path.sep);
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
    const body = JSON.parse(await readRequestBody(req)) as {
      folder?: unknown;
    };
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
      throw new MarkdownNoteError('Invalid folder path', 400);
    }
    if (existsSync(targetDir)) {
      const targetDirReal = normalizeRealPath(await realpath(targetDir));
      if (!isPathWithin(rootReal, targetDirReal)) {
        throw new MarkdownNoteError('Invalid folder path', 403);
      }
    }
    const current = await readMarkdownDetail(canonicalPath);
    const targetPath = path.resolve(targetDir, path.basename(canonicalPath));
    if (targetPath === canonicalPath) {
      writeJson(res, 200, { notebook: current });
      return;
    }
    if (existsSync(targetPath)) {
      throw new MarkdownNoteError('Target note already exists', 409);
    }
    await mkdir(targetDir, { recursive: true });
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
    const limitRaw = Number(parsedUrl.searchParams.get('limit') ?? '50');
    const limit =
      Number.isFinite(limitRaw) && limitRaw > 0
        ? Math.min(Math.floor(limitRaw), 500)
        : 50;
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
        entries.push(JSON.parse(lines[i]));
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
        const files = await readdir(path.join(snapshotsRoot(), dir.name));
        total += files.filter((name) => name.endsWith('.json')).length;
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
    const body = JSON.parse(await readRequestBody(req)) as {
      autoCapture?: unknown;
    };
    if (
      !body.autoCapture ||
      typeof body.autoCapture !== 'object' ||
      Array.isArray(body.autoCapture)
    ) {
      throw new MarkdownNoteError('autoCapture settings are required', 400);
    }
    const raw = body.autoCapture as Record<string, unknown>;
    const { configManager } = await import('@openliri/infra/config');
    if (raw.enabled !== undefined) {
      if (typeof raw.enabled !== 'boolean') {
        throw new MarkdownNoteError('autoCapture.enabled must be boolean', 400);
      }
      configManager.setConfigValue('notes.autoCapture.enabled', raw.enabled);
    }
    if (raw.useLlm !== undefined) {
      if (typeof raw.useLlm !== 'boolean') {
        throw new MarkdownNoteError('autoCapture.useLlm must be boolean', 400);
      }
      configManager.setConfigValue('notes.autoCapture.useLlm', raw.useLlm);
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
      configManager.setConfigValue('notes.autoCapture.maxNotes', raw.maxNotes);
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
    const rawLimit = Number.parseInt(
      parsedUrl.searchParams.get('limit') ?? '50',
      10
    );
    const limit = Number.isFinite(rawLimit)
      ? Math.min(500, Math.max(1, rawLimit))
      : 50;
    const summaries = [
      ...notebookManager.getNotebooks().map(toSummary),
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
    const notebookSummaries = notebookManager.getNotebooks().map(toSummary);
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
    for (const notebook of notebookManager.getNotebooks()) {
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
      options.limit ?? 20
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
    for (const meta of items) {
      try {
        if (existsSync(meta.trashFilePath)) await unlink(meta.trashFilePath);
        if (existsSync(trashMetaPath(meta.trashId))) {
          await unlink(trashMetaPath(meta.trashId));
        }
      } catch {
        // @ignore-catch — 单条清理失败不阻断其余条目
      }
    }
    writeJson(res, 200, { success: true, purged: items.length });
  } catch (err) {
    sendError(res, err, markdownErrorStatus(err));
  }
}

export async function handleRestoreNotebookTrash(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readRequestBody(req)) as {
      trashId?: unknown;
    };
    const meta = await readTrashItem(body.trashId);
    if (!existsSync(meta.trashFilePath)) {
      throw new MarkdownNoteError('Trash file not found', 404);
    }
    if (existsSync(meta.originalPath)) {
      throw new MarkdownNoteError('Original path already exists', 409);
    }
    if (meta.format === 'markdown') {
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
    if (path.extname(meta.originalPath).toLowerCase() !== '.ipynb') {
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
