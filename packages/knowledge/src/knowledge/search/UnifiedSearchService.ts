// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 知识源搜索融合服务 — UnifiedSearchService
 *
 * 功能：对 KnowledgeRouter 双通道（关键词+语义）搜索结果做 RRF 融合排序。
 *
 * 设计定位：仅做知识源内多通道融合（纯知识源），不做跨源融合（知识+Memory）。
 * 跨源融合由 Agent 层自行组装。
 *
 * 迁移自 memory/services/UnifiedSearchService.ts，剥离了 Memory 依赖。
 */

import type { KnowledgeRoute } from '@openliri/docs';
import { getLogger } from '@openliri/infra/monitoring';
import { KnowledgeRouter } from '../KnowledgeRouter';
import { getRuleStore } from '../rule/RuleStore';
import { getFAQService } from '../faq/FAQService';
import {
  matchesKnowledgeDomain,
  matchesKnowledgeTags,
  normalizeFilterTagList,
  normalizeOptionalString,
} from './routerText';

const logger = getLogger('knowledge:search:unified');

/** 搜索结果项 */
export interface UnifiedSearchResult {
  type: 'knowledge';
  score: number;
  title: string;
  content: string;
  snippet: string;
  source: string;
  docPath?: string;
  metadata?: Record<string, unknown>;
}

/** 分桶规则项（R3：检索分桶 rule） */
export interface BucketedRuleItem {
  bucket: 'rule';
  ruleId: string;
  kind: string;
  /** 约束强度：mandatory | should | may */
  constraintStrength: 'mandatory' | 'should' | 'may';
  /** 强度中文标签（供前端徽标） */
  constraintLabel: string;
  statement: string;
  snippet: string;
  domain: string;
  sourceFile?: string;
  score: number;
}

/** 分桶 FAQ 项（R3：检索分桶 faq） */
export interface BucketedFaqItem {
  bucket: 'faq';
  id: string;
  question: string;
  answer: string;
  category?: string;
  knowledgeBaseName: string;
  score: number;
}

/** 分桶记录项（B7：knowledge_records 结构化记录） */
export interface BucketedRecordItem {
  bucket: 'record';
  recordId: string;
  type: string;
  key: string;
  data: Record<string, unknown>;
  evidence: Record<string, string>;
  domain: string;
  sourceFile: string;
  score: number;
}

/** 分桶原文块项（B7：R4 原文块页码命中；F5：rawPath 供 PDF 内嵌预览） */
export interface BucketedSourceItem {
  bucket: 'source';
  /** 可打开的编译页/文档相对路径 */
  docPath: string;
  /** 源 raw 文件相对 KB 根路径（如 raw/foo.pdf；F5 预览用） */
  rawPath?: string;
  title: string;
  page?: number;
  section?: string;
  text: string;
  score: number;
}

/** 分桶搜索结果（R3 docs/rules/faqs + B7 records/sources） */
export interface BucketedSearchResult {
  docs: UnifiedSearchResult[];
  rules: BucketedRuleItem[];
  faqs: BucketedFaqItem[];
  records: BucketedRecordItem[];
  sources: BucketedSourceItem[];
  /** 本次检索发生降级的桶（故障被降级为空结果时记录，而非静默吞错） */
  degraded: string[];
}

/** 强度 → 中文标签（前端徽标语义） */
export function strengthLabel(s: string): string {
  switch (s) {
    case 'mandatory':
      return '必须';
    case 'should':
      return '应';
    case 'may':
      return '可';
    default:
      return s;
  }
}

/** B8：base 前缀过滤（"根目录"/缺省视为不限），与 handler 层 inBase 语义一致 */
function baseMatches(value: string, base?: string): boolean {
  const normalizedBase = normalizeOptionalString(base);
  if (!normalizedBase) return true;
  if (normalizedBase === '根目录') {
    return !value.includes('/') && !value.includes('\\');
  }
  return value === normalizedBase || value.startsWith(`${normalizedBase}/`);
}

/** 分页/分桶条数收敛：有限数 floor 后钳制 [1,200]，非法值回退默认 */
function safeLimit(value: unknown, fallback: number): number {
  const n = Number(value ?? fallback);
  return Number.isFinite(n)
    ? Math.min(200, Math.max(1, Math.floor(n)))
    : fallback;
}

/** 分页偏移收敛：有限数 floor 后 >=0，非法值回退 0 */
function safeOffset(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

/**
 * 知识源搜索融合服务
 *
 * 轻量封装：直接委托 `KnowledgeRouter.search()`（关键词+语义的 RRF 融合已在
 * Router 内完成），本层不做二次融合/重排序，仅做结果整形与分桶。
 */
export class UnifiedSearchService {
  private router: KnowledgeRouter;

  constructor(router: KnowledgeRouter) {
    this.router = router;
  }

  /**
   * 搜索知识源
   */
  async search(
    query: string,
    options?: {
      limit?: number;
      offset?: number;
      domain?: string;
      tags?: string[];
    }
  ): Promise<UnifiedSearchResult[]> {
    try {
      return await this.searchInternal(query, options);
    } catch (err) {
      logger.warn('知识源 docs 检索失败，返回空结果', {
        query,
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  private async searchInternal(
    query: string,
    options?: {
      limit?: number;
      offset?: number;
      domain?: string;
      tags?: string[];
    }
  ): Promise<UnifiedSearchResult[]> {
    const limit = safeLimit(options?.limit, 10);
    const offset = safeOffset(options?.offset);
    const domain = normalizeOptionalString(options?.domain);
    const tagList = normalizeFilterTagList(options?.tags);
    const results = await this.router.search(query, {
      maxResults: limit,
      minScore: 0.05,
      offset,
      domain,
      ...(tagList ? { tags: tagList } : {}),
    });

    return results.map((route: KnowledgeRoute) => ({
      type: 'knowledge' as const,
      score: route.score,
      title: route.title,
      content: route.snippet,
      snippet: route.snippet,
      source: `docs/${route.docPath}`,
      docPath: route.docPath,
      metadata: {
        category: route.category,
        matchType: route.matchType,
        isKnowledgeDoc: route.isKnowledgeDoc,
      },
    }));
  }

  /** 解析命中 tags 的文档路径集合（相对 knowledgeRoot，正斜杠）；无 tags 返回 null */
  private async resolveTaggedDocPaths(
    tags?: string[] | string
  ): Promise<Set<string> | null> {
    const wanted = (normalizeFilterTagList(tags) ?? []).map((t) =>
      t.toLowerCase()
    );
    if (wanted.length === 0) return null;
    const { getDefaultDigestService } =
      await import('../KnowledgeDigestService');
    const digests = await getDefaultDigestService().getAllDigests();
    const lower = new Set(wanted);
    const paths = new Set<string>();
    for (const d of digests) {
      if (d.tags.some((t) => lower.has(t.trim().toLowerCase()))) {
        paths.add(d.path.replace(/\\/g, '/').replace(/^\/+/, ''));
      }
    }
    return paths;
  }

  private sourceMatchesTaggedPaths(
    sourceFile: string | undefined,
    paths: Set<string>
  ): boolean {
    if (paths.size === 0 || !sourceFile) return false;
    const norm = sourceFile.replace(/\\/g, '/').replace(/^\/+/, '');
    for (const p of paths) {
      if (norm === p || norm.endsWith(`/${p}`) || p.endsWith(`/${norm}`)) {
        return true;
      }
    }
    return false;
  }

  /**
   * 分桶搜索（R3+B7）：docs（关键词+语义融合）/ rules（kg_rules）/
   * faqs（faq_entries）/ records（knowledge_records）/ sources（原文块页码）
   * B8：rules/records 支持 domain + base 过滤；faqs 支持 knowledgeBaseName(base) 过滤
   */
  async searchBucketed(
    query: string,
    options?: {
      limit?: number;
      offset?: number;
      domain?: string;
      base?: string;
      ruleLimit?: number;
      faqLimit?: number;
      recordLimit?: number;
      sourceLimit?: number;
      tags?: string[];
    }
  ): Promise<BucketedSearchResult> {
    const limit = safeLimit(options?.limit, 5);
    const offset = safeOffset(options?.offset);
    const ruleLimit = safeLimit(options?.ruleLimit, 5);
    const faqLimit = safeLimit(options?.faqLimit, 5);
    const recordLimit = safeLimit(options?.recordLimit, 5);
    const sourceLimit = safeLimit(options?.sourceLimit, 5);
    const base = normalizeOptionalString(options?.base);
    const domain = normalizeOptionalString(options?.domain);
    const needsBaseFilter = !!base;
    const tagList = normalizeFilterTagList(options?.tags);
    let taggedPaths: Set<string> | null = null;
    try {
      taggedPaths = await this.resolveTaggedDocPaths(tagList);
    } catch (err) {
      logger.warn('分桶检索标签解析失败，非 docs 桶降级为空过滤', {
        error: err instanceof Error ? err.message : String(err),
      });
      taggedPaths = new Set();
    }
    const needsTagFilter = taggedPaths !== null;
    const expandForFilters = (n: number): number =>
      needsBaseFilter || needsTagFilter
        ? Math.min(200, Math.max(n * 5, 20))
        : n;

    const degraded: string[] = [];
    let docs: UnifiedSearchResult[] = [];
    try {
      docs = await this.searchInternal(query, {
        limit: expandForFilters(limit),
        offset,
        domain,
        tags: tagList,
      });
      if (needsBaseFilter) {
        docs = docs
          .filter((d) => baseMatches(d.docPath ?? '', base))
          .slice(0, limit);
      }
    } catch (err) {
      degraded.push('docs');
      logger.warn('检索桶 docs 降级为空结果', {
        query,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // rules 桶：kg_rules（B8：domain 过滤 + base 前缀过滤；归属=当前请求身份）
    let rules: BucketedRuleItem[] = [];
    try {
      const rows = await getRuleStore().search(query, {
        limit: expandForFilters(ruleLimit),
        domain,
      });
      rules = rows
        .filter((r) => baseMatches(r.sourceFile, base))
        .filter(
          (r) =>
            !needsTagFilter ||
            this.sourceMatchesTaggedPaths(r.sourceFile, taggedPaths!)
        )
        .slice(0, ruleLimit)
        .map((r, idx) => ({
          bucket: 'rule' as const,
          ruleId: r.id,
          kind: r.kind,
          constraintStrength:
            r.constraintStrength as BucketedRuleItem['constraintStrength'],
          constraintLabel: strengthLabel(r.constraintStrength),
          statement: r.statement,
          snippet: r.statement,
          domain: r.domain,
          sourceFile: r.sourceFile,
          score: Math.max(0, ruleLimit - idx),
        }));
    } catch (err) {
      degraded.push('rules');
      logger.warn('检索桶 rules 降级为空结果', {
        query,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // faqs 桶（B8：base→knowledgeBaseName 过滤；缺省跨 base）
    let faqs: BucketedFaqItem[] = [];
    try {
      const rows = await getFAQService().search({
        query,
        topK: expandForFilters(faqLimit),
        knowledgeBaseName: base && base !== '根目录' ? base : undefined,
      });
      faqs = rows
        .filter((f) => matchesKnowledgeTags(f.tags, tagList))
        .slice(0, faqLimit)
        .map((f, idx) => ({
          bucket: 'faq' as const,
          id: f.id,
          question: f.question,
          answer: f.answer,
          category: f.category || undefined,
          knowledgeBaseName: f.knowledgeBaseName,
          score: Math.max(0, faqLimit - idx),
        }));
    } catch (err) {
      degraded.push('faqs');
      logger.warn('检索桶 faqs 降级为空结果', {
        query,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // records 桶（B7：knowledge_records 关键字命中；B8：domain/base 过滤）
    let records: BucketedRecordItem[] = [];
    try {
      const { getRecordStore } = await import('../record/RecordStore');
      const rows = await getRecordStore().search(query, {
        limit: expandForFilters(recordLimit),
        domain,
      });
      records = rows
        .filter((r) => baseMatches(r.sourceFile, base))
        .filter(
          (r) =>
            !needsTagFilter ||
            this.sourceMatchesTaggedPaths(r.sourceFile, taggedPaths!)
        )
        .slice(0, recordLimit)
        .map((r, idx) => ({
          bucket: 'record' as const,
          recordId: r.id,
          type: r.type,
          key: r.key,
          data: r.data,
          evidence: r.evidence,
          domain: r.domain,
          sourceFile: r.sourceFile,
          score: Math.max(0, recordLimit - idx),
        }));
    } catch (err) {
      degraded.push('records');
      logger.warn('检索桶 records 降级为空结果', {
        query,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // sources 桶（B7：R4 原文块页码命中，docPath 优先映射编译页）
    let sources: BucketedSourceItem[] = [];
    try {
      const { getSourceChunkStore, readRawMetaPages } =
        await import('../source/SourceChunkStore');
      const { basename, relative } = await import('path');
      const { resolveKnowledgeDir } =
        await import('@openliri/infra/environment');
      const knowledgeRoot = resolveKnowledgeDir();
      const sourceStore = getSourceChunkStore();
      const fetchLimit = Math.min(
        200,
        Math.max(expandForFilters(sourceLimit), 20)
      );
      const hits = await sourceStore.search(query, { limit: fetchLimit });
      for (const hit of hits) {
        if (sources.length >= sourceLimit) break;
        const relRaw = relative(knowledgeRoot, hit.rawPath)
          .split('\\')
          .join('/');
        let docPath = relRaw;
        let title = basename(hit.rawPath).replace(/\.[^.]+$/, '');
        try {
          const pages = await readRawMetaPages(hit.rawPath);
          if (pages.length > 0) {
            const rawBase = basename(hit.rawPath).replace(/\.[^.]+$/, '');
            const entry =
              pages.find(
                (p) => basename(p).replace(/\.md$/i, '') === rawBase
              ) ?? pages[0];
            docPath = relative(knowledgeRoot, entry).split('\\').join('/');
            title = basename(entry).replace(/\.md$/i, '');
          }
        } catch (err) {
          logger.debug('sources 桶元数据定位失败，回退 raw 路径', {
            rawPath: hit.rawPath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        if (!matchesKnowledgeDomain(docPath, domain)) continue;
        if (!baseMatches(docPath, base)) continue;
        if (
          needsTagFilter &&
          !this.sourceMatchesTaggedPaths(docPath, taggedPaths!)
        ) {
          continue;
        }
        sources.push({
          bucket: 'source' as const,
          docPath,
          rawPath: relRaw,
          title,
          page: hit.page,
          section: hit.section,
          text: hit.text.slice(0, 200),
          score: Math.max(0, sourceLimit - sources.length),
        });
      }
    } catch (err) {
      degraded.push('sources');
      logger.warn('检索桶 sources 降级为空结果', {
        query,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    return { docs, rules, faqs, records, sources, degraded };
  }
}

/** 创建搜索融合实例 */
export function createUnifiedSearchService(
  router: KnowledgeRouter
): UnifiedSearchService {
  return new UnifiedSearchService(router);
}
