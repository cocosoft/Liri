/**
 * Notebook HTTP handlers — 笔记 / 笔记本 / Markdown 文件轻量读写接口
 *
 * 笔记以标准 .ipynb 落在 NotebookManager 的 notebooks 目录中；Markdown 文件
 * 通过 `md:<base64url(canonicalPath)>.<hmac>` 签名 id 读写（外部路径需 open-md
 * 登记短期授权）。覆盖前写快照、删除进回收站，更新可带 expectedRevision 做乐观并发。
 * 含代码单元的 notebook 在前端只读展示，避免笔记编辑器误删代码单元。
 */
import type http from 'http';
import path from 'path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { existsSync } from 'fs';
import {
  appendFile,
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
import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import {
  isPathWithin,
  resolveDataSubDir,
  resolveKnowledgeDir,
  resolveOutputDir,
  resolvePyappHome,
} from '@openliri/infra/environment';
import {
  filterNoteSearch,
  listMarkdownNoteFiles,
  noteScopePriority,
  notebookManager,
} from '@openliri/tool-code';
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
const SNAPSHOT_DIR_NAME = '.snapshots';
const TRASH_DIR_NAME = '.trash';
const MAX_SNAPSHOTS_PER_NOTE = 20;
const SAFE_ID_PATTERN = /^[A-Za-z0-9-]+$/;
const NOTE_SOURCES = new Set([
  'manual',
  'quick-note',
  'chat-save',
  'auto-memory',
  'import',
]);
const NOTE_SCOPES = new Set(['user', 'workspace', 'session']);
const NOTE_AUDIT_FILE = 'notes-audit.log';

const logger = getLogger('http:notebookHandlers');

type NoteScope = 'user' | 'workspace' | 'session';

interface NoteAuditEntry {
  timestamp: number;
  action:
    | 'create'
    | 'update'
    | 'delete'
    | 'rename'
    | 'move'
    | 'purge-trash'
    | 'conflict'
    | 'restore-snapshot'
    | 'restore-trash';
  target: {
    id?: string;
    title?: string;
    path?: string;
    format?: 'notebook' | 'markdown';
  };
  result: 'success' | 'failure';
  reason?: string;
}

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
  /** 内容修订号（title + content 的哈希），用于乐观并发与外部变更检测 */
  revision: string;
  /** 来源（manual / quick-note / chat-save / auto-memory / import） */
  source: string;
  /** 作用域（user / workspace / session） */
  scope: NoteScope;
  /** 标签（去重、截断后） */
  tags: string[];
}

interface NotebookDetail extends NotebookSummary {
  content: string;
}

interface NoteSnapshotMeta {
  snapshotId: string;
  savedAt: string;
  title: string;
  size: number;
}

interface StoredSnapshot {
  title: string;
  content: string;
  format: 'markdown' | 'notebook';
  path?: string;
  savedAt: string;
}

interface TrashNoteMeta {
  trashId: string;
  format: 'markdown' | 'notebook';
  title: string;
  originalPath: string;
  trashFilePath: string;
  deletedAt: string;
  notebookId?: string;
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

function contentRevision(title: string, content: string): string {
  return createHash('sha256')
    .update(`${title}\u0000${content}`)
    .digest('hex')
    .slice(0, 32);
}

function normalizeNoteSource(raw: unknown): string {
  return typeof raw === 'string' && NOTE_SOURCES.has(raw) ? raw : 'manual';
}

function normalizeNoteScope(raw: unknown): NoteScope {
  return typeof raw === 'string' && NOTE_SCOPES.has(raw)
    ? (raw as NoteScope)
    : 'user';
}

/** 解析 Markdown frontmatter 中的简单 key: value（仅用于来源/作用域） */
function parseFrontmatterFields(content: string): Record<string, string> {
  if (!content.startsWith('---')) return {};
  const end = content.indexOf('\n---', 3);
  if (end < 0) return {};
  const fields: Record<string, string> = {};
  for (const line of content.slice(3, end).split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (value) fields[match[1]] = value;
  }
  return fields;
}

const MAX_NOTE_TAGS = 20;
const MAX_TAG_LENGTH = 32;

function normalizeNoteTags(raw: unknown): string[] {
  let parts: unknown[];
  if (Array.isArray(raw)) {
    parts = raw;
  } else if (typeof raw === 'string') {
    parts = raw.split(/[,，;；]/);
  } else {
    return [];
  }
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (typeof part !== 'string') continue;
    const tag = part
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, MAX_TAG_LENGTH);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= MAX_NOTE_TAGS) break;
  }
  return tags;
}

function parseMarkdownTags(frontmatterValue: string | undefined): string[] {
  if (!frontmatterValue) return [];
  const stripped = frontmatterValue.replace(/^\[|\]$/g, '');
  return normalizeNoteTags(stripped);
}

function formatTagsLine(tags: string[]): string | null {
  if (tags.length === 0) return null;
  return `tags: "${tags.join(',').replace(/"/g, '\\"')}"`;
}

/** 在 Markdown frontmatter 中写入/更新 tags 行（保留其它字段与正文） */
function upsertMarkdownTags(content: string, tags: string[]): string {
  const tagsLine = formatTagsLine(tags);
  if (content.startsWith('---')) {
    const end = content.indexOf('\n---', 3);
    if (end >= 0) {
      const lines = content
        .slice(3, end)
        .split(/\r?\n/)
        .filter((line) => !/^tags\s*:/.test(line.trim()));
      if (tagsLine) lines.push(tagsLine);
      const nonEmpty = lines.filter((line) => line.trim().length > 0);
      const afterIndex = content.indexOf('\n', end + 4);
      const body = afterIndex < 0 ? '' : content.slice(afterIndex + 1);
      if (nonEmpty.length === 0) return body.replace(/^\n+/, '');
      return `---\n${nonEmpty.join('\n')}\n---\n${body}`;
    }
  }
  if (!tagsLine) return content;
  return `---\n${tagsLine}\n---\n\n${content}`;
}

const NOTE_AUDIT_MAX_BYTES = 1024 * 1024;
const NOTE_AUDIT_KEEP_LINES = 4000;

async function rotateNoteAuditIfNeeded(auditPath: string): Promise<void> {
  try {
    const info = await stat(auditPath);
    if (info.size <= NOTE_AUDIT_MAX_BYTES) return;
    const raw = await readFile(auditPath, 'utf8');
    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const kept = lines.slice(-NOTE_AUDIT_KEEP_LINES);
    await writeFile(
      auditPath,
      kept.length > 0 ? `${kept.join('\n')}\n` : '',
      'utf8'
    );
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'ENOENT') return;
    throw err;
  }
}

async function appendNoteAudit(entry: NoteAuditEntry): Promise<void> {
  try {
    const dir = resolveDataSubDir('');
    await mkdir(dir, { recursive: true });
    const auditPath = path.join(dir, NOTE_AUDIT_FILE);
    await rotateNoteAuditIfNeeded(auditPath);
    await appendFile(auditPath, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch (error) {
    logger.warning('笔记审计日志写入失败', {
      action: entry.action,
      error: String(error),
    });
  }
}

function toSummary(notebook: Notebook): NotebookSummary {
  const content = noteContent(notebook);
  return {
    id: notebook.id,
    title: notebook.name,
    preview: content.replace(/\s+/g, ' ').trim().slice(0, 120),
    updatedAt: new Date(notebook.updatedAt).toISOString(),
    path: notebook.path,
    cellCount: notebook.cells.length,
    editable: isEditableAsNote(notebook),
    isNote: isNoteNotebook(notebook),
    format: 'notebook',
    revision: contentRevision(notebook.name, content),
    source: normalizeNoteSource(notebook.metadata?.liriSource),
    scope: normalizeNoteScope(notebook.metadata?.liriScope),
    tags: normalizeNoteTags(notebook.metadata?.liriTags),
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

interface MarkdownDetailCacheEntry {
  mtimeMs: number;
  size: number;
  detail: NotebookDetail;
}

/** Markdown 详情缓存：以 mtime+size 失效；写入/移动/删除路径显式清缓存 */
const MARKDOWN_DETAIL_CACHE_MAX_ENTRIES = 1000;
const markdownDetailCache = new Map<string, MarkdownDetailCacheEntry>();
let markdownDetailCacheHits = 0;
let markdownDetailCacheMisses = 0;

/** 搜索耗时指标（进程内累计；供 stats 观测） */
const noteSearchMetrics = { count: 0, totalMs: 0, lastMs: 0 };

function invalidateMarkdownDetailCache(filePath: string): void {
  markdownDetailCache.delete(path.resolve(filePath));
}

async function readMarkdownDetail(filePath: string): Promise<NotebookDetail> {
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

function toMarkdownSummary(detail: NotebookDetail): NotebookSummary {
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
async function listMarkdownDetails(): Promise<NotebookDetail[]> {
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

async function listMarkdownSummaries(): Promise<NotebookSummary[]> {
  return (await listMarkdownDetails()).map(toMarkdownSummary);
}

async function writeMarkdownFile(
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

function notebooksDataRoot(): string {
  return resolveDataSubDir('notebooks');
}

function snapshotsRoot(): string {
  return path.join(notebooksDataRoot(), SNAPSHOT_DIR_NAME);
}

function trashRoot(): string {
  return path.join(notebooksDataRoot(), TRASH_DIR_NAME);
}

function noteKeyFor(kind: 'md' | 'notebook', target: string): string {
  const digest = createHash('sha1').update(target).digest('hex').slice(0, 16);
  return `${kind}-${digest}`;
}

function snapshotKeyForId(id: string): string {
  if (id.startsWith(MARKDOWN_ID_PREFIX)) {
    const markdownPath = decodeMarkdownId(id);
    if (!markdownPath) throw invalidMarkdownIdError();
    return noteKeyFor('md', markdownPath);
  }
  return noteKeyFor('notebook', id);
}

async function pruneSnapshots(dir: string): Promise<void> {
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

async function writeSnapshot(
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
async function migrateSnapshotKey(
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

async function listSnapshotsForKey(key: string): Promise<NoteSnapshotMeta[]> {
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

async function readSnapshot(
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

async function moveFile(source: string, destination: string): Promise<void> {
  await mkdir(path.dirname(destination), { recursive: true });
  try {
    await rename(source, destination);
  } catch (err) {
    if ((err as { code?: string } | null)?.code !== 'EXDEV') throw err;
    await copyFile(source, destination);
    await unlink(source);
  }
}

function trashMetaPath(trashId: string): string {
  return path.join(trashRoot(), `${trashId}.json`);
}

async function moveToTrash(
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

async function listTrashItems(): Promise<TrashNoteMeta[]> {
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

async function readTrashItem(trashId: unknown): Promise<TrashNoteMeta> {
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

function writeConflict(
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

function assertExpectedRevision(expected: unknown): string | undefined {
  if (expected === undefined || expected === null) return undefined;
  if (typeof expected !== 'string' || expected.length === 0) {
    throw new MarkdownNoteError(
      'expectedRevision must be a non-empty string',
      400
    );
  }
  return expected;
}

function writeJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown
): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

interface NoteListOptions {
  limit?: number;
  offset: number;
  scope?: NoteScope;
  tag?: string;
}

function parseNoteListOptions(url: string | undefined): NoteListOptions {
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
        cache: {
          entries: markdownDetailCache.size,
          hits: markdownDetailCacheHits,
          misses: markdownDetailCacheMisses,
        },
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
