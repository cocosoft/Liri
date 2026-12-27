/**
 * KnowledgeRouter 文本处理纯函数（分词/片段提取/首个命中行）。
 */
import { COMMON_STOP_WORDS } from '../stopwords';

/** 分词（小写、去停用词、过滤单字符 token） */
export function tokenizeText(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s,，。、；：（）()\[\]【】{}""''「」『』《》\/\\\-]+/)
    .filter((t) => t.length > 1)
    .filter((t) => !COMMON_STOP_WORDS.has(t));
}

/** 提取匹配片段：优先命中查询词的第一行，否则首个非空行 */
export function extractSnippet(
  content: string,
  queryTokens: string[],
  maxLen: number = 120
): string {
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i]!.toLowerCase();
    if (queryTokens.some((t) => lower.includes(t))) {
      let snippet = lines[i]!.trim();
      if (snippet.length > maxLen) {
        snippet = snippet.slice(0, maxLen) + '...';
      }
      return snippet;
    }
  }
  const firstLine = lines.find((l) => l.trim().length > 0);
  return firstLine ? firstLine.trim().slice(0, maxLen) : '';
}

/** 定位正文中首个命中查询词的行号（1 起）；无正文命中返回 undefined */
export function findFirstMatchLine(
  content: string,
  queryTokens: string[]
): number | undefined {
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i]!.toLowerCase();
    if (queryTokens.some((t) => lower.includes(t))) return i + 1;
  }
  return undefined;
}

/** 转义 SQL LIKE 模式中的通配符（\ % _），配合 ESCAPE '\' 使用 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/** 文档相对路径是否属于指定知识域（与 KnowledgeRouter 的 domains/<name> 口径一致） */
export function matchesKnowledgeDomain(
  docPath: string,
  domain?: string
): boolean {
  if (!domain) return true;
  const normalized = docPath.replace(/\\/g, '/');
  const match = normalized.match(/(?:^|\/)domains\/([^/]+)(?:\/|$)/);
  return match?.[1] === domain;
}

/** 文档相对路径是否属于指定知识库 base（'根目录' 仅无目录层级文档） */
export function matchesKnowledgeBase(docPath: string, base?: string): boolean {
  if (!base) return true;
  const normalized = docPath.replace(/\\/g, '/');
  if (base === '根目录') return !normalized.includes('/');
  return normalized === base || normalized.startsWith(`${base}/`);
}

/** 文档 tags 是否命中任一过滤标签（大小写不敏感；空过滤不限） */
export function matchesKnowledgeTags(
  docTags: string[] | undefined,
  filterTags?: string[]
): boolean {
  if (!filterTags || filterTags.length === 0) return true;
  const wanted = new Set(
    filterTags
      .filter((t): t is string => typeof t === 'string')
      .map((t) => t.toLowerCase())
  );
  if (wanted.size === 0) return true;
  return (docTags ?? []).some((t) => wanted.has(t.toLowerCase()));
}
