/**
 * LLM 生成页面的安全落盘路径计算（P0-06/P2-02 从 KnowledgeCompiler 拆出）。
 */
import { resolve } from 'path';
import { isPathWithin } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('knowledge:compiler:page-path');

/** 允许的编译页面 kind（LLM 输出必须命中白名单，否则降级 concept） */
const GENERATED_PAGE_KINDS = new Set(['summary', 'entity', 'concept']);

/**
 * 计算 LLM 生成页面的安全落盘路径。
 * - kind 必须命中白名单，否则降级 concept；
 * - id 归一化为 `[a-z0-9-]` 并限长，空则回退 `page-<n>`；
 * - 最终路径必须仍在 mainDir 内（防 `../../` 穿越）。
 */
export function resolveGeneratedPagePath(
  mainDir: string,
  rawKind: string | null,
  rawId: string | null,
  fallbackIndex: number
): string {
  const root = resolve(mainDir);
  const kind =
    rawKind && GENERATED_PAGE_KINDS.has(rawKind) ? rawKind : 'concept';
  const rawIdText = rawId ?? '';
  const normalizedId = rawIdText
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  if (rawKind && !GENERATED_PAGE_KINDS.has(rawKind)) {
    logger.warn('编译页面 kind 非法，降级为 concept', {
      rawKind,
      mainDir: root,
    });
  }
  if (rawIdText && normalizedId !== rawIdText.trim()) {
    logger.warn('编译页面 id 已归一化为安全文件名', {
      rawId: rawIdText,
      safeId: normalizedId || `page-${fallbackIndex}`,
    });
  }
  const safeId = normalizedId || `page-${fallbackIndex}`;
  const candidate = resolve(root, kind, `${safeId}.md`);
  if (candidate === root || !isPathWithin(root, candidate)) {
    logger.warn('编译页面路径越界，回退安全文件名', {
      rawKind,
      rawId: rawIdText,
      fallback: `page-${fallbackIndex}.md`,
    });
    return resolve(root, kind, `page-${fallbackIndex}.md`);
  }
  return candidate;
}
