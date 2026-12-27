/**
 * Notebook HTTP 层共享类型/常量与纯函数（P2 切片 13 / issue #1509 自 notebook-store.ts 抽出）
 */
import path from 'path';
import { appendFile, mkdir, readFile, stat, writeFile } from 'fs/promises';
import { resolveDataSubDir } from '@openliri/infra/environment';
import { createHash, randomBytes } from 'crypto';
import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import type { MarkdownCell, Notebook } from '@openliri/tool-office';
export const NOTE_METADATA_KEY = 'liriNote';
export const MARKDOWN_ID_PREFIX = 'md:';
/** 外部 `.md`（Tauri 对话框/用户显式打开）短期授权：默认 30 分钟、最多 100 条 */
export const DEFAULT_EXTERNAL_MD_GRANT_TTL_MS = 30 * 60 * 1000;
export const MAX_EXTERNAL_MD_GRANTS = 100;
export const SNAPSHOT_DIR_NAME = '.snapshots';
export const TRASH_DIR_NAME = '.trash';
export const MAX_SNAPSHOTS_PER_NOTE = 20;
export const SAFE_ID_PATTERN = /^[A-Za-z0-9-]+$/;
export const NOTE_SOURCES = new Set([
  'manual',
  'quick-note',
  'chat-save',
  'auto-memory',
  'import',
]);
export const NOTE_SCOPES = new Set(['user', 'workspace', 'session']);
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
  return typeof raw === 'string' && NOTE_SOURCES.has(raw) ? raw : 'manual';
}

export function normalizeNoteScope(raw: unknown): NoteScope {
  return typeof raw === 'string' && NOTE_SCOPES.has(raw)
    ? (raw as NoteScope)
    : 'user';
}

/** 解析 Markdown frontmatter 中的简单 key: value（仅用于来源/作用域） */
export function parseFrontmatterFields(
  content: string
): Record<string, string> {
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

export const MAX_NOTE_TAGS = 20;
export const MAX_TAG_LENGTH = 32;

export function normalizeNoteTags(raw: unknown): string[] {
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

export const NOTE_AUDIT_MAX_BYTES = 1024 * 1024;
export const NOTE_AUDIT_KEEP_LINES = 4000;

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

export async function appendNoteAudit(entry: NoteAuditEntry): Promise<void> {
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

export function toSummary(notebook: Notebook): NotebookSummary {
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

export function toDetail(notebook: Notebook): NotebookDetail {
  return {
    ...toSummary(notebook),
    content: noteContent(notebook),
  };
}
