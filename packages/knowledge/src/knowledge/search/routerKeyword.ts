/**
 * KnowledgeRouter 关键词搜索通道（从 KnowledgeRouter 拆出）。
 */
import type { KnowledgeRoute, KnowledgeRouterOptions } from '@openliri/docs';
import {
  tokenizeText,
  extractSnippet,
  findFirstMatchLine,
  matchesKnowledgeBase,
  matchesKnowledgeTags,
} from './routerText';

export interface KeywordSearchDoc {
  docPath: string;
  title: string;
  category: string;
  content: string;
  isKnowledgeDoc: boolean;
  domain?: string;
  tags?: string[];
}

export interface KeywordSearchContext {
  docs: KeywordSearchDoc[];
  tokenIndex: Map<string, Set<number>>;
  knownUsernames: string[];
  knowledgeDocBoost?: number;
}

/**
 * 关键字搜索：倒排索引候选集 + 分层权重打分。
 * 权重：知识库(+0.5) > 用户名(+0.4) > 标题(+0.3) > 内容(+0.2) > 目录(+0.1)
 */
export function keywordSearchRoutes(
  ctx: KeywordSearchContext,
  query: string,
  maxResults: number,
  minScore: number,
  options?: KnowledgeRouterOptions
): KnowledgeRoute[] {
  const queryTokens = tokenizeText(query);
  const lowerQuery = query.toLowerCase();

  if (queryTokens.length === 0) {
    return [];
  }

  const candidateIdxSet = new Set<number>();
  for (const token of queryTokens) {
    const docSet = ctx.tokenIndex.get(token);
    if (docSet) {
      for (const idx of docSet) {
        candidateIdxSet.add(idx);
      }
    }
  }

  let candidateDocs =
    candidateIdxSet.size > 0
      ? Array.from(candidateIdxSet).map((i) => ctx.docs[i]!)
      : ctx.docs;

  const domains =
    options?.domains ?? (options?.domain ? [options.domain] : undefined);
  if (domains && domains.length > 0) {
    candidateDocs = candidateDocs.filter(
      (d) => d.domain && domains.includes(d.domain)
    );
  }

  if (options?.onlyKnowledge) {
    candidateDocs = candidateDocs.filter((d) => d.isKnowledgeDoc);
  }

  if (options?.base) {
    candidateDocs = candidateDocs.filter((d) =>
      matchesKnowledgeBase(d.docPath, options.base)
    );
  }

  if (options?.tags && options.tags.length > 0) {
    candidateDocs = candidateDocs.filter((d) =>
      matchesKnowledgeTags(d.tags, options.tags)
    );
  }

  const results: KnowledgeRoute[] = [];

  for (const doc of candidateDocs) {
    const lowerTitle = doc.title.toLowerCase();
    const lowerCategory = doc.category.toLowerCase();
    const lowerContent = doc.content.toLowerCase();

    let bestScore = 0;
    let bestMatchType: KnowledgeRoute['matchType'] = 'keyword';

    if (doc.isKnowledgeDoc) {
      const hasMatch = queryTokens.some(
        (t) =>
          lowerTitle.includes(t) ||
          lowerContent.includes(t) ||
          lowerCategory.includes(t)
      );
      if (hasMatch) {
        bestScore = ctx.knowledgeDocBoost ?? 0.5;
        bestMatchType = 'knowledge';
      }
    }

    if (ctx.knownUsernames.length > 0) {
      const matchedUser = ctx.knownUsernames.some((u) =>
        lowerQuery.includes(u.toLowerCase())
      );
      if (
        matchedUser &&
        lowerContent.includes('@') &&
        queryTokens.some((t) => lowerContent.includes(t))
      ) {
        if (0.4 > bestScore) {
          bestScore = 0.4;
          bestMatchType = 'username';
        }
      }
    }

    const titleMatchCount = queryTokens.filter((t) =>
      lowerTitle.includes(t)
    ).length;
    if (titleMatchCount > 0) {
      const titleScore = 0.3 * (titleMatchCount / queryTokens.length);
      if (doc.isKnowledgeDoc) {
        bestScore = bestScore + titleScore;
      } else {
        bestScore = titleScore;
      }
      bestMatchType = 'title';
    }

    const contentMatchCount = queryTokens.filter((t) =>
      lowerContent.includes(t)
    ).length;
    if (contentMatchCount > 0) {
      const contentScore = 0.2 * (contentMatchCount / queryTokens.length);
      if (doc.isKnowledgeDoc) {
        bestScore = bestScore + contentScore;
      } else {
        bestScore = contentScore;
      }
      bestMatchType = 'keyword';
    }

    const dirMatchCount = queryTokens.filter((t) =>
      lowerCategory.includes(t)
    ).length;
    if (dirMatchCount > 0) {
      const dirScore = 0.1 * (dirMatchCount / queryTokens.length);
      if (doc.isKnowledgeDoc) {
        bestScore = bestScore + dirScore;
      } else {
        bestScore = dirScore;
      }
      bestMatchType = 'directory';
    }

    if (bestScore > 0 && bestScore >= minScore) {
      const matchedLine = findFirstMatchLine(doc.content, queryTokens);
      results.push({
        docPath: doc.docPath,
        title: doc.title,
        score: Math.round(bestScore * 100) / 100,
        category: doc.category,
        snippet: extractSnippet(doc.content, queryTokens),
        matchType: bestMatchType,
        isKnowledgeDoc: doc.isKnowledgeDoc,
        tags: doc.tags,
        ...(matchedLine !== undefined
          ? { startLine: matchedLine, endLine: matchedLine }
          : {}),
      });
    }
  }

  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.isKnowledgeDoc !== b.isKnowledgeDoc) return a.isKnowledgeDoc ? -1 : 1;
    return 0;
  });

  return results.slice(0, maxResults);
}
