/**
 * FAQ 数据库行映射（从 FAQService 拆出）。
 */
import type { FAQEntry } from './types';

/** 安全解析 FAQ JSON 字符串数组列：非法 JSON/非数组回退 []，过滤非字符串项 */
export function parseFaqStringArray(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

export function parseFaqRow(row: Record<string, unknown>): FAQEntry {
  return {
    id: row.id as string,
    knowledgeBaseName: row.knowledge_base as string,
    question: row.question as string,
    similarQuestions: parseFaqStringArray(row.similar_questions),
    answer: row.answer as string,
    tags: parseFaqStringArray(row.tags),
    category: row.category as string,
    enabled: row.enabled === 1,
    recommended: row.recommended === 1,
    contentHash: row.content_hash as string,
    embeddingStatus:
      (row.embedding_status as FAQEntry['embeddingStatus']) ?? 'pending',
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  };
}
