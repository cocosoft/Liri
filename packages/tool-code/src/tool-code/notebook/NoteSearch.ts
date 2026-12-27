/**
 * NoteSearch — 笔记全文检索（共享给 notebook 工具与 HTTP 笔记搜索）
 *
 * 检索来源：NotebookManager 中的笔记、允许根内 Markdown（data/notebooks、
 * output/notebooks）与知识库速记（knowledge/quick-notes）。命中标题或正文时
 * 返回带上下文的片段；仅读取，不修改任何文件。
 */
import { existsSync, readdirSync, readFileSync } from 'fs';
import { basename, extname, join, resolve } from 'path';
import type { MarkdownCell, Notebook } from '@openliri/tool-office';
import {
  isPathWithin,
  resolveDataSubDir,
  resolveKnowledgeDir,
  resolveOutputDir,
} from '@openliri/infra/environment';
import { notebookManager } from './NotebookManager.js';
import {
  normalizeNoteScopeValue,
  normalizeNoteSourceValue,
  normalizeNoteTagValues,
  type NoteScopeValue,
} from './noteMetadata.js';

export interface NoteSearchEntry {
  title: string;
  content: string;
}

export type { NoteScopeValue } from './noteMetadata.js';

export interface NoteSearchHit {
  kind: 'notebook' | 'markdown';
  notebookId?: string;
  path?: string;
  title: string;
  snippet?: string;
  scope?: NoteScopeValue;
  source?: string;
  tags?: string[];
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

/** 作用域检索优先级：工作区 > 用户 > 会话 */
export function noteScopePriority(scope?: string): number {
  if (scope === 'workspace') return 3;
  if (scope === 'user') return 2;
  if (scope === 'session') return 1;
  return 2;
}

function parseInlineTags(raw: string | undefined): string[] {
  if (!raw) return [];
  const stripped = raw.trim().replace(/^\[|\]$/g, '');
  return normalizeNoteTagValues(stripped);
}

function stripSimpleFrontmatterQuotes(value: string): string {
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

function parseSimpleFrontmatter(content: string): Record<string, string> {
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
      const item = stripSimpleFrontmatterQuotes(listMatch[1]);
      if (item) pendingItems.push(item);
      continue;
    }
    flushPending();
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    const rawValue = stripSimpleFrontmatterQuotes(match[2]);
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

/** 安全截断文本：长度不超过 max，且不把 emoji 代理对劈开 */
export function truncateTextSafe(text: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** 从正文中截取命中片段（大小写不敏感；首尾按需加省略号） */
export function noteSearchSnippet(
  content: string,
  query: string
): string | undefined {
  const index = content.toLowerCase().indexOf(query.toLowerCase());
  if (index < 0) return undefined;
  let start = Math.max(0, index - 40);
  if (start > 0) {
    const code = content.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start -= 1;
  }
  let end = Math.min(content.length, index + query.length + 60);
  if (end < content.length) {
    const code = content.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end += 1;
  }
  const text = content.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${text}${end < content.length ? '…' : ''}`;
}

/** 按标题/正文过滤条目并附加片段（支持传入额外字段并在命中时保留） */
export function filterNoteSearch<T extends NoteSearchEntry>(
  query: string,
  entries: readonly T[],
  limit: number = DEFAULT_LIMIT,
  offset: number = 0
): Array<T & { snippet?: string }> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const lower = trimmed.toLowerCase();
  const clampedLimit = Math.min(Math.max(1, Math.floor(limit)), MAX_LIMIT);
  const skip = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  const hits: Array<T & { snippet?: string }> = [];
  let skipped = 0;
  for (const entry of entries) {
    const titleHit = entry.title.toLowerCase().includes(lower);
    const snippet = noteSearchSnippet(entry.content, trimmed);
    if (!titleHit && !snippet) continue;
    if (skipped < skip) {
      skipped += 1;
      continue;
    }
    hits.push({ ...entry, ...(snippet ? { snippet } : {}) });
    if (hits.length >= clampedLimit) break;
  }
  return hits;
}

function isMarkdownName(fileName: string): boolean {
  const ext = extname(fileName).toLowerCase();
  return ext === '.md' || ext === '.markdown';
}

function markdownNoteDirs(): string[] {
  return [
    resolveDataSubDir('notebooks'),
    join(resolveOutputDir(), 'notebooks'),
    join(resolveKnowledgeDir(), 'quick-notes'),
  ];
}

const MAX_NOTE_SCAN_DEPTH = 6;

/**
 * 递归收集 Markdown 笔记文件（含文件夹内笔记）：
 * - 跳过以 `.` 开头的隐藏目录/文件（`.trash` / `.snapshots` 等内部目录）；
 * - 跳过符号链接（不跟随，防止越界/循环）；
 * - 深度上限 6 层。
 */
export function listMarkdownNoteFiles(roots: string[]): string[] {
  const files: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_NOTE_SCAN_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // @ignore-catch — 单个目录不可读跳过
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile() || !isMarkdownName(entry.name)) continue;
      files.push(fullPath);
    }
  };
  for (const root of roots) {
    if (existsSync(root)) walk(resolve(root), 0);
  }
  return files;
}

function notebookText(nb: Notebook): string {
  return nb.cells
    .filter((cell) => cell.type === 'markdown')
    .map((cell) => (cell as MarkdownCell).content)
    .join('\n\n');
}

type NoteSearchCandidate = NoteSearchEntry & {
  kind: 'notebook' | 'markdown';
  notebookId?: string;
  path?: string;
  scope: NoteScopeValue;
  source: string;
  tags?: string[];
};

function toSearchHit(
  hit: NoteSearchCandidate & { snippet?: string }
): NoteSearchHit {
  return {
    kind: hit.kind,
    title: hit.title,
    ...(hit.notebookId !== undefined ? { notebookId: hit.notebookId } : {}),
    ...(hit.path !== undefined ? { path: hit.path } : {}),
    ...(hit.snippet !== undefined ? { snippet: hit.snippet } : {}),
    scope: hit.scope,
    source: hit.source,
    ...(hit.tags && hit.tags.length > 0 ? { tags: hit.tags } : {}),
  };
}

export interface NoteKnowledgeBucketEntry {
  id: string;
  title: string;
  content: string;
  category: string;
  score: number;
  matchType: string;
  docPath: string;
  tags: string[];
  source: string;
  scope: string;
  kind: 'notebook' | 'markdown';
}

/** 将笔记检索结果映射为知识库搜索的 `notes` 分桶条目（AutoRAG 检索可复用） */
export function searchNoteKnowledgeBucket(
  query: string,
  filterTags?: string[],
  limit: number = 5
): NoteKnowledgeBucketEntry[] {
  return searchNotesInStore(query, limit, filterTags).map((hit, index) => ({
    id: `note-${hit.notebookId ?? hit.path ?? index}`,
    title: hit.title,
    content: hit.snippet ?? '',
    category: '笔记',
    score: 0.5,
    matchType: 'keyword',
    docPath: hit.path ?? hit.notebookId ?? '',
    tags: hit.tags ?? [],
    source: 'note',
    scope: hit.scope ?? 'user',
    kind: hit.kind,
  }));
}

/** 检索 NotebookManager 笔记 + 允许根 Markdown + 知识库速记（供模型工具调用） */
export function searchNotesInStore(
  query: string,
  limit: number = DEFAULT_LIMIT,
  filterTags?: string[]
): NoteSearchHit[] {
  const entries: NoteSearchCandidate[] = [];

  for (const notebook of notebookManager.getRefreshedNotebooks()) {
    entries.push({
      kind: 'notebook',
      notebookId: notebook.id,
      path: notebook.path,
      title: notebook.name,
      content: notebookText(notebook),
      scope: normalizeNoteScopeValue(notebook.metadata?.liriScope),
      source: normalizeNoteSourceValue(notebook.metadata?.liriSource),
      tags: normalizeNoteTagValues(notebook.metadata?.liriTags),
    });
  }

  const quickNotesDir = join(resolveKnowledgeDir(), 'quick-notes');
  for (const filePath of listMarkdownNoteFiles(markdownNoteDirs())) {
    try {
      const content = readFileSync(filePath, 'utf8');
      const frontmatter = parseSimpleFrontmatter(content);
      const frontmatterTitle = frontmatter.title?.trim();
      entries.push({
        kind: 'markdown',
        path: filePath,
        title:
          frontmatterTitle ||
          basename(filePath).replace(/\.(md|markdown)$/i, ''),
        content,
        scope: normalizeNoteScopeValue(frontmatter.scope),
        source: isPathWithin(quickNotesDir, filePath)
          ? 'quick-note'
          : normalizeNoteSourceValue(frontmatter.source),
        tags: parseInlineTags(frontmatter.tags),
      });
    } catch {
      // @ignore-catch — 单个不可读文件跳过
    }
  }

  const lowerTags = (filterTags ?? [])
    .map((tag) => tag.trim().toLowerCase())
    .filter(Boolean);
  const eligible =
    lowerTags.length === 0
      ? entries
      : entries.filter((entry) =>
          (entry.tags ?? []).some((tag) =>
            lowerTags.includes(tag.toLowerCase())
          )
        );
  const ordered = [...eligible].sort(
    (a, b) => noteScopePriority(b.scope) - noteScopePriority(a.scope)
  );
  return filterNoteSearch(query, ordered, limit).map(toSearchHit);
}
