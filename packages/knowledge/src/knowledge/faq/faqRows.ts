/**
 * FAQ 数据库行映射（从 FAQService 拆出）。
 */
import type { FAQEntry } from './types';

export function parseFaqRow(row: Record<string, unknown>): FAQEntry {
  return {
    id: row.id as string,
    knowledgeBaseName: row.knowledge_base as string,
    question: row.question as string,
    similarQuestions: JSON.parse(row.similar_questions as string),
    answer: row.answer as string,
    tags: JSON.parse(row.tags as string),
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
