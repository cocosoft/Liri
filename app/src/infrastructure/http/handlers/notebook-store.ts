/**
 * notebook-store — 笔记/Notebook HTTP 层共享类型与存储辅助
 *
 * 包含：类型/常量、Markdown 安全路径与签名 id、详情缓存、Markdown 列表扫描、
 * 快照与回收站、审计日志、摘要转换等（从 notebook-handlers 拆分，满足 R04-001 行数限制）。
 */
import type http from 'http';
import path from 'path';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { existsSync } from 'fs';
import {
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from 'fs/promises';
import { REQUEST_URL_PARSE_BASE } from '@openliri/kernel';
import { randomIdSuffix } from '@openliri/infra/utils/common';
import {
  isPathWithin,
  resolveDataSubDir,
  resolveKnowledgeDir,
  resolveOutputDir,
  resolvePyappHome,
} from '@openliri/infra/environment';
import { listMarkdownNoteFiles } from '@openliri/tool-code';

export function isMarkdownPath(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext === '.md' || ext === '.markdown';
}

export function normalizeRealPath(filePath: string): string {
  if (filePath.startsWith('\\\\?\\UNC\\')) return `\\\\${filePath.slice(8)}`;
  if (filePath.startsWith('\\\\?\\')) return filePath.slice(4);
  return filePath;
}

export function signMarkdownPath(canonicalPath: string): string {
  return createHmac('sha256', MARKDOWN_ID_SECRET)
    .update(canonicalPath)
    .digest('base64url');
}

export function markdownId(canonicalPath: string): string {
  const encoded = Buffer.from(canonicalPath, 'utf8').toString('base64url');
  return `${MARKDOWN_ID_PREFIX}${encoded}.${signMarkdownPath(canonicalPath)}`;
}

export function decodeMarkdownId(id: string): string | null {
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

export function resolveMarkdownPath(rawPath: string): string {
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
export function allowedMarkdownRoots(): string[] {
  return [
    resolveDataSubDir('notebooks'),
    path.join(resolveOutputDir(), 'notebooks'),
    resolveKnowledgeDir(),
  ];
}

export function isWithinAllowedMarkdownRoots(canonicalPath: string): boolean {
  return allowedMarkdownRoots().some((root) =>
    isPathWithin(root, canonicalPath)
  );
}

/** 外部 `.md`（Tauri 对话框/用户显式打开）短期授权：默认 30 分钟 */
export const DEFAULT_EXTERNAL_MD_GRANT_TTL_MS = 30 * 60 * 1000;
export const externalMdGrantTtlMs = DEFAULT_EXTERNAL_MD_GRANT_TTL_MS;

export function pruneExpiredMarkdownGrants(now: number): void {
  for (const [grantPath, expiresAt] of externalMarkdownGrants) {
    if (expiresAt <= now) externalMarkdownGrants.delete(grantPath);
  }
}

export function grantExternalMarkdownPath(canonicalPath: string): void {
  const now = Date.now();
  pruneExpiredMarkdownGrants(now);
  if (externalMarkdownGrants.size >= MAX_EXTERNAL_MD_GRANTS) {
    const oldest = externalMarkdownGrants.keys().next().value;
    if (oldest !== undefined) externalMarkdownGrants.delete(oldest);
  }
  externalMarkdownGrants.set(canonicalPath, now + externalMdGrantTtlMs);
}

export function hasActiveMarkdownGrant(
  canonicalPath: string,
  now: number
): boolean {
  const expiresAt = externalMarkdownGrants.get(canonicalPath);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    externalMarkdownGrants.delete(canonicalPath);
    return false;
  }
  return true;
}

export async function assertMarkdownAllowed(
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

export async function canonicalizeExistingMarkdown(
  filePath: string
): Promise<string> {
  try {
    return normalizeRealPath(await realpath(filePath));
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'ENOENT') {
      throw new MarkdownNoteError('Markdown file not found', 404);
    }
    throw err;
  }
}

export function markdownErrorStatus(err: unknown): number {
  if (err instanceof MarkdownNoteError) return err.status;
  const code = (err as { code?: string } | null)?.code;
  if (code === 'ENOENT') return 404;
  if (code === 'EISDIR' || code === 'ENOTDIR') return 400;
  return 500;
}

export function invalidMarkdownIdError(): MarkdownNoteError {
  return new MarkdownNoteError('Invalid markdown note id', 400);
}

export interface MarkdownDetailCacheEntry {
  mtimeMs: number;
  size: number;
  detail: NotebookDetail;
}

/** Markdown 详情缓存：以 mtime+size 失效；写入/移动/删除路径显式清缓存 */
export const MARKDOWN_DETAIL_CACHE_MAX_ENTRIES = 1000;
export const markdownDetailCache = new Map<string, MarkdownDetailCacheEntry>();
let markdownDetailCacheHits = 0;
let markdownDetailCacheMisses = 0;

/** 搜索耗时指标（进程内累计；供 stats 观测） */
export const noteSearchMetrics = { count: 0, totalMs: 0, lastMs: 0 };

export function invalidateMarkdownDetailCache(filePath: string): void {
  markdownDetailCache.delete(path.resolve(filePath));
}

export function getMarkdownDetailCacheStats(): {
  entries: number;
  hits: number;
  misses: number;
} {
  return {
    entries: markdownDetailCache.size,
    hits: markdownDetailCacheHits,
    misses: markdownDetailCacheMisses,
  };
}

export async function readMarkdownDetail(
  filePath: string
): Promise<NotebookDetail> {
  const canonicalPath = await canonicalizeExistingMarkdown(filePath);
  await assertMarkdownAllowed(canonicalPath);
  const info = await stat(canonicalPath);
  if (!info.isFile()) {
    throw new MarkdownNoteError('Markdown path is not a file', 400);
  }
  const cached = markdownDetailCache.get(canonicalPath);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    markdownDetailCacheHits++;
    return cached.detail;
  }
  markdownDetailCacheMisses++;
  const content = await readFile(canonicalPath, 'utf8');
  const title = path.basename(canonicalPath).replace(/\.(md|markdown)$/i, '');
  const quickNoteDir = path.join(resolveKnowledgeDir(), 'quick-notes');
  const isQuickNote = isPathWithin(quickNoteDir, canonicalPath);
  const frontmatter = parseFrontmatterFields(content);
  const source = isQuickNote
    ? 'quick-note'
    : normalizeNoteSource(frontmatter.source);
  const scope = normalizeNoteScope(frontmatter.scope);
  const tags = parseMarkdownTags(frontmatter.tags);
  const detail: NotebookDetail = {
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
    revision: contentRevision(title, content),
    source,
    scope,
    tags,
    content,
  };
  if (
    !markdownDetailCache.has(canonicalPath) &&
    markdownDetailCache.size >= MARKDOWN_DETAIL_CACHE_MAX_ENTRIES
  ) {
    const oldestKey = markdownDetailCache.keys().next().value;
    if (oldestKey !== undefined) markdownDetailCache.delete(oldestKey);
  }
  markdownDetailCache.set(canonicalPath, {
    mtimeMs: info.mtimeMs,
    size: info.size,
    detail,
  });
  return detail;
}

export function toMarkdownSummary(detail: NotebookDetail): NotebookSummary {
  return {
    id: detail.id,
    title: detail.title,
    preview: detail.preview,
    updatedAt: detail.updatedAt,
    path: detail.path,
    cellCount: detail.cellCount,
    editable: detail.editable,
    isNote: detail.isNote,
    format: detail.format,
    revision: detail.revision,
    source: detail.source,
    scope: detail.scope,
    tags: detail.tags,
  };
}

/** 扫描允许根内 Markdown 笔记（含子文件夹；内容只读取一次，供列表/搜索/统计复用） */
export async function listMarkdownDetails(): Promise<NotebookDetail[]> {
  const dirs = [
    resolveDataSubDir('notebooks'),
    path.join(resolveOutputDir(), 'notebooks'),
    path.join(resolveKnowledgeDir(), 'quick-notes'),
  ];
  const seen = new Set<string>();
  const result: NotebookDetail[] = [];
  for (const filePath of listMarkdownNoteFiles(dirs)) {
    try {
      const detail = await readMarkdownDetail(filePath);
      const detailPath = detail.path ?? filePath;
      if (seen.has(detailPath)) continue;
      seen.add(detailPath);
      result.push(detail);
    } catch {
      // @ignore-catch — 单个不可读/越界 Markdown 文件跳过
    }
  }
  return result;
}

export async function listMarkdownSummaries(): Promise<NotebookSummary[]> {
  return (await listMarkdownDetails()).map(toMarkdownSummary);
}

export async function writeMarkdownFile(
  filePath: string,
  content: string
): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(tempPath, 'w');
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tempPath, filePath);
  invalidateMarkdownDetailCache(filePath);
}

// ── 快照与回收站（Task 3：覆盖前留版本、删除可恢复）─────────────────

export function notebooksDataRoot(): string {
  return resolveDataSubDir('notebooks');
}

export function snapshotsRoot(): string {
  return path.join(notebooksDataRoot(), SNAPSHOT_DIR_NAME);
}

export function trashRoot(): string {
  return path.join(notebooksDataRoot(), TRASH_DIR_NAME);
}

export function noteKeyFor(kind: 'md' | 'notebook', target: string): string {
  const digest = createHash('sha1').update(target).digest('hex').slice(0, 16);
  return `${kind}-${digest}`;
}

export function snapshotKeyForId(id: string): string {
  if (id.startsWith(MARKDOWN_ID_PREFIX)) {
    const markdownPath = decodeMarkdownId(id);
    if (!markdownPath) throw invalidMarkdownIdError();
    return noteKeyFor('md', markdownPath);
  }
  return noteKeyFor('notebook', id);
}

export async function pruneSnapshots(dir: string): Promise<void> {
  const entries = (await readdir(dir))
    .filter((name) => name.endsWith('.json'))
    .sort();
  while (entries.length > MAX_SNAPSHOTS_PER_NOTE) {
    const oldest = entries.shift();
    if (!oldest) break;
    try {
      await unlink(path.join(dir, oldest));
    } catch {
      // @ignore-catch — 单个旧快照清理失败不阻断保存
    }
  }
}

export async function writeSnapshot(
  key: string,
  snapshot: Omit<StoredSnapshot, 'savedAt'>
): Promise<void> {
  const dir = path.join(snapshotsRoot(), key);
  await mkdir(dir, { recursive: true });
  const snapshotId = `${Date.now()}-${randomIdSuffix(6)}`;
  const stored: StoredSnapshot = {
    ...snapshot,
    savedAt: new Date().toISOString(),
  };
  await writeFile(
    path.join(dir, `${snapshotId}.json`),
    JSON.stringify(stored, null, 2),
    'utf8'
  );
  await pruneSnapshots(dir);
}

/** 重命名/移动后迁移快照目录，避免历史版本因路径变化丢失 */
export async function migrateSnapshotKey(
  oldKey: string,
  newKey: string
): Promise<void> {
  if (oldKey === newKey) return;
  const oldDir = path.join(snapshotsRoot(), oldKey);
  if (!existsSync(oldDir)) return;
  const newDir = path.join(snapshotsRoot(), newKey);
  try {
    if (!existsSync(newDir)) {
      await rename(oldDir, newDir);
      return;
    }
    const files = await readdir(oldDir);
    await mkdir(newDir, { recursive: true });
    for (const fileName of files) {
      if (!fileName.endsWith('.json')) continue;
      try {
        await rename(path.join(oldDir, fileName), path.join(newDir, fileName));
      } catch {
        // @ignore-catch — 单个快照迁移失败跳过
      }
    }
  } catch {
    // @ignore-catch — 快照迁移失败不影响主操作
  }
}

export async function listSnapshotsForKey(
  key: string
): Promise<NoteSnapshotMeta[]> {
  const dir = path.join(snapshotsRoot(), key);
  if (!existsSync(dir)) return [];
  const files = (await readdir(dir))
    .filter((name) => name.endsWith('.json'))
    .sort()
    .reverse();
  const result: NoteSnapshotMeta[] = [];
  for (const fileName of files) {
    try {
      const stored = JSON.parse(
        await readFile(path.join(dir, fileName), 'utf8')
      ) as StoredSnapshot;
      result.push({
        snapshotId: fileName.slice(0, -'.json'.length),
        savedAt: stored.savedAt,
        title: stored.title,
        size: Buffer.byteLength(stored.content, 'utf8'),
      });
    } catch {
      // @ignore-catch — 损坏的快照文件跳过，不影响其它快照列表
    }
  }
  return result;
}

export async function readSnapshot(
  key: string,
  snapshotId: string
): Promise<StoredSnapshot> {
  if (!SAFE_ID_PATTERN.test(snapshotId)) {
    throw new MarkdownNoteError('Invalid snapshot id', 400);
  }
  const snapshotPath = path.join(snapshotsRoot(), key, `${snapshotId}.json`);
  try {
    return JSON.parse(await readFile(snapshotPath, 'utf8')) as StoredSnapshot;
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'ENOENT') {
      throw new MarkdownNoteError('Snapshot not found', 404);
    }
    throw err;
  }
}

export async function moveFile(
  source: string,
  destination: string
): Promise<void> {
  await mkdir(path.dirname(destination), { recursive: true });
  try {
    await rename(source, destination);
  } catch (err) {
    if ((err as { code?: string } | null)?.code !== 'EXDEV') throw err;
    await copyFile(source, destination);
    await unlink(source);
  }
}

export function trashMetaPath(trashId: string): string {
  return path.join(trashRoot(), `${trashId}.json`);
}

export async function moveToTrash(
  meta: Omit<TrashNoteMeta, 'trashId' | 'trashFilePath' | 'deletedAt'>,
  sourcePath: string
): Promise<TrashNoteMeta> {
  const trashId = `${Date.now()}-${randomIdSuffix(6)}`;
  const ext = path.extname(sourcePath) || '.md';
  const trashFilePath = path.join(trashRoot(), `${trashId}${ext}`);
  await moveFile(sourcePath, trashFilePath);
  const full: TrashNoteMeta = {
    ...meta,
    trashId,
    trashFilePath,
    deletedAt: new Date().toISOString(),
  };
  await writeFile(
    trashMetaPath(trashId),
    JSON.stringify(full, null, 2),
    'utf8'
  );
  return full;
}

export async function listTrashItems(): Promise<TrashNoteMeta[]> {
  if (!existsSync(trashRoot())) return [];
  const entries = (await readdir(trashRoot())).filter((name) =>
    name.endsWith('.json')
  );
  const items: TrashNoteMeta[] = [];
  for (const fileName of entries) {
    try {
      items.push(
        JSON.parse(
          await readFile(path.join(trashRoot(), fileName), 'utf8')
        ) as TrashNoteMeta
      );
    } catch {
      // @ignore-catch — 损坏的回收站元数据跳过，不影响其它条目
    }
  }
  return items.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
}

export async function readTrashItem(trashId: unknown): Promise<TrashNoteMeta> {
  if (typeof trashId !== 'string' || !SAFE_ID_PATTERN.test(trashId)) {
    throw new MarkdownNoteError('trashId is required', 400);
  }
  try {
    return JSON.parse(
      await readFile(trashMetaPath(trashId), 'utf8')
    ) as TrashNoteMeta;
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'ENOENT') {
      throw new MarkdownNoteError('Trash item not found', 404);
    }
    throw err;
  }
}

export function writeConflict(
  res: http.ServerResponse,
  current: NotebookDetail
): void {
  res.writeHead(409, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      error: { code: 'conflict', message: 'Note changed on server' },
      notebook: current,
    })
  );
}

export function assertExpectedRevision(expected: unknown): string | undefined {
  if (expected === undefined || expected === null) return undefined;
  if (typeof expected !== 'string' || expected.length === 0) {
    throw new MarkdownNoteError(
      'expectedRevision must be a non-empty string',
      400
    );
  }
  return expected;
}

export function writeJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown
): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

export interface NoteListOptions {
  limit?: number;
  offset: number;
  scope?: NoteScope;
  tag?: string;
}

export function parseNoteListOptions(url: string | undefined): NoteListOptions {
  const parsedUrl = new URL(url ?? '/', REQUEST_URL_PARSE_BASE);
  const scopeRaw = parsedUrl.searchParams.get('scope');
  let scope: NoteScope | undefined;
  if (scopeRaw !== null && scopeRaw !== '') {
    if (!NOTE_SCOPES.has(scopeRaw)) {
      throw new MarkdownNoteError(`Invalid scope: ${scopeRaw}`, 400);
    }
    scope = scopeRaw as NoteScope;
  }
  const limitRaw = parsedUrl.searchParams.get('limit');
  let limit: number | undefined;
  if (limitRaw !== null && limitRaw !== '') {
    const value = Number(limitRaw);
    if (!Number.isFinite(value) || value <= 0) {
      throw new MarkdownNoteError('limit must be a positive integer', 400);
    }
    limit = Math.min(Math.floor(value), 500);
  }
  const offsetRaw = parsedUrl.searchParams.get('offset');
  let offset = 0;
  if (offsetRaw !== null && offsetRaw !== '') {
    const value = Number(offsetRaw);
    if (!Number.isFinite(value) || value < 0) {
      throw new MarkdownNoteError('offset must be a non-negative integer', 400);
    }
    offset = Math.floor(value);
  }
  const tagRaw = parsedUrl.searchParams.get('tag');
  const tag = tagRaw?.trim() ? tagRaw.trim().toLowerCase() : undefined;
  return {
    ...(limit !== undefined ? { limit } : {}),
    offset,
    ...(scope ? { scope } : {}),
    ...(tag ? { tag } : {}),
  };
}

export * from './notebookStoreSupport';
import {
  contentRevision,
  externalMarkdownGrants,
  MARKDOWN_ID_PREFIX,
  MARKDOWN_ID_SECRET,
  MarkdownNoteError,
  MAX_EXTERNAL_MD_GRANTS,
  MAX_SNAPSHOTS_PER_NOTE,
  normalizeNoteScope,
  normalizeNoteSource,
  NOTE_SCOPES,
  NotebookDetail,
  NotebookSummary,
  NoteScope,
  NoteSnapshotMeta,
  parseFrontmatterFields,
  parseMarkdownTags,
  SAFE_ID_PATTERN,
  SNAPSHOT_DIR_NAME,
  StoredSnapshot,
  TRASH_DIR_NAME,
  TrashNoteMeta,
} from './notebookStoreSupport';
