/**
 * notebook-store — 笔记/Notebook HTTP 层共享类型与存储辅助
 *
 * 包含：类型/常量、Markdown 安全路径与签名 id、详情缓存、Markdown 列表扫描、
 * 快照与回收站、审计日志、摘要转换等（从 notebook-handlers 拆分，满足 R04-001 行数限制）。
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
  rm,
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
  listMarkdownNoteFiles,
  normalizeNoteScopeValue,
  normalizeNoteSourceValue,
  normalizeNoteTagValues,
} from '@openliri/tool-code';
import type { MarkdownCell, Notebook } from '@openliri/notebook';

export const NOTE_METADATA_KEY = 'liriNote';
export const MARKDOWN_ID_PREFIX = 'md:';
/** 外部 `.md`（Tauri 对话框/用户显式打开）短期授权：默认 30 分钟、最多 100 条 */
export const DEFAULT_EXTERNAL_MD_GRANT_TTL_MS = 30 * 60 * 1000;
export const MAX_EXTERNAL_MD_GRANTS = 100;
export const SNAPSHOT_DIR_NAME = '.snapshots';
export const TRASH_DIR_NAME = '.trash';
export const MAX_SNAPSHOTS_PER_NOTE = 20;
export const SAFE_ID_PATTERN = /^[A-Za-z0-9-]+$/;
export const NOTE_SOURCE_VALUES = new Set([
  'manual',
  'quick-note',
  'chat-save',
  'auto-memory',
  'import',
]);
export const NOTE_SCOPE_VALUES = new Set(['user', 'workspace', 'session']);
export const NOTE_AUDIT_FILE = 'notes-audit.log';

export const logger = getLogger('http:notebookHandlers');

export type NoteScope = 'user' | 'workspace' | 'session';

export interface NoteAuditEntry {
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
export const MARKDOWN_ID_SECRET = randomBytes(32);
export const externalMdGrantTtlMs = DEFAULT_EXTERNAL_MD_GRANT_TTL_MS;
export const externalMarkdownGrants = new Map<string, number>();

/** 结构化的 Markdown 笔记错误（携带 HTTP 状态，避免按错误文案正则判态） */
export class MarkdownNoteError extends AppError {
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

export interface NotebookSummary {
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

export interface NotebookDetail extends NotebookSummary {
  content: string;
}

export interface NoteSnapshotMeta {
  snapshotId: string;
  savedAt: string;
  title: string;
  size: number;
}

export interface StoredSnapshot {
  title: string;
  content: string;
  format: 'markdown' | 'notebook';
  path?: string;
  savedAt: string;
}

export interface TrashNoteMeta {
  trashId: string;
  format: 'markdown' | 'notebook';
  title: string;
  originalPath: string;
  trashFilePath: string;
  deletedAt: string;
  notebookId?: string;
}

export function noteContent(notebook: Notebook): string {
  return notebook.cells
    .filter((cell) => cell.type === 'markdown')
    .map((cell) => (cell as MarkdownCell).content)
    .join('\n\n');
}

export function isEditableAsNote(notebook: Notebook): boolean {
  return notebook.cells.every((cell) => cell.type === 'markdown');
}

export function isNoteNotebook(notebook: Notebook): boolean {
  return notebook.metadata?.[NOTE_METADATA_KEY] === true;
}

export function contentRevision(title: string, content: string): string {
  return createHash('sha256')
    .update(`${title}\u0000${content}`)
    .digest('hex')
    .slice(0, 32);
}

export function normalizeNoteSource(raw: unknown): string {
  return normalizeNoteSourceValue(raw);
}

export function normalizeNoteScope(raw: unknown): NoteScope {
  return normalizeNoteScopeValue(raw);
}

/** 解析 Markdown frontmatter 中的简单 key: value（仅用于来源/作用域） */
function stripFrontmatterQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parseFrontmatterFields(
  content: string
): Record<string, string> {
  if (!content.startsWith('---')) return {};
  const end = content.indexOf('\n---', 3);
  if (end < 0) return {};
  const fields: Record<string, string> = {};
  let pendingKey: string | null = null;
  let pendingItems: string[] = [];
  const flushPending = () => {
    if (pendingKey && pendingItems.length > 0) {
      fields[pendingKey] = pendingItems.join(',');
    }
    pendingKey = null;
    pendingItems = [];
  };
  for (const line of content.slice(3, end).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      flushPending();
      continue;
    }
    const listMatch = /^-\s+(.*)$/.exec(trimmed);
    if (listMatch && pendingKey) {
      const item = stripFrontmatterQuotes(listMatch[1]);
      if (item) pendingItems.push(item);
      continue;
    }
    flushPending();
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    const rawValue = stripFrontmatterQuotes(match[2]);
    if (!rawValue) {
      pendingKey = match[1];
      pendingItems = [];
      continue;
    }
    fields[match[1]] = rawValue;
  }
  flushPending();
  return fields;
}

export function normalizeNoteTags(raw: unknown): string[] {
  return normalizeNoteTagValues(raw);
}

export function parseMarkdownTags(
  frontmatterValue: string | undefined
): string[] {
  if (!frontmatterValue) return [];
  const stripped = frontmatterValue.replace(/^\[|\]$/g, '');
  return normalizeNoteTags(stripped);
}

export function formatTagsLine(tags: string[]): string | null {
  if (tags.length === 0) return null;
  return `tags: "${tags.join(',').replace(/"/g, '\\"')}"`;
}

/** 在 Markdown frontmatter 中写入/更新 tags 行（保留其它字段与正文） */
export function upsertMarkdownTags(content: string, tags: string[]): string {
  const tagsLine = formatTagsLine(tags);
  if (content.startsWith('---')) {
    const end = content.indexOf('\n---', 3);
    if (end >= 0) {
      const lines: string[] = [];
      let skippingTagBlock = false;
      for (const line of content.slice(3, end).split(/\r?\n/)) {
        const trimmed = line.trim();
        if (/^tags\s*:/.test(trimmed)) {
          skippingTagBlock =
            trimmed.replace(/^tags\s*:/, '').trim().length === 0;
          continue;
        }
        if (skippingTagBlock) {
          if (/^-\s+/.test(trimmed)) continue;
          skippingTagBlock = false;
        }
        lines.push(line);
      }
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

/** 仅在 Markdown frontmatter 已存在 title 行时同步更新标题 */
export function upsertMarkdownTitle(content: string, title: string): string {
  if (!content.startsWith('---')) return content;
  const end = content.indexOf('\n---', 3);
  if (end < 0) return content;
  let found = false;
  const lines = content
    .slice(3, end)
    .split(/\r?\n/)
    .map((line) => {
      if (/^title\s*:/.test(line.trim())) {
        found = true;
        return `title: "${title.replace(/"/g, '\\"')}"`;
      }
      return line;
    });
  if (!found) return content;
  const afterIndex = content.indexOf('\n', end + 4);
  const body = afterIndex < 0 ? '' : content.slice(afterIndex + 1);
  return `---\n${lines.join('\n')}\n---\n${body}`;
}

export const NOTE_AUDIT_MAX_BYTES = 1024 * 1024;
export const NOTE_AUDIT_KEEP_LINES = 4000;
/** #2794：Markdown 详情单文件读取上限（与外部导入发现路径 10MB 同量级） */
export const MAX_MARKDOWN_DETAIL_BYTES = 10 * 1024 * 1024;

export async function rotateNoteAuditIfNeeded(
  auditPath: string
): Promise<void> {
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

let noteAuditWriteQueue: Promise<void> = Promise.resolve();

export async function appendNoteAudit(entry: NoteAuditEntry): Promise<void> {
  const run = async (): Promise<void> => {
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
  };
  const task = noteAuditWriteQueue.then(run, run).catch(() => {});
  noteAuditWriteQueue = task;
  await task;
}

function stripMarkdownFrontmatter(content: string): string {
  if (!content.startsWith('---')) return content;
  const end = content.indexOf('\n---', 3);
  if (end < 0) return content;
  const after = content.indexOf('\n', end + 4);
  return after < 0 ? '' : content.slice(after + 1);
}

function truncatePreview(text: string, max = 120): string {
  return Array.from(text).slice(0, max).join('');
}

/** 从笔记绝对路径提取相对文件夹（与前端 noteFolder.ts 规则一致） */
const NOTE_FOLDER_MARKERS = [
  '/data/notebooks/',
  '/output/notebooks/',
  '/quick-notes/',
  '/notebooks/',
];

export function extractNoteFolderFromPath(filePath?: string): string {
  if (!filePath) return '';
  const normalized = filePath.replace(/\\/g, '/');
  for (const marker of NOTE_FOLDER_MARKERS) {
    const index = normalized.lastIndexOf(marker);
    if (index < 0) continue;
    const rest = normalized.slice(index + marker.length);
    const slash = rest.lastIndexOf('/');
    return slash >= 0 ? rest.slice(0, slash) : '';
  }
  return '';
}

export function toSummary(notebook: Notebook): NotebookSummary {
  const content = noteContent(notebook);
  return {
    id: notebook.id,
    title: notebook.name,
    preview: truncatePreview(content.replace(/\s+/g, ' ').trim()),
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

export function toDetail(notebook: Notebook): NotebookDetail {
  return {
    ...toSummary(notebook),
    content: noteContent(notebook),
  };
}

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
  if (trimmed.includes('\0')) {
    throw new MarkdownNoteError('path contains invalid characters', 400);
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

export function pruneExpiredMarkdownGrants(now: number): void {
  for (const [grantPath, expiresAt] of externalMarkdownGrants) {
    if (expiresAt <= now) externalMarkdownGrants.delete(grantPath);
  }
}

export function grantExternalMarkdownPath(canonicalPath: string): void {
  const now = Date.now();
  pruneExpiredMarkdownGrants(now);
  if (externalMarkdownGrants.has(canonicalPath)) {
    externalMarkdownGrants.delete(canonicalPath);
  } else if (externalMarkdownGrants.size >= MAX_EXTERNAL_MD_GRANTS) {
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
  if (info.size > MAX_MARKDOWN_DETAIL_BYTES) {
    throw new MarkdownNoteError(
      `Markdown file too large (${info.size} bytes; max ${MAX_MARKDOWN_DETAIL_BYTES})`,
      413
    );
  }
  const cached = markdownDetailCache.get(canonicalPath);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    markdownDetailCacheHits++;
    return cached.detail;
  }
  markdownDetailCacheMisses++;
  const content = await readFile(canonicalPath, 'utf8');
  const quickNoteDir = path.join(resolveKnowledgeDir(), 'quick-notes');
  const isQuickNote = isPathWithin(quickNoteDir, canonicalPath);
  const frontmatter = parseFrontmatterFields(content);
  const frontmatterTitle = frontmatter.title?.trim();
  const title =
    frontmatterTitle ||
    path.basename(canonicalPath).replace(/\.(md|markdown)$/i, '');
  const source = isQuickNote
    ? 'quick-note'
    : normalizeNoteSource(frontmatter.source);
  const scope = normalizeNoteScope(frontmatter.scope);
  const tags = parseMarkdownTags(frontmatter.tags);
  const detail: NotebookDetail = {
    id: markdownId(canonicalPath),
    title,
    preview: truncatePreview(
      stripMarkdownFrontmatter(content)
        .replace(/[#>*_`\-[\]()!]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    ),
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
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${randomIdSuffix(6)}.tmp`;
  const handle = await open(tempPath, 'w');
  try {
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Windows 并发 rename 到同一目标时偶发 EPERM/EACCES/EBUSY（共享冲突），
    // 短暂退避重试后仍失败才向上抛出。
    const retryable = new Set(['EPERM', 'EACCES', 'EBUSY']);
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tempPath, filePath);
        break;
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (
          process.platform !== 'win32' ||
          !code ||
          !retryable.has(code) ||
          attempt >= 10
        ) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 5 * (attempt + 1)));
      }
    }
  } catch (err) {
    try {
      await unlink(tempPath);
    } catch {
      // @ignore-catch — 清理临时文件失败不覆盖原始写入错误
    }
    throw err;
  }
  invalidateMarkdownDetailCache(filePath);
}

// ── 快照与回收站（Task 3：覆盖前留版本、删除可恢复）─────────────────

export function notebooksDataRoot(): string {
  return resolveDataSubDir('notebooks');
}

export function snapshotsRoot(): string {
  return path.join(notebooksDataRoot(), SNAPSHOT_DIR_NAME);
}

/** 永久删除回收站条目后清理对应快照目录（失败仅 warning 不阻断回收站清理） */
export async function removeSnapshotsForTrashItem(
  meta: TrashNoteMeta
): Promise<void> {
  const key =
    meta.format === 'markdown'
      ? noteKeyFor('md', meta.originalPath)
      : meta.notebookId
        ? noteKeyFor('notebook', meta.notebookId)
        : null;
  if (!key) return;
  try {
    await rm(path.join(snapshotsRoot(), key), {
      recursive: true,
      force: true,
    });
  } catch (err) {
    logger.warning('笔记快照目录清理失败', { key, error: String(err) });
  }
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

function parseStoredSnapshot(raw: unknown): StoredSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.title !== 'string' ||
    typeof record.content !== 'string' ||
    (record.format !== 'markdown' && record.format !== 'notebook') ||
    typeof record.savedAt !== 'string' ||
    record.savedAt.length === 0 ||
    (record.path !== undefined && typeof record.path !== 'string')
  ) {
    return null;
  }
  return {
    title: record.title,
    content: record.content,
    format: record.format,
    savedAt: record.savedAt,
    ...(record.path !== undefined ? { path: record.path } : {}),
  };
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
      const parsed: unknown = JSON.parse(
        await readFile(path.join(dir, fileName), 'utf8')
      );
      const stored = parseStoredSnapshot(parsed);
      if (!stored) continue;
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
  let raw: string;
  try {
    raw = await readFile(snapshotPath, 'utf8');
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'ENOENT') {
      throw new MarkdownNoteError('Snapshot not found', 404);
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new MarkdownNoteError('Snapshot is corrupted', 400);
  }
  const snapshot = parseStoredSnapshot(parsed);
  if (!snapshot) {
    throw new MarkdownNoteError('Snapshot is corrupted', 400);
  }
  return snapshot;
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

function parseTrashNoteMeta(
  raw: unknown,
  expectedTrashId?: string
): TrashNoteMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.trashId !== 'string' ||
    !SAFE_ID_PATTERN.test(record.trashId) ||
    (expectedTrashId !== undefined && record.trashId !== expectedTrashId)
  ) {
    return null;
  }
  if (record.format !== 'markdown' && record.format !== 'notebook') {
    return null;
  }
  if (
    typeof record.title !== 'string' ||
    record.title.length === 0 ||
    typeof record.originalPath !== 'string' ||
    record.originalPath.length === 0 ||
    typeof record.trashFilePath !== 'string' ||
    record.trashFilePath.length === 0 ||
    typeof record.deletedAt !== 'string' ||
    record.deletedAt.length === 0
  ) {
    return null;
  }
  if (
    record.notebookId !== undefined &&
    typeof record.notebookId !== 'string'
  ) {
    return null;
  }
  const resolvedTrashRoot = path.resolve(trashRoot());
  const resolvedTrashFile = path.resolve(record.trashFilePath);
  if (
    !isPathWithin(resolvedTrashRoot, resolvedTrashFile) ||
    resolvedTrashFile === resolvedTrashRoot ||
    path.dirname(resolvedTrashFile) !== resolvedTrashRoot
  ) {
    return null;
  }
  return record as unknown as TrashNoteMeta;
}

export async function listTrashItems(): Promise<TrashNoteMeta[]> {
  if (!existsSync(trashRoot())) return [];
  const entries = (await readdir(trashRoot())).filter((name) =>
    name.endsWith('.json')
  );
  const items: TrashNoteMeta[] = [];
  for (const fileName of entries) {
    const trashId = fileName.slice(0, -'.json'.length);
    try {
      const parsed: unknown = JSON.parse(
        await readFile(path.join(trashRoot(), fileName), 'utf8')
      );
      const meta = parseTrashNoteMeta(parsed, trashId);
      if (meta) items.push(meta);
    } catch {
      // @ignore-catch — 损坏的回收站元数据跳过，不影响其它条目
    }
  }
  return items.sort(
    (a, b) =>
      b.deletedAt.localeCompare(a.deletedAt) ||
      a.trashId.localeCompare(b.trashId)
  );
}

export async function readTrashItem(trashId: unknown): Promise<TrashNoteMeta> {
  if (typeof trashId !== 'string' || !SAFE_ID_PATTERN.test(trashId)) {
    throw new MarkdownNoteError('trashId is required', 400);
  }
  let raw: string;
  try {
    raw = await readFile(trashMetaPath(trashId), 'utf8');
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'ENOENT') {
      throw new MarkdownNoteError('Trash item not found', 404);
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new MarkdownNoteError('Trash item is corrupted', 400);
  }
  const meta = parseTrashNoteMeta(parsed, trashId);
  if (!meta) {
    throw new MarkdownNoteError('Trash item is corrupted', 400);
  }
  return meta;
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
    if (!NOTE_SCOPE_VALUES.has(scopeRaw)) {
      throw new MarkdownNoteError(`Invalid scope: ${scopeRaw}`, 400);
    }
    scope = scopeRaw as NoteScope;
  }
  const limitRaw = parsedUrl.searchParams.get('limit');
  let limit: number | undefined;
  if (limitRaw !== null && limitRaw !== '') {
    const value = Number(limitRaw);
    if (!Number.isInteger(value) || value <= 0) {
      throw new MarkdownNoteError('limit must be a positive integer', 400);
    }
    limit = Math.min(value, 500);
  }
  const offsetRaw = parsedUrl.searchParams.get('offset');
  let offset = 0;
  if (offsetRaw !== null && offsetRaw !== '') {
    const value = Number(offsetRaw);
    if (!Number.isInteger(value) || value < 0) {
      throw new MarkdownNoteError('offset must be a non-negative integer', 400);
    }
    offset = value;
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
