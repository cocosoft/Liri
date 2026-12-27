// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * frontmatter 解析 —— 知识库统一入口（P2-05）
 *
 * 底层零依赖工具仍为 `@shared/utils/frontmatter`；
 * 知识库场景需要 YAML 类型保真（多行 tags / 数字 / 引号内冒号）与 body 分离，
 * 统一经 `parseKnowledgeFrontmatter` 输出字符串字段（数组用 ", " 连接）。
 */

import { load } from 'js-yaml';
import { parseFrontmatter as parseShared } from '@shared/utils/frontmatter';

export * from '@shared/utils/frontmatter';

export interface KnowledgeFrontmatterResult {
  frontmatter: Record<string, string>;
  body: string;
}

/** 将任意标量序列化为 YAML 双引号安全字符串（兼容引号、反斜杠、换行） */
export function yamlQuote(value: unknown): string {
  return JSON.stringify(String(value ?? ''));
}

/**
 * 更新文档标题/正文并保留其余 frontmatter 字段（legacy PUT 更新路径复用）。
 * 兼容 CRLF 与无 frontmatter/文件不存在（existingContent=null）。
 */
export function updateKnowledgeFrontmatter(
  existingContent: string | null,
  title: string,
  body: string,
  updatedAt: number = Date.now()
): string {
  const normalized = (existingContent ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let keptFmLines: string[] = [];
  if (lines[0]?.trim() === '---') {
    const endIdx = lines.indexOf('---', 1);
    if (endIdx !== -1) {
      keptFmLines = lines
        .slice(1, endIdx)
        .filter(
          (l) =>
            !l.startsWith('title:') &&
            !l.startsWith('updated_at:') &&
            !l.startsWith('updatedAt:')
        );
    }
  }
  return [
    '---',
    `title: ${yamlQuote(title)}`,
    ...keptFmLines,
    `updated_at: ${updatedAt}`,
    '---',
    '',
    body,
    '',
  ].join('\n');
}

export function parseKnowledgeFrontmatter(
  content: string
): KnowledgeFrontmatterResult {
  const contentNoBom = content.replace(/^\uFEFF/, '');
  const normalized = contentNoBom.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
  if (!match) {
    return { frontmatter: {}, body: normalized };
  }

  let raw: Record<string, unknown> = {};
  try {
    const parsed = load(match[1] ?? '');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      raw = parsed as Record<string, unknown>;
    }
  } catch {
    // @ignore-catch — YAML 非法时回退共享逐行解析（保持既有宽容行为）
    const shared = parseShared(normalized);
    if (shared) raw = shared as unknown as Record<string, unknown>;
  }

  const frontmatter: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      frontmatter[key] = value
        .map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
        .join(', ');
    } else if (typeof value === 'object') {
      frontmatter[key] = JSON.stringify(value);
    } else {
      frontmatter[key] = String(value);
    }
  }

  return { frontmatter, body: match[2] ?? '' };
}
