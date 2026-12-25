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
  resolveDataSubDir,
  resolveKnowledgeDir,
  resolveOutputDir,
} from '@openliri/infra/environment';
import { notebookManager } from './NotebookManager.js';

export interface NoteSearchEntry {
  title: string;
  content: string;
}

export interface NoteSearchHit {
  kind: 'notebook' | 'markdown';
  notebookId?: string;
  path?: string;
  title: string;
  snippet?: string;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

/** 从正文中截取命中片段（大小写不敏感；首尾按需加省略号） */
export function noteSearchSnippet(
  content: string,
  query: string
): string | undefined {
  const index = content.toLowerCase().indexOf(query.toLowerCase());
  if (index < 0) return undefined;
  const start = Math.max(0, index - 40);
  const end = Math.min(content.length, index + query.length + 60);
  const text = content.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${text}${end < content.length ? '…' : ''}`;
}

/** 按标题/正文过滤条目并附加片段（支持传入额外字段并在命中时保留） */
export function filterNoteSearch<T extends NoteSearchEntry>(
  query: string,
  entries: readonly T[],
  limit: number = DEFAULT_LIMIT
): Array<T & { snippet?: string }> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const lower = trimmed.toLowerCase();
  const clampedLimit = Math.min(Math.max(1, Math.floor(limit)), MAX_LIMIT);
  const hits: Array<T & { snippet?: string }> = [];
  for (const entry of entries) {
    const titleHit = entry.title.toLowerCase().includes(lower);
    const snippet = noteSearchSnippet(entry.content, trimmed);
    if (!titleHit && !snippet) continue;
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
  };
}

/** 检索 NotebookManager 笔记 + 允许根 Markdown + 知识库速记（供模型工具调用） */
export function searchNotesInStore(
  query: string,
  limit: number = DEFAULT_LIMIT
): NoteSearchHit[] {
  const entries: NoteSearchCandidate[] = [];

  for (const notebook of notebookManager.getNotebooks()) {
    entries.push({
      kind: 'notebook',
      notebookId: notebook.id,
      path: notebook.path,
      title: notebook.name,
      content: notebookText(notebook),
    });
  }

  for (const filePath of listMarkdownNoteFiles(markdownNoteDirs())) {
    try {
      const content = readFileSync(filePath, 'utf8');
      entries.push({
        kind: 'markdown',
        path: filePath,
        title: basename(filePath).replace(/\.(md|markdown)$/i, ''),
        content,
      });
    } catch {
      // @ignore-catch — 单个不可读文件跳过
    }
  }

  return filterNoteSearch(query, entries, limit).map(toSearchHit);
}
