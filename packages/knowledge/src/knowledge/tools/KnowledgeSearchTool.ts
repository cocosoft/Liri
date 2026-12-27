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
 * KnowledgeSearchTool — AI 会话中搜索知识库文档
 *
 * 使用 KnowledgeRouter 双通道（关键词+语义）检索。
 * 只读工具：不包含写盘/自动生成知识路径（写能力由独立写工具 + 审批承担）。
 * 迁移自 memory/tools/KnowledgeSearchTool.ts。
 */

import {
  Tool,
  ToolParam,
  ToolInfo,
} from '@openliri/infra/utils/toolContract/Tool';
import {
  ToolResult,
  ToolExecutionStatus,
} from '@openliri/infra/utils/toolContract/ToolResult';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import type {
  IKnowledgeSearch,
  KnowledgeRoute,
} from '@openliri/docs/knowledge-types';
import { resolveKnowledgeDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import {
  matchesKnowledgeBase,
  matchesKnowledgeDomain,
} from '../search/routerText';
const logger = getLogger('knowledge:tools:knowledgeSearchTool');
const MAX_SEARCH_OFFSET = 5000;

/**
 * 合并主检索（router）与补齐来源（原文块）结果：
 * 按 docPath 去重（保留高分）、过滤 minScore、按分数降序后统一应用 offset/limit。
 */
export function mergeSearchResults(
  primary: KnowledgeRoute[],
  extra: KnowledgeRoute[],
  options: { limit: number; offset: number; minScore: number }
): KnowledgeRoute[] {
  const byPath = new Map<string, KnowledgeRoute>();
  for (const route of [...primary, ...extra]) {
    if (route.score < options.minScore) continue;
    const existing = byPath.get(route.docPath);
    if (!existing || route.score > existing.score) {
      byPath.set(route.docPath, route);
    }
  }
  return [...byPath.values()]
    .sort((a, b) => b.score - a.score)
    .slice(options.offset, options.offset + options.limit);
}

export class KnowledgeSearchTool implements Tool {
  public name: string = 'knowledge_search';
  /** 2026-12-13：只读检索 ⇒ 免问（非 BaseTool，无 `getRiskClass`，必须显式声明） */
  public riskClass = 'read' as const;
  /** U-03（2026-12-13）：恢复接线后必须声明出参结构（成功分支 `data` 为命中数组） */
  public outputJsonSchema: Record<string, unknown> = {
    type: 'object',
    properties: {
      data: {
        type: 'array',
        items: { type: 'object' },
        description: '命中的知识文档（每条含文档元数据与摘句）',
      },
      error: { type: 'string', description: '失败原因（成功时为空）' },
    },
    required: ['data'],
  };
  public description: string =
    'Search and retrieve documents from the knowledge base. Use this to find documentation, guides, API references, and wiki articles.';
  public params: ToolParam[] = [
    {
      name: 'query',
      type: 'string',
      description: 'Search query for knowledge base documents',
      required: true,
    },
    {
      name: 'limit',
      type: 'number',
      description: 'Maximum number of results to return',
      required: false,
      default: 5,
    },
    {
      name: 'minScore',
      type: 'number',
      description:
        'Minimum relevance score (0-1), lower values return more results',
      required: false,
      default: 0.1,
    },
    {
      name: 'offset',
      type: 'number',
      description:
        'Pagination offset — skip the first N results. Use with limit for paginated browsing of search results.',
      required: false,
      default: 0,
    },
    {
      name: 'domain',
      type: 'string',
      description:
        'Limit search to a specific knowledge domain. Leave empty to search all domains.',
      required: false,
    },
    {
      name: 'base',
      type: 'string',
      description:
        "Limit search to a specific knowledge base. '根目录' searches only root-level documents; omit to search all bases.",
      required: false,
    },
    {
      name: 'tags',
      type: 'array',
      items: { type: 'string', description: 'Tag name' },
      description:
        'Limit search to documents with any of the specified tags (case-insensitive). Also accepts a comma-separated string.',
      required: false,
    },
    {
      name: 'recordType',
      type: 'string',
      description:
        'K2 记录检索：填写 records.yaml 中声明的记录类型（如 contract）时，' +
        '改为按主键/字段检索 knowledge_records 结构化记录（支持合同编号精确定位）。',
      required: false,
    },
    {
      name: 'ruleKind',
      type: 'string',
      description:
        'K3 规则检索：填写规则类别（policy/guideline/tip）时，' +
        '改为按规则陈述/触发场景检索 kg_rules 规则（结果携带强度 mandatory/should/may）。',
      required: false,
    },
  ];
  public aliases: string[] = ['knowledge', 'docs_search', 'find_doc'];
  public searchTips: string[] = [
    'knowledge',
    'docs',
    'documentation',
    'guide',
    'api',
    'reference',
    'wiki',
  ];
  public isEnabled: () => boolean = () => true;
  public isReadOnly: () => boolean = () => true;
  public isDestructive: () => boolean = () => false;
  public isConcurrencySafe: () => boolean = () => true;

  private router: IKnowledgeSearch;
  /** K4 证据回链：编译页 → raw 源映射缓存（会话内避免重复全目录扫描） */
  private evidenceIndex = new Map<string, string>();

  constructor(router: IKnowledgeSearch) {
    this.router = router;
  }

  /**
   * K4 证据回链：把 record/rule 的原文摘句装饰为 "doc.pdf#p.12" 引用
   * （页面 → raw 反查 + sidecar quote→page 定位，纯后端、无 LLM 调用）
   */
  private async decorateCitation(
    sourceFile: string,
    quote: string | undefined
  ): Promise<{ cite: string; page?: number } | null> {
    if (!quote || !sourceFile) return null;
    const { findRawForPage, loadSidecar, locateQuote, buildDocCitation } =
      await import('../evidence/EvidenceLocator');
    try {
      const rawDir = `${resolveKnowledgeDir()}/raw`;
      const raw = await findRawForPage(sourceFile, rawDir, this.evidenceIndex);
      if (!raw) return null;
      const sidecar = await loadSidecar(raw);
      const loc = locateQuote(sidecar, quote);
      if (!loc) return null;
      return { cite: buildDocCitation(raw, loc), page: loc.page };
    } catch {
      // @ignore-catch 定位装饰失败仅去掉引用，不影响检索结果
      return null;
    }
  }

  async execute(
    input: Record<string, unknown>,
    _context: ToolUseContext
  ): Promise<ToolResult<KnowledgeRoute[]>> {
    const startTime = Date.now();
    const query = input.query as string;

    if (!query || typeof query !== 'string' || query.trim().length === 0) {
      return {
        status: ToolExecutionStatus.FAILURE,
        error: 'query is required and must be a non-empty string',
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: '',
        metadata: {},
        executionId: `knowledge_search_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    }

    try {
      const rawLimit = Number(input.limit ?? 5);
      const limit = Number.isFinite(rawLimit)
        ? Math.min(50, Math.max(1, Math.floor(rawLimit)))
        : 5;
      const rawMinScore = Number(input.minScore ?? 0.1);
      const minScore = Number.isFinite(rawMinScore)
        ? Math.max(0, rawMinScore)
        : 0.1;
      const rawOffset = Number(input.offset ?? 0);
      const offset = Number.isFinite(rawOffset)
        ? Math.min(MAX_SEARCH_OFFSET, Math.max(0, Math.floor(rawOffset)))
        : 0;
      const asNonEmptyString = (value: unknown): string | undefined =>
        typeof value === 'string' && value.trim().length > 0
          ? value.trim()
          : undefined;
      const domain = asNonEmptyString(input.domain);
      const base = asNonEmptyString(input.base);
      const rawTags = input.tags;
      const tags = (
        Array.isArray(rawTags)
          ? rawTags.filter((t): t is string => typeof t === 'string')
          : typeof rawTags === 'string'
            ? rawTags.split(',')
            : []
      )
        .map((t) => t.trim())
        .filter(Boolean);
      const recordType = asNonEmptyString(input.recordType);

      // K2 记录检索模式：按记录类型查 knowledge_records（主键/字段精确匹配）
      if (recordType) {
        return this.searchRecords(
          query.trim(),
          recordType,
          limit,
          offset,
          minScore,
          domain,
          base,
          tags
        );
      }

      // K3 规则检索模式：按规则类别查 kg_rules（陈述/触发场景 + 强度标签）
      const ruleKind = asNonEmptyString(input.ruleKind);
      if (ruleKind) {
        return this.searchRules(
          query.trim(),
          ruleKind,
          limit,
          offset,
          minScore,
          domain,
          base,
          tags
        );
      }

      const fetchSize = Math.max(limit, offset + limit);
      const routerResults = await this.router.search(query.trim(), {
        maxResults: fetchSize,
        minScore,
        offset: 0,
        domain,
        ...(base ? { base } : {}),
        ...(tags.length > 0 ? { tags } : {}),
      });

      // R4 原文分块页码索引：docs 检索并入"原文块"命中（命中块携带页码，
      // snippet 前缀 (doc.pdf#p.N) 引用，覆盖 LLM 摘要页无原文逐字引用的场景）
      let sourceChunkCount = 0;
      const extraResults: KnowledgeRoute[] = [];
      try {
        const { getSourceChunkStore, readRawMetaPages } =
          await import('../source/SourceChunkStore');
        const { buildDocCitation } =
          await import('../evidence/EvidenceLocator');
        const { basename, relative } = await import('path');
        const sourceStore = getSourceChunkStore();
        const hits = await sourceStore.search(query.trim(), {
          limit: Math.max(1, Math.min(20, fetchSize)),
        });
        const knowledgeRoot = resolveKnowledgeDir();
        for (const hit of hits) {
          let docPath = relative(knowledgeRoot, hit.rawPath)
            .split('\\')
            .join('/');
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
            logger.debug('R4 元数据定位失败，回退 raw 相对路径', {
              rawPath: hit.rawPath,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          if (!matchesKnowledgeDomain(docPath, domain)) continue;
          if (!matchesKnowledgeBase(docPath, base)) continue;
          if (tags.length > 0) continue;
          const loc =
            hit.page !== undefined
              ? { page: hit.page, section: hit.section }
              : null;
          const cite = buildDocCitation(hit.rawPath, loc);
          extraResults.push({
            docPath,
            title,
            score: 0.9,
            category: 'document',
            snippet:
              loc && loc.page !== undefined
                ? `(${cite}) ${hit.text.slice(0, 180)}`
                : hit.text.slice(0, 180),
            matchType: 'keyword',
            isKnowledgeDoc: false,
          });
          sourceChunkCount++;
        }
      } catch (err) {
        logger.warning('R4 原文块检索失败（忽略）', { error: String(err) });
      }

      const results = mergeSearchResults(routerResults, extraResults, {
        limit,
        offset,
        minScore,
      });

      const metadata: Record<string, unknown> = {
        count: results.length,
        query: query.trim(),
        ...(sourceChunkCount > 0 ? { sourceChunkCount } : {}),
      };

      return {
        status: ToolExecutionStatus.SUCCESS,
        data: results,
        executionTime: Date.now() - startTime,
        output: JSON.stringify(results),
        errorOutput: '',
        metadata,
        executionId: `knowledge_search_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    } catch (error) {
      return {
        status: ToolExecutionStatus.FAILURE,
        error: error instanceof Error ? error.message : String(error),
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: error instanceof Error ? error.stack || '' : String(error),
        metadata: {},
        executionId: `knowledge_search_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    }
  }

  /**
   * 按 tags 解析命中标签的文档路径集合（相对 knowledgeRoot，正斜杠）。
   * tags 为空返回 null（不过滤）。
   */
  private async resolveTaggedPaths(
    tags: string[]
  ): Promise<Set<string> | null> {
    if (tags.length === 0) return null;
    const { getDefaultDigestService } =
      await import('../KnowledgeDigestService');
    const digests = await getDefaultDigestService().getAllDigests();
    const lower = new Set(tags.map((t) => t.toLowerCase()));
    const paths = new Set<string>();
    for (const d of digests) {
      if (d.tags.some((t) => lower.has(t.toLowerCase()))) {
        paths.add(d.path.replace(/\\/g, '/').replace(/^\/+/, ''));
      }
    }
    return paths;
  }

  private sourceMatchesTaggedPaths(
    sourceFile: string,
    paths: Set<string>
  ): boolean {
    if (paths.size === 0) return false;
    const norm = (sourceFile || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!norm) return false;
    for (const p of paths) {
      if (norm === p || norm.endsWith(`/${p}`) || p.endsWith(`/${norm}`)) {
        return true;
      }
    }
    return false;
  }

  /**
   * K2 记录检索：查 knowledge_records 结构化记录（主键/字段级）
   */
  private async searchRecords(
    query: string,
    recordType: string,
    limit: number,
    offset: number,
    minScore: number,
    domain?: string,
    base?: string,
    tags: string[] = []
  ): Promise<ToolResult<KnowledgeRoute[]>> {
    const startTime = Date.now();
    const executionId = `knowledge_search_${Date.now()}`;
    const { getRecordStore } = await import('../record/RecordStore');
    const store = getRecordStore();
    const taggedPaths = await this.resolveTaggedPaths(tags);
    const fetchLimit = taggedPaths
      ? Math.min(500, (offset + limit) * 5)
      : offset + limit;
    const rows = await store.search(query, {
      type: recordType,
      domain,
      limit: fetchLimit,
    });
    const results: KnowledgeRoute[] = [];
    for (const r of rows) {
      if (!matchesKnowledgeBase(r.sourceFile, base)) continue;
      if (
        taggedPaths &&
        !this.sourceMatchesTaggedPaths(r.sourceFile, taggedPaths)
      ) {
        continue;
      }
      const quote = Object.values(r.evidence).find(
        (v): v is string => typeof v === 'string' && v.length > 0
      );
      const deco = await this.decorateCitation(r.sourceFile, quote);
      results.push({
        docPath: r.sourceFile,
        title: `${r.type}:${r.key}`,
        score: 1,
        category: 'record',
        snippet:
          (deco ? `(${deco.cite}) ` : '') +
          JSON.stringify({ fields: r.data, evidence: r.evidence }),
        matchType: 'keyword',
        isKnowledgeDoc: false,
      });
    }
    const paged = results
      .filter((r) => r.score >= minScore)
      .slice(offset, offset + limit);
    logger.info('记录检索完成', {
      query,
      recordType,
      count: paged.length,
    });
    return {
      status: ToolExecutionStatus.SUCCESS,
      data: paged,
      executionTime: Date.now() - startTime,
      output: JSON.stringify(paged),
      errorOutput: '',
      metadata: {
        count: paged.length,
        query,
        recordType,
        mode: 'record',
      },
      executionId,
      toolName: this.name,
      timestamp: Date.now(),
    };
  }

  /**
   * K3 规则检索：查 kg_rules（陈述/触发场景 + 强度标签）
   */
  private async searchRules(
    query: string,
    ruleKind: string,
    limit: number,
    offset: number,
    minScore: number,
    domain?: string,
    base?: string,
    tags: string[] = []
  ): Promise<ToolResult<KnowledgeRoute[]>> {
    const startTime = Date.now();
    const executionId = `knowledge_search_${Date.now()}`;
    const { getRuleStore } = await import('../rule/RuleStore');
    const store = getRuleStore();
    const taggedPaths = await this.resolveTaggedPaths(tags);
    const fetchLimit = taggedPaths
      ? Math.min(500, (offset + limit) * 5)
      : offset + limit;
    const rows = await store.search(query, {
      kind: ruleKind as 'policy' | 'guideline' | 'tip',
      domain,
      limit: fetchLimit,
    });
    const results: KnowledgeRoute[] = [];
    for (const r of rows) {
      if (!matchesKnowledgeBase(r.sourceFile, base)) continue;
      if (
        taggedPaths &&
        !this.sourceMatchesTaggedPaths(r.sourceFile, taggedPaths)
      ) {
        continue;
      }
      const quote = r.evidence.statement ?? '';
      const deco = await this.decorateCitation(
        r.sourceFile,
        quote || undefined
      );
      results.push({
        docPath: r.sourceFile,
        title: `${r.kind}:${r.statement.slice(0, 40)}`,
        score: 1,
        category: 'rule',
        snippet: `[${r.constraintStrength}]${deco ? ` (${deco.cite})` : ''} ${r.statement}${quote ? `（原文：${quote.slice(0, 80)}）` : ''}`,
        matchType: 'keyword',
        isKnowledgeDoc: false,
      });
    }
    const paged = results
      .filter((r) => r.score >= minScore)
      .slice(offset, offset + limit);
    logger.info('规则检索完成', {
      query,
      ruleKind,
      count: paged.length,
    });
    return {
      status: ToolExecutionStatus.SUCCESS,
      data: paged,
      executionTime: Date.now() - startTime,
      output: JSON.stringify(paged),
      errorOutput: '',
      metadata: {
        count: paged.length,
        query,
        ruleKind,
        mode: 'rule',
      },
      executionId,
      toolName: this.name,
      timestamp: Date.now(),
    };
  }

  getInfo(): ToolInfo {
    return {
      name: this.name,
      description: this.description,
      params: this.params,
      aliases: this.aliases,
      searchTips: this.searchTips,
      enabled: this.isEnabled(),
      readOnly: this.isReadOnly(),
      destructive: this.isDestructive(),
      concurrencySafe: this.isConcurrencySafe(),
      // U-03（2026-10-19）：显式效果声明 —— 只读检索 ⇒ 幂等、无副作用
      idempotent: true,
      sideEffect: 'none',
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'block',
    };
  }
}

export function createKnowledgeSearchTool(router: IKnowledgeSearch): Tool {
  return new KnowledgeSearchTool(router);
}
