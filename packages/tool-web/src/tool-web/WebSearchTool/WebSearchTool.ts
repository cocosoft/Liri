import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * WebSearch 工具
 *
 * 提供网络搜索功能
 * 使用 Bing 搜索 API
 */

import { z } from 'zod';
import { BaseTool } from '@openliri/tool-base';
import { ToolTag } from '@openliri/infra/utils/toolContract/Tool';
import type {
  ToolResult,
  ToolUseContext,
  ToolParam,
  ToolCallProgress,
  InterruptBehavior,
  ToolValidationResult,
} from '@openliri/infra/utils/toolContract';
import { createToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import { buildUserAgent } from '@openliri/infra/constants';
import { getLogger } from '@openliri/infra/monitoring';
import { getRuntimeConfig } from '@openliri/infra/config';
import { handleError } from '@openliri/infra/error/handleError';
import { StringUtils } from '@openliri/infra/common/utils';
import type { SearchResult } from './providers';
import { resolveCitationUrl } from './citationRedirect';
import { extractReadableContent } from '../WebFetchTool/readability';
import { extractPdfTextFromBuffer } from '../WebFetchTool/pdfText';
import { TTLCache } from '@openliri/infra/utils/cache';
import {
  BING_SEARCH_BASE_URL,
  DUCKDUCKGO_HTML_SEARCH_BASE_URL,
} from '../searchSites';
import {
  describeOutboundFailure,
  outboundFetch,
} from '@openliri/infra/utils/outboundFetch';

const logger = getLogger('tools:webSearch');

/**
 * 查询文字体系（2026-12-07）
 *
 * 背景：`language` 缺省为 `zh-CN`，此前直接映射成 `kl=cn-zh`。当查询是西里尔/阿拉伯/
 * 传统蒙古文时，这会把查询强行塞进中文区索引 —— 真机表现为“蒙古语查询返回影视站/Kimi 官网”。
 * 区域必须由**查询本身**决定，而不是调用方的默认语言。
 */
type QueryScript =
  | 'han'
  | 'kana'
  | 'hangul'
  | 'cyrillic'
  | 'arabic'
  | 'mongolian'
  | 'latin'
  | 'other';

function detectQueryScript(query: string): QueryScript {
  if (/[\u1800-\u18AF]/.test(query)) return 'mongolian';
  if (/[\u0400-\u04FF]/.test(query)) return 'cyrillic';
  if (/[\u0600-\u06FF]/.test(query)) return 'arabic';
  if (/[\uAC00-\uD7AF\u1100-\u11FF]/.test(query)) return 'hangul';
  if (/[\u3040-\u30FF]/.test(query)) return 'kana';
  if (/[\u4E00-\u9FFF\u3400-\u4DBF]/.test(query)) return 'han';
  if (/[A-Za-z]/.test(query)) return 'latin';
  return 'other';
}

/**
 * DuckDuckGo 的 `kl` 区域码。
 * 非拉丁/非汉字查询一律 `wt-wt`（无区域偏好），避免被 `language` 默认值劫持。
 */
export function resolveDuckDuckGoRegion(
  language: string,
  query: string
): string {
  const REGION_MAP: Record<string, string> = {
    'zh-CN': 'cn-zh',
    'zh-TW': 'tw-zh',
    'zh-HK': 'hk-zh',
    en: 'us-en',
    'en-US': 'us-en',
    'en-GB': 'uk-en',
    tr: 'tr-tr',
    ja: 'jp-jp',
    ko: 'kr-kr',
    de: 'de-de',
    fr: 'fr-fr',
    es: 'es-es',
    ru: 'ru-ru',
    pt: 'br-pt',
    it: 'it-it',
    ar: 'xa-ar',
  };
  const script = detectQueryScript(query);
  const lower = language.toLowerCase();
  if (script === 'kana') return 'jp-jp';
  if (script === 'hangul') return 'kr-kr';
  if (script === 'han') {
    if (lower.startsWith('zh-tw')) return 'tw-zh';
    if (lower.startsWith('zh-hk')) return 'hk-zh';
    if (lower.startsWith('zh')) return 'cn-zh';
    return 'wt-wt';
  }
  if (script !== 'latin') return 'wt-wt';
  // 拉丁查询 + 默认中文 language ⇒ 不要塞进中文区
  if (lower.startsWith('zh')) return 'wt-wt';
  return REGION_MAP[language] ?? REGION_MAP[language.split('-')[0]] ?? 'wt-wt';
}

/**
 * Bing `setlang`：非拉丁查询不硬塞语言（交给 Bing 按查询判断）；
 * 拉丁查询在默认 zh-CN 下退回 en-US，避免区域劫持。
 */
export function resolveBingLanguage(
  language: string,
  query: string
): string | null {
  const script = detectQueryScript(query);
  if (script === 'arabic') return 'ar';
  if (script === 'hangul') return 'ko';
  if (script === 'kana') return 'ja';
  if (script === 'han') {
    const lower = language.toLowerCase();
    if (lower.startsWith('zh-tw')) return 'zh-TW';
    if (lower.startsWith('zh-hk')) return 'zh-HK';
    return 'zh-CN';
  }
  if (script !== 'latin') return null;
  const lower = language.toLowerCase();
  if (lower.startsWith('zh') || lower === 'auto') return 'en-US';
  return language;
}

/** DuckDuckGo HTML 分页数（P1-8：单引擎召回率主要靠翻页） */
const DDG_PAGE_COUNT = 3;
const DDG_PAGE_SIZE = 30;

/** 构建搜索通道 URL（区域/语言/safeSearch 都在这里落成真实请求参数） */
export function buildSearchChannels(
  query: string,
  language: string,
  maxResults: number,
  safeSearch: boolean
): Array<{ name: 'duckduckgo' | 'bing'; url: string }> {
  const channels: Array<{ name: 'duckduckgo' | 'bing'; url: string }> = [];
  for (let page = 0; page < DDG_PAGE_COUNT; page++) {
    const ddgUrl = new URL(DUCKDUCKGO_HTML_SEARCH_BASE_URL);
    ddgUrl.searchParams.set('q', query);
    ddgUrl.searchParams.set('kl', resolveDuckDuckGoRegion(language, query));
    ddgUrl.searchParams.set('kp', safeSearch ? '1' : '-1');
    if (page > 0) ddgUrl.searchParams.set('s', String(page * DDG_PAGE_SIZE));
    channels.push({ name: 'duckduckgo', url: ddgUrl.toString() });
  }

  const bingLanguage = resolveBingLanguage(language, query);
  const bingUrl = new URL(BING_SEARCH_BASE_URL);
  bingUrl.searchParams.set('q', query);
  bingUrl.searchParams.set('count', String(maxResults));
  if (bingLanguage) bingUrl.searchParams.set('setlang', bingLanguage);
  bingUrl.searchParams.set('adlt', safeSearch ? 'strict' : 'off');
  channels.push({ name: 'bing', url: bingUrl.toString() });

  return channels;
}

/** OpenAlex 免费 JSON API（P1-9：学术通道，比爬 HTML 稳定一个数量级） */
export function buildOpenAlexUrl(query: string, maxResults: number): string {
  const url = new URL('https://api.openalex.org/works');
  url.searchParams.set('search', query);
  url.searchParams.set(
    'per-page',
    String(Math.min(Math.max(maxResults, 1), 25))
  );
  return url.toString();
}

/** arXiv Atom API（P1-9：预印本通道） */
export function buildArxivSearchUrl(query: string, maxResults: number): string {
  const url = new URL('https://export.arxiv.org/api/query');
  url.searchParams.set('search_query', `all:${query}`);
  url.searchParams.set('start', '0');
  url.searchParams.set(
    'max_results',
    String(Math.min(Math.max(maxResults, 1), 25))
  );
  return url.toString();
}

/** Crossref 免费 JSON API（P3：DOI 学术通道） */
export function buildCrossrefUrl(query: string, maxResults: number): string {
  const url = new URL('https://api.crossref.org/works');
  url.searchParams.set('query', query);
  url.searchParams.set('rows', String(Math.min(Math.max(maxResults, 1), 25)));
  return url.toString();
}

/** Semantic Scholar Graph API（P3：免费学术检索；可能 429，失败即跳过） */
export function buildSemanticScholarUrl(
  query: string,
  maxResults: number
): string {
  const url = new URL('https://api.semanticscholar.org/graph/v1/paper/search');
  url.searchParams.set('query', query);
  url.searchParams.set('limit', String(Math.min(Math.max(maxResults, 1), 25)));
  url.searchParams.set('fields', 'title,url,abstract,publicationDate');
  return url.toString();
}

/** CORE v3 API（P3；需 `CORE_API_KEY`，无 key 时不建任务） */
export function buildCoreUrl(query: string, maxResults: number): string {
  const url = new URL('https://api.core.ac.uk/v3/search/works');
  url.searchParams.set('q', query);
  url.searchParams.set('limit', String(Math.min(Math.max(maxResults, 1), 25)));
  return url.toString();
}

/** BASE HTTP API（P3；需 `BASE_API_KEY`，无 key 时不建任务） */
export function buildBaseUrl(
  query: string,
  maxResults: number,
  apiKey: string
): string {
  const url = new URL(
    'https://api.base-search.net/cgi-bin/BaseHttpSearchInterface.fcgi'
  );
  url.searchParams.set('func', 'PerformSearch');
  url.searchParams.set('query', query);
  url.searchParams.set('format', 'json');
  url.searchParams.set('hits', String(Math.min(Math.max(maxResults, 1), 25)));
  url.searchParams.set('apikey', apiKey);
  return url.toString();
}

/** DC 字段可能是字符串或数组，统一取第一个非空字符串 */
function firstTextValue(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' && item.trim()) return item.trim();
    }
  }
  return '';
}

/** DC 字段转字符串列表（供 identifier 里挑可点击的 http 链接） */
function toStringList(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string');
  }
  return [];
}

/**
 * 解析 CORE v3 JSON（P3；需 `CORE_API_KEY`）
 *
 * 字段依据 CORE v3 `search/works` 响应：`results[]` 含
 * `title / abstract|fullText / doi / downloadUrl / id / yearPublished`。
 */
export function parseCoreResults(
  json: string,
  maxResults: number
): SearchResult[] | null {
  try {
    const data = JSON.parse(json) as {
      results?: Array<Record<string, unknown>>;
    };
    if (!Array.isArray(data.results)) return null;
    const results: SearchResult[] = [];
    for (const item of data.results) {
      if (results.length >= maxResults) break;
      const title = firstTextValue(item.title);
      const doi = firstTextValue(item.doi);
      const downloadUrl = firstTextValue(item.downloadUrl);
      const id =
        typeof item.id === 'string' || typeof item.id === 'number'
          ? String(item.id)
          : '';
      const url =
        downloadUrl ||
        (doi
          ? `https://doi.org/${doi}`
          : id
            ? `https://core.ac.uk/works/${id}`
            : '');
      if (!title || !url) continue;
      const abstract =
        firstTextValue(item.abstract) || firstTextValue(item.fullText);
      const year =
        typeof item.yearPublished === 'number'
          ? ` (${item.yearPublished})`
          : '';
      results.push({
        title: decodeSearchText(title),
        url,
        snippet: `${decodeSearchText(abstract)}${year}`.trim().slice(0, 300),
        source: 'core',
      });
    }
    return results.length > 0 ? results : null;
  } catch {
    // @ignore-catch — CORE 响应解析失败时该通道按无结果返回
    return null;
  }
}

/**
 * 解析 BASE JSON（P3；需 `BASE_API_KEY`）
 *
 * BASE 的 JSON 走 Dublin Core 小写拼接字段（`dctitle` / `dcdescription` /
 * `dcidentifier` / `dcyear`），而不是 `title`。此前只读 `title` 会导致
 * 真实响应被整体丢弃（解析结果为空）。
 */
export function parseBaseResults(
  json: string,
  maxResults: number
): SearchResult[] | null {
  try {
    const root = JSON.parse(json) as Record<string, unknown>;
    const response = (root.response ?? root) as Record<string, unknown>;
    const docs = response.docs ?? root.docs;
    if (!Array.isArray(docs)) return null;
    const results: SearchResult[] = [];
    for (const raw of docs) {
      if (results.length >= maxResults) break;
      if (!raw || typeof raw !== 'object') continue;
      const doc = raw as Record<string, unknown>;
      const title = firstTextValue(doc.dctitle) || firstTextValue(doc.title);
      const url = toStringList(doc.dcidentifier).find((value) =>
        /^https?:\/\//i.test(value)
      );
      if (!title || !url) continue;
      const abstract =
        firstTextValue(doc.dcdescription) || firstTextValue(doc.description);
      const year = firstTextValue(doc.dcyear) || firstTextValue(doc.year);
      results.push({
        title: decodeSearchText(title),
        url,
        snippet: `${decodeSearchText(abstract)}${year ? ` (${year})` : ''}`
          .trim()
          .slice(0, 300),
        source: 'base',
      });
    }
    return results.length > 0 ? results : null;
  } catch {
    // @ignore-catch — BASE 响应解析失败时该通道按无结果返回
    return null;
  }
}

/** 需 API Key 的学术通道鉴权失败时给出可排查提示（密钥缺失时根本不会建任务） */
function warnIfAcademicAuthFailed(engine: string, status: number): void {
  if (
    (engine === 'core' || engine === 'base') &&
    (status === 401 || status === 403)
  ) {
    logger.warn(
      `${engine} 鉴权失败（HTTP ${status}）：请检查 ${engine.toUpperCase()}_API_KEY 是否有效`
    );
  }
}

/** 把 OpenAlex 的倒排摘要还原成可读文本（只取前 300 字） */
function reconstructOpenAlexAbstract(index: unknown): string {
  if (!index || typeof index !== 'object') return '';
  const positions: Array<{ position: number; word: string }> = [];
  for (const [word, pos] of Object.entries(index as Record<string, unknown>)) {
    if (!Array.isArray(pos)) continue;
    for (const p of pos) {
      if (typeof p === 'number') positions.push({ position: p, word });
    }
  }
  return positions
    .sort((a, b) => a.position - b.position)
    .map((x) => x.word)
    .join(' ')
    .slice(0, 300);
}

/** 合并去重用的 URL 归一：去 hash / 尾斜杠 / www 前缀 */
function normalizeResultUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    parsed.hostname = parsed.hostname.replace(/^www\./i, '');
    return parsed.toString().replace(/\/$/, '');
  } catch {
    // @ignore-catch — URL 解析失败时按原始字符串去 hash/尾斜杠降级
    return url.replace(/#.*$/, '').replace(/\/$/, '');
  }
}

/** 学术通道（超时预算与 RRF 权重共用同一份清单） */
const ACADEMIC_ENGINES: ReadonlySet<string> = new Set([
  'openalex',
  'arxiv',
  'crossref',
  'semanticscholar',
  'core',
  'base',
]);

/**
 * Reciprocal Rank Fusion（P1-7）：多引擎/多页结果按排名融合。
 * 同一 URL 被多个引擎命中 ⇒ 分数累加，排在单引擎结果之前。
 */
export function mergeRankedResults(
  lists: Array<{ engine: string; results: SearchResult[] }>,
  limit: number,
  /**
   * 学术通道的 RRF 权重（2026-12-07，P3）。
   *
   * 学术通道通常只回 3~5 条，与网页 30 条同权会让"纯网页意图"被少量学术条目挤占名额。
   * 默认 1 = 不改变既有行为；由调用方按查询意图传入温和系数（见 `resolveAcademicRrfWeight`）。
   */
  academicWeight = 1
): SearchResult[] {
  const merged = new Map<
    string,
    {
      result: SearchResult;
      score: number;
      bestRank: number;
      bestEngine: string;
    }
  >();

  for (const { engine, results } of lists) {
    const weight = ACADEMIC_ENGINES.has(engine) ? academicWeight : 1;
    results.forEach((result, index) => {
      const key = normalizeResultUrl(result.url);
      const rrf = (1 / (60 + index + 1)) * weight;
      const existing = merged.get(key);
      if (existing) {
        existing.score += rrf;
        if (index < existing.bestRank) {
          existing.bestRank = index;
          existing.bestEngine = engine;
        }
      } else {
        merged.set(key, {
          result: { ...result, source: engine },
          score: rrf,
          bestRank: index,
          bestEngine: engine,
        });
      }
    });
  }

  return [...merged.values()]
    .sort((a, b) => b.score - a.score || a.bestRank - b.bestRank)
    .slice(0, limit)
    .map((entry, index) => ({
      ...entry.result,
      source: entry.bestEngine,
      rank: index + 1,
    }));
}

/**
 * P2-11 术语桥：跨文字映射（真机：西里尔蒙古语查询需要同时试中文/英文术语）。
 * 只扩写一个主术语并限制 3 条，避免组合爆炸。
 */
const TERM_BRIDGES: Array<{ patterns: RegExp[]; variants: string[] }> = [
  {
    patterns: [/元朝|元代|元史|yuan\s*dynasty|yuan\s*empire|юань\s*улс/i],
    variants: ['元朝', 'Yuan dynasty', 'Юань улс'],
  },
  {
    patterns: [/蒙古|mongol(ia)?|монгол/i],
    variants: ['蒙古', 'Mongolia', 'Монгол'],
  },
  {
    patterns: [
      /史料|历史研究|historiography|historical\s+sources|түүх|судалгаа/i,
    ],
    variants: ['史料', 'historiography', 'түүх судалгаа'],
  },
];

export function expandQueryVariants(query: string): string[] {
  const variants = new Set<string>([query]);
  for (const bridge of TERM_BRIDGES) {
    const pattern = bridge.patterns.find((candidate) => candidate.test(query));
    if (!pattern) continue;
    const match = query.match(pattern);
    if (!match?.[0]) continue;
    for (const variant of bridge.variants) {
      const expanded = query
        .replace(match[0], ` ${variant} `)
        .replace(/\s+/g, ' ')
        .trim();
      if (expanded) variants.add(expanded);
    }
    break;
  }
  return [...variants].slice(0, 3);
}

/**
 * P2-10 查询分解：模型可显式传入研究级子查询（机构/学者/期刊/会议/史料…）。
 * 工具侧只负责并行执行 + RRF 融合，不在本地硬编码研究语境。
 */
export function resolveSearchQueries(
  query: string,
  queries?: unknown
): string[] {
  const list: string[] = [];
  const push = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed && !list.includes(trimmed)) list.push(trimmed);
  };
  push(query);
  if (Array.isArray(queries)) {
    for (const item of queries) {
      if (typeof item === 'string') push(item);
      if (list.length >= 5) break;
    }
  }
  return list.slice(0, 5);
}

const SEARCH_RESULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** P2-13：同 query 的 24h 快照缓存（研究场景最忌“两次结果不同”） */
const searchResultCache = new TTLCache<WebSearchResult>(
  50,
  SEARCH_RESULT_CACHE_TTL_MS
);

/**
 * 单通道超时预算（2026-12-07）。
 *
 * 真机背景（session_mxcv9h0hbc7e5835f5）：此前所有通道共享一个 30s 全局超时，
 * 整体耗时由最慢通道决定；研究级检索里学术 API 偶发挂起会把网页结果一起拖住。
 * 现改为"谁回来算谁"：网页 8s、学术 12s，均不超过用户总超时。
 */
const WEB_CHANNEL_TIMEOUT_MS = 8000;
const ACADEMIC_CHANNEL_TIMEOUT_MS = 12000;

/** 单通道超时（导出供单测锁定预算口径） */
export function resolveChannelTimeoutMs(
  engine: string,
  overallTimeoutMs: number
): number {
  const budget = ACADEMIC_ENGINES.has(engine)
    ? ACADEMIC_CHANNEL_TIMEOUT_MS
    : WEB_CHANNEL_TIMEOUT_MS;
  return Math.max(1000, Math.min(budget, overallTimeoutMs));
}

/**
 * 查询意图 → 学术通道 RRF 权重（2026-12-07，P3）。
 *
 * 只做**温和**偏置，不是硬过滤：学术查询略微提前，普通查询略微让位网页；
 * 同 URL 多通道命中仍会累加分（RRF 主体不变）。
 */
const ACADEMIC_RRF_WEIGHT_DEFAULT = 0.85;
const ACADEMIC_RRF_WEIGHT_ACADEMIC_QUERY = 1.2;
const ACADEMIC_QUERY_PATTERN =
  /(?:\b(?:paper|papers|study|studies|research|journal|arxiv|doi|review|literature)\b|文献|论文|研究|期刊|学术|综述|史料)/i;

export function resolveAcademicRrfWeight(query: string): number {
  return ACADEMIC_QUERY_PATTERN.test(query)
    ? ACADEMIC_RRF_WEIGHT_ACADEMIC_QUERY
    : ACADEMIC_RRF_WEIGHT_DEFAULT;
}

export function buildSearchCacheKey(params: {
  query: string;
  language: string;
  maxResults: number;
  safeSearch: boolean;
  fetchTopN: number;
  queries?: string[];
  /** 当前可用通道集（2026-12-07）：配置了 CORE/BASE key 后不应命中旧快照 */
  channels?: string[];
}): string {
  return JSON.stringify([
    params.query.trim().toLowerCase(),
    params.language.toLowerCase(),
    params.maxResults,
    params.safeSearch,
    params.fetchTopN,
    (params.queries ?? []).map((q) => q.trim().toLowerCase()),
    [...(params.channels ?? [])].sort(),
  ]);
}

/** P2-14：非拉丁查询的结果若标题/摘要完全不匹配其文字体系 ⇒ 提示可能区域劫持 */
function detectRegionMismatch(
  query: string,
  results: SearchResult[]
): string | null {
  const script = detectQueryScript(query);
  if (script === 'latin' || script === 'other') return null;
  const webResults = results
    .filter((r) => r.source === 'duckduckgo' || r.source === 'bing')
    .slice(0, 5);
  if (webResults.length === 0) return null;
  const pattern =
    script === 'han'
      ? /[\u4E00-\u9FFF]/
      : script === 'cyrillic'
        ? /[\u0400-\u04FF]/
        : script === 'arabic'
          ? /[\u0600-\u06FF]/
          : script === 'mongolian'
            ? /[\u1800-\u18AF]/
            : script === 'kana'
              ? /[\u3040-\u30FF]/
              : /[\uAC00-\uD7AF]/;
  const matched = webResults.filter((r) =>
    pattern.test(`${r.title} ${r.snippet}`)
  ).length;
  if (matched > 0) return null;
  return '检索结果的标题/摘要与查询文字体系完全不匹配，可能存在区域/语言劫持；建议检查区域参数或更换查询。';
}

function decodeSearchText(raw: string): string {
  // 行内标签（DDG 的 `<b>` 高亮常嵌在词中间，如 `İ<b>stanbul</b>`）必须用空串剥离，
  // 用空格会切出 "İ stanbul" 这类断词
  return StringUtils.unescapeHtml(raw.replace(/<[^>]+>/g, ''))
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** DuckDuckGo 的结果链接是 `//duckduckgo.com/l/?uddg=<真实 URL>`，需解出真实地址 */
function resolveDuckDuckGoHref(href: string): string {
  try {
    const url = new URL(href, 'https://duckduckgo.com');
    const direct = url.searchParams.get('uddg');
    return direct ? decodeURIComponent(direct) : href;
  } catch {
    // @ignore-catch — DuckDuckGo 链接解析/解码失败时保留原始 href
    return href;
  }
}

/**
 * WebSearch 输入模式
 */
const WebSearchInputSchema = z.strictObject({
  query: z.string().min(1, '搜索查询不能为空').describe('搜索查询关键词'),
  maxResults: z
    .number()
    .int()
    .positive()
    .max(100)
    .optional()
    .default(10)
    .describe('最大返回结果数'),
  language: z
    .string()
    .optional()
    .default('zh-CN')
    .describe('语言代码（如 "zh-CN", "en-US"），默认中文'),
  safeSearch: z
    .boolean()
    .optional()
    .default(true)
    .describe('启用安全搜索过滤成人内容'),
  timeout: z
    .number()
    .int()
    .positive()
    .max(120000)
    .optional()
    .default(30000)
    .describe('超时时间（毫秒）'),
  fetchTopN: z
    .number()
    .int()
    .min(0)
    .max(5)
    .optional()
    .default(0)
    .describe('抓取前 N 条结果的正文摘录（0=仅 snippet）'),
  queries: z
    .array(z.string().min(1))
    .max(5)
    .optional()
    .default([])
    .describe('研究级子查询（可选；与 query 并行检索后 RRF 融合）'),
});

/**
 * U-03（2026-10-19）：模型可见出参结构（下发为 `output_schema`）。
 * 与 `WebSearchResult` 对齐；无结果分支额外带 `message`、且无 `searchUrl/safeSearch`
 * ⇒ 后两者标为可选（不虚构必填）。
 */
const WEB_SEARCH_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    query: { type: 'string', description: '检索词' },
    results: {
      type: 'array',
      description: '检索结果（已按 maxResults 截断）',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '标题' },
          url: { type: 'string', description: '链接' },
          snippet: { type: 'string', description: '摘要' },
          source: { type: 'string', description: '来源站点' },
          originalUrl: {
            type: 'string',
            description: '跳转前的原始链接（引用可回溯）',
          },
          fetchedAt: { type: 'string', description: '检索时间（ISO 8601）' },
          contentExcerpt: {
            type: 'string',
            description: '正文摘录（fetchTopN>0 时抓取）',
          },
          rank: { type: 'number', description: '排序位次' },
        },
        required: ['title', 'url', 'snippet'],
      },
    },
    totalResults: { type: 'number', description: '命中总数（未截断）' },
    searchUrl: { type: 'string', description: '实际请求的搜索地址' },
    safeSearch: { type: 'boolean', description: '是否启用安全搜索' },
    message: { type: 'string', description: '无结果时的说明（仅该分支出现）' },
  },
  required: ['query', 'results', 'totalResults'],
};

export class WebSearchTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.web_search;
  description =
    '搜索网络信息。用于查找时事、事实、文档或任何需要最新互联网资源的主题。';

  /** U-03（2026-10-19）：模型可见出参结构 */
  override outputJsonSchema = WEB_SEARCH_OUTPUT_JSON_SCHEMA;

  override tags = [ToolTag.NETWORK, ToolTag.READ];

  params: ToolParam[] = [
    {
      name: 'query',
      type: 'string',
      description: '搜索查询关键词',
      required: true,
      default: '',
    },
    {
      name: 'maxResults',
      type: 'number',
      description: '最大返回结果数',
      required: false,
      default: 10,
    },
    {
      name: 'language',
      type: 'string',
      description: '结果语言代码（如 "zh-CN"、"en-US"）',
      required: false,
      default: 'zh-CN',
    },
    {
      name: 'safeSearch',
      type: 'boolean',
      description: '启用安全搜索以过滤成人内容',
      required: false,
      default: true,
    },
    {
      name: 'timeout',
      type: 'number',
      description: '超时时间（毫秒）',
      required: false,
      default: 30000,
    },
    {
      name: 'fetchTopN',
      type: 'number',
      description: '抓取前 N 条结果的正文摘录（0=仅 snippet，1-5=研究级正文）',
      required: false,
      default: 0,
    },
    {
      name: 'queries',
      type: 'array',
      description:
        '研究级子查询（可选；最多 5 条，与 query 并行检索后 RRF 融合）',
      required: false,
      default: [],
      items: { type: 'string', description: '子查询' },
      maxLength: 5,
    },
  ];

  // 2026-11-23（P1-b）：`search` 已归 `grep`（搜索代码语义）；别名必须全局唯一，
  // 否则后注册者覆盖先前映射 ⇒ `tool_search(select:search)` 指向取决于装配顺序。
  override aliases = ['google', 'ddg', 'duckduckgo', 'bing'];
  override searchHint = 'Search the web for information';
  override maxResultSizeChars = 100000;

  constructor() {
    super();
  }

  override validateInput(input: any): ToolValidationResult {
    const result = WebSearchInputSchema.safeParse(input);
    if (!result.success) {
      const errors = result.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ');
      return { result: false, message: `WebSearch输入验证失败: ${errors}` };
    }
    return { result: true };
  }

  override isReadOnly(input?: Record<string, unknown>): boolean {
    return true;
  }

  override isConcurrencySafe(input?: Record<string, unknown>): boolean {
    return true;
  }

  override interruptBehavior(): InterruptBehavior {
    return 'cancel';
  }

  override getPath(input: Record<string, unknown>): string {
    return (input?.query as string) || '';
  }

  override async execute(
    input: Record<string, unknown>,
    context: ToolUseContext,
    onProgress?: ToolCallProgress<any>
  ): Promise<ToolResult> {
    const startTime = Date.now();

    try {
      const query = input.query as string;
      const maxResults = (input.maxResults as number) || 10;
      const language = (input.language as string) || 'zh-CN';
      const safeSearch = input.safeSearch !== false;
      const timeout = (input.timeout as number) || 30000;
      const fetchTopN = Math.min(
        Math.max((input.fetchTopN as number) || 0, 0),
        5
      );
      // 2026-12-07：可选学术通道是否可用（进缓存 key，避免"配了 key 仍命中旧快照"）
      const coreApiKey = getRuntimeConfig<string>('webSearch.coreApiKey')?.trim();
      const baseApiKey = getRuntimeConfig<string>('webSearch.baseApiKey')?.trim();
      // P2-10：模型显式传入的研究级子查询（最多 5 条，含主查询）
      const searchQueries = resolveSearchQueries(query, input.queries);

      if (!query) {
        return createToolResult('query is required', {
          newMessages: [
            {
              role: 'system',
              content: 'Error: query is required',
            },
          ],
        });
      }

      // P2-13：同 query 的 24h 快照（研究场景优先稳定复现）
      const cacheKey = buildSearchCacheKey({
        query,
        language,
        maxResults,
        safeSearch,
        fetchTopN,
        queries: searchQueries,
        channels: [coreApiKey ? 'core' : '', baseApiKey ? 'base' : ''].filter(
          Boolean
        ),
      });
      const cached = searchResultCache.get(cacheKey);
      if (cached) {
        logger.debug('web_search cache hit', { query });
        return createToolResult(cached, {
          newMessages: [
            {
              role: 'system',
              content: `搜索命中 24h 快照（${cached.results.length} 条）`,
            },
          ],
        });
      }

      // 报告开始执行
      onProgress?.({
        toolUseID: context.toolUseId || 'web-search-tool',
        data: {
          type: 'web_search',
          query,
          isRunning: true,
          isComplete: false,
        },
      });

      // 2026-12-07（P1-7/8/9）：多引擎 + DDG 多页 + 学术通道并行，RRF 融合。
      const parseByChannel = {
        duckduckgo: (html: string) =>
          this.parseDuckDuckGoResults(html, maxResults),
        bing: (html: string) => this.parseBingResults(html, maxResults),
      };
      // P2-11：术语桥扩写 —— 额外变体只取 DDG 第一页，控制请求数
      const queryVariants = expandQueryVariants(query);
      const primaryChannels = buildSearchChannels(
        query,
        language,
        maxResults,
        safeSearch
      );
      // P2-10 + P2-11：子查询与术语变体各取 DDG 第一页；去重后最多 6 条
      const extraQueries = [
        ...new Set([...queryVariants.slice(1), ...searchQueries.slice(1)]),
      ].slice(0, 6);
      const extraChannels = extraQueries.flatMap((extra) =>
        buildSearchChannels(extra, language, maxResults, safeSearch).slice(0, 1)
      );
      // P3：CORE / BASE 需要 API Key；未配置时**不建任务**（不产生必然失败的请求）
      type SearchTask = {
        engine: string;
        url: string;
        accept: string;
        headers?: Record<string, string>;
        parse: (text: string) => SearchResult[] | null;
      };
      const tasks: SearchTask[] = [
        ...primaryChannels.map((channel) => ({
          engine: channel.name,
          url: channel.url,
          accept: 'text/html',
          parse: parseByChannel[channel.name],
        })),
        ...extraChannels.map((channel) => ({
          engine: channel.name,
          url: channel.url,
          accept: 'text/html',
          parse: parseByChannel[channel.name],
        })),
        {
          engine: 'openalex',
          url: buildOpenAlexUrl(query, maxResults),
          accept: 'application/json',
          parse: (text: string) => this.parseOpenAlexResults(text, maxResults),
        },
        {
          engine: 'arxiv',
          url: buildArxivSearchUrl(query, maxResults),
          accept: 'application/atom+xml,application/xml,text/xml',
          parse: (text: string) => this.parseArxivResults(text, maxResults),
        },
        {
          engine: 'crossref',
          url: buildCrossrefUrl(query, maxResults),
          accept: 'application/json',
          parse: (text: string) => this.parseCrossrefResults(text, maxResults),
        },
        {
          engine: 'semanticscholar',
          url: buildSemanticScholarUrl(query, maxResults),
          accept: 'application/json',
          parse: (text: string) =>
            this.parseSemanticScholarResults(text, maxResults),
        },
        ...(coreApiKey
          ? [
              {
                engine: 'core',
                url: buildCoreUrl(query, maxResults),
                accept: 'application/json',
                headers: { Authorization: `Bearer ${coreApiKey}` },
                parse: (text: string) => parseCoreResults(text, maxResults),
              },
            ]
          : []),
        ...(baseApiKey
          ? [
              {
                engine: 'base',
                url: buildBaseUrl(query, maxResults, baseApiKey),
                accept: 'application/json',
                parse: (text: string) => parseBaseResults(text, maxResults),
              },
            ]
          : []),
      ];

      logger.debug(`Searching with query: ${query}`, {
        tasks: tasks.length,
        variants: queryVariants.length,
        subQueries: searchQueries.length - 1,
      });

      let outcomes: Array<
        | { engine: string; kind: 'ok'; results: SearchResult[] }
        | { engine: string; kind: 'http'; status: number }
        | { engine: string; kind: 'parse' }
        | { engine: string; kind: 'transport'; error: unknown }
      >;
      outcomes = await Promise.all(
        tasks.map(async (task) => {
          // 2026-12-07：**按通道**超时（最慢通道不再拖住整体）；超时记 transport 后丢弃。
          const controller = new AbortController();
          const timeoutId = setTimeout(
            () => controller.abort(),
            resolveChannelTimeoutMs(task.engine, timeout)
          );
          try {
            try {
              // 统一出站层：继承 env / Windows 系统代理（2026-11-03）
              const response = await outboundFetch(task.url, {
                method: 'GET',
                headers: {
                  'User-Agent': buildUserAgent('WebSearch'),
                  Accept: task.accept,
                  ...(task.headers ?? {}),
                },
                signal: controller.signal,
              });
              if (!response.ok) {
                warnIfAcademicAuthFailed(task.engine, response.status);
                return {
                  engine: task.engine,
                  kind: 'http' as const,
                  status: response.status,
                };
              }
              const text = await response.text();
              const parsed = task.parse(text);
              if (parsed === null) {
                return { engine: task.engine, kind: 'parse' as const };
              }
              return {
                engine: task.engine,
                kind: 'ok' as const,
                results: parsed,
              };
            } catch (error) {
              return {
                engine: task.engine,
                kind: 'transport' as const,
                error,
              };
            }
          } finally {
            clearTimeout(timeoutId);
          }
        })
      );

      const connected = outcomes.filter(
        (o) => o.kind === 'ok' || o.kind === 'parse'
      ).length;
      const transportError = outcomes.find(
        (o) => o.kind === 'transport'
      )?.error;
      const lastHttpStatus =
        [...outcomes].reverse().find((o) => o.kind === 'http')?.status ?? null;
      const lists = outcomes
        .filter(
          (o): o is { engine: string; kind: 'ok'; results: SearchResult[] } =>
            o.kind === 'ok'
        )
        .map((o) => ({ engine: o.engine, results: o.results }));
      const failedEngines = [
        ...new Set(
          outcomes.filter((o) => o.kind !== 'ok').map((o) => o.engine)
        ),
      ];
      const usedEngines = [...new Set(lists.map((l) => l.engine))];
      const channelUrl = tasks[0]?.url ?? '';
      const channelUsed = usedEngines.join(' + ') || 'no-channel';
      const results = mergeRankedResults(
        lists,
        maxResults,
        resolveAcademicRrfWeight(query)
      );

      logger.debug(`Total results found: ${results.length}`, {
        engines: usedEngines,
        failedEngines,
      });

      // 所有通道都没连上 ⇒ 交给外层 catch 的出站分支给出"通道不可达 + 代理来源"
      if (connected === 0 && transportError) {
        throw transportError;
      }
      if (connected === 0) {
        const failure = `Search failed: HTTP ${lastHttpStatus ?? 'no-status'}`;
        onProgress?.({
          toolUseID: context.toolUseId || 'web-search-tool',
          data: {
            type: 'web_search',
            query,
            error: failure,
            isRunning: false,
            isComplete: true,
          },
        });
        return createToolResult(failure, {
          newMessages: [{ role: 'system', content: `Error: ${failure}` }],
        });
      }

      // 2026-11-03（CS06）：连通但解析不出结构 ⇒ **不是**"零命中"。
      // 原实现这里会走"兜底提取页面所有链接"，把导航栏/壳页链接当成搜索结果
      //（假结果比空结果更糟）；现改为显式区分三态：通道失败 / 解析失败 / 真零结果。
      if (lists.length === 0) {
        onProgress?.({
          toolUseID: context.toolUseId || 'web-search-tool',
          data: {
            type: 'web_search',
            query,
            totalResults: 0,
            isRunning: false,
            isComplete: true,
          },
        });
        return createToolResult(
          {
            query,
            results: [],
            totalResults: 0,
            message:
              '已连通搜索服务，但返回页面不是可识别的结果结构（可能是验证页、区域跳转页或站点改版）。这不是"零命中"，请重试或简化关键词。',
          },
          {
            newMessages: [
              {
                role: 'system',
                content:
                  '已连通搜索服务，但未能解析出结果结构（非零命中）。请重试或简化关键词。',
              },
            ],
          }
        );
      }

      if (results.length === 0) {
        // 报告执行完成
        onProgress?.({
          toolUseID: context.toolUseId || 'web-search-tool',
          data: {
            type: 'web_search',
            query,
            totalResults: 0,
            isRunning: false,
            isComplete: true,
          },
        });

        return createToolResult(
          {
            query,
            results: [],
            totalResults: 0,
            message: 'No results found for this query',
          },
          {
            newMessages: [
              {
                role: 'system',
                content: 'No results found for this query',
              },
            ],
          }
        );
      }

      // 2026-12-07：引用跳转链解析（Bing ck/a、Google /url?q= 等）——此前 citationRedirect
      // 已实现但零调用点，模型拿到的是包装链接，引用无法回溯。
      // P2-12：保留 originalUrl + fetchedAt，形成可回溯的证据账本字段。
      const fetchedAt = new Date().toISOString();
      const normalizedResults = results.map((r) => {
        const resolved = resolveCitationUrl(r.url);
        return {
          ...r,
          originalUrl: r.url,
          url: resolved.resolvedUrl,
          fetchedAt,
        };
      });

      // P1-6：两阶段检索 —— 需要正文时抓取前 N 条（复用 WebFetchTool 的 readability）
      const enrichedResults =
        fetchTopN > 0
          ? await this.enrichWithExcerpts(normalizedResults, fetchTopN, timeout)
          : normalizedResults;

      // P2-14：区域劫持检测（非拉丁查询 + 网页结果完全不含对应文字体系）
      const regionWarning = detectRegionMismatch(query, enrichedResults);
      const result: WebSearchResult = {
        query,
        results: enrichedResults.slice(0, maxResults),
        totalResults: enrichedResults.length,
        searchUrl: channelUrl,
        safeSearch,
        // 2026-12-07：部分通道失败 / 区域疑似劫持时如实说明
        ...(failedEngines.length > 0
          ? {
              message: `部分通道不可用（${failedEngines.join(', ')}），已返回其余结果`,
            }
          : regionWarning
            ? { message: regionWarning }
            : {}),
      };
      // P2-13：写入 24h 快照
      searchResultCache.set(cacheKey, result);

      // 报告执行完成
      onProgress?.({
        toolUseID: context.toolUseId || 'web-search-tool',
        data: {
          type: 'web_search',
          query,
          totalResults: enrichedResults.length,
          isRunning: false,
          isComplete: true,
        },
      });

      logger.debug('Returning search results', JSON.stringify(result, null, 2));

      return createToolResult(result, {
        newMessages: [
          {
            role: 'system',
            content: `Successfully searched for "${query}" via ${channelUsed} and found ${enrichedResults.length} results in ${Date.now() - startTime}ms`,
          },
        ],
      });
    } catch (error) {
      await handleError(error, {
        module: 'tools:webSearch',
        action: '搜索错误',
      });

      // 2026-11-03：通道不可达要**显式**告诉模型"这是通道问题，不是没有相关内容"，
      // 并附生效代理来源（此前正是这条缺失让"代理没生效"被读成"世界上没有这些内容"）。
      const outboundMessage = describeOutboundFailure(error);
      if (outboundMessage) {
        onProgress?.({
          toolUseID: context.toolUseId || 'web-search-tool',
          data: {
            type: 'web_search',
            // catch 在 try 块外，`query` 不在作用域内：从入参兜底取值
            query: String(input['query'] ?? ''),
            error: outboundMessage,
            isRunning: false,
            isComplete: true,
          },
        });
        return createToolResult(outboundMessage, {
          newMessages: [
            { role: 'system', content: `Error: ${outboundMessage}` },
          ],
        });
      }

      if (error instanceof Error && error.name === 'AbortError') {
        return createToolResult(
          '搜索超时：请检查网络/代理后重试，或缩短查询范围。',
          {
            newMessages: [
              {
                role: 'system',
                content:
                  'Error: 搜索超时：请检查网络/代理后重试，或缩短查询范围。',
              },
            ],
          }
        );
      }

      const msg = error instanceof Error ? error.message : String(error);

      // 报告执行错误
      onProgress?.({
        toolUseID: context.toolUseId || 'web-search-tool',
        data: {
          type: 'web_search',
          error: msg,
          isRunning: false,
          isComplete: true,
        },
      });

      return createToolResult(`搜索功能出现错误：${msg}`, {
        newMessages: [
          {
            role: 'system',
            content: `Error: 搜索功能出现错误：${msg}`,
          },
        ],
      });
    }
  }

  /** P1-6：抓取前 N 条结果的正文摘录（复用 WebFetchTool 的 readability 提取） */
  private async enrichWithExcerpts(
    results: SearchResult[],
    fetchTopN: number,
    timeout: number
  ): Promise<SearchResult[]> {
    const targets = results.slice(0, fetchTopN);
    if (targets.length === 0) return results;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(8000, timeout));
    try {
      const outcomes = await Promise.allSettled(
        targets.map(async (item) => {
          if (!/^https?:\/\//i.test(item.url)) return item;
          const response = await outboundFetch(item.url, {
            method: 'GET',
            headers: {
              'User-Agent': buildUserAgent('WebSearch'),
              Accept: 'text/html,application/xhtml+xml,text/plain',
            },
            signal: controller.signal,
          });
          if (!response.ok) return item;
          const contentType = response.headers.get('content-type') || '';
          // P3：PDF 正文抽取（此前只支持 HTML/text，研究材料里的 PDF 直接丢失）
          const isPdf =
            /application\/pdf/i.test(contentType) ||
            /\.pdf(?:$|\?)/i.test(item.url);
          if (isPdf) {
            const buffer = await response.arrayBuffer();
            const text = await extractPdfTextFromBuffer(buffer);
            return text
              ? { ...item, contentExcerpt: text.slice(0, 1200) }
              : item;
          }
          if (
            !/(text\/html|application\/xhtml|text\/plain)/i.test(contentType)
          ) {
            return item;
          }
          const html = await response.text();
          const readable = extractReadableContent(html, {
            maxContentLength: 20000,
            minContentLength: 120,
          });
          const text = readable?.textContent?.trim();
          return text ? { ...item, contentExcerpt: text.slice(0, 1200) } : item;
        })
      );
      return results.map((item, index) => {
        if (index >= targets.length) return item;
        const outcome = outcomes[index];
        return outcome?.status === 'fulfilled' ? outcome.value : item;
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /** 解析 Crossref JSON（P3 DOI 通道） */
  private parseCrossrefResults(
    json: string,
    maxResults: number
  ): SearchResult[] | null {
    try {
      const data = JSON.parse(json) as {
        message?: { items?: Array<Record<string, unknown>> };
      };
      const items = data.message?.items;
      if (!Array.isArray(items)) return null;
      const results: SearchResult[] = [];
      for (const item of items) {
        if (results.length >= maxResults) break;
        const title =
          Array.isArray(item.title) && typeof item.title[0] === 'string'
            ? item.title[0]
            : '';
        const doi = typeof item.DOI === 'string' ? item.DOI : '';
        const url =
          typeof item.URL === 'string'
            ? item.URL
            : doi
              ? `https://doi.org/${doi}`
              : '';
        if (!title || !url) continue;
        const abstract =
          typeof item.abstract === 'string'
            ? decodeSearchText(item.abstract)
            : '';
        const issued = item.issued as Record<string, unknown> | undefined;
        const dateParts = issued?.['date-parts'];
        const year =
          Array.isArray(dateParts) &&
          Array.isArray(dateParts[0]) &&
          typeof dateParts[0][0] === 'number'
            ? dateParts[0][0]
            : '';
        results.push({
          title,
          url,
          snippet: `${abstract}${year ? ` (${year})` : ''}`
            .trim()
            .slice(0, 300),
          source: 'crossref',
        });
      }
      return results.length > 0 ? results : null;
    } catch {
      // @ignore-catch — Crossref 响应解析失败时该通道按无结果返回
      return null;
    }
  }

  /** 解析 Semantic Scholar JSON（P3；429 时该通道失败，不影响其他通道） */
  private parseSemanticScholarResults(
    json: string,
    maxResults: number
  ): SearchResult[] | null {
    try {
      const data = JSON.parse(json) as {
        data?: Array<Record<string, unknown>>;
      };
      if (!Array.isArray(data.data)) return null;
      const results: SearchResult[] = [];
      for (const item of data.data) {
        if (results.length >= maxResults) break;
        const title = typeof item.title === 'string' ? item.title : '';
        const url = typeof item.url === 'string' ? item.url : '';
        if (!title || !url) continue;
        const abstract = typeof item.abstract === 'string' ? item.abstract : '';
        const date =
          typeof item.publicationDate === 'string'
            ? ` (${item.publicationDate})`
            : '';
        results.push({
          title,
          url,
          snippet: `${abstract}${date}`.trim().slice(0, 300),
          source: 'semanticscholar',
        });
      }
      return results.length > 0 ? results : null;
    } catch {
      // @ignore-catch — Semantic Scholar 响应解析失败时该通道按无结果返回
      return null;
    }
  }

  /** 解析 OpenAlex JSON（P1-9 学术通道） */
  private parseOpenAlexResults(
    json: string,
    maxResults: number
  ): SearchResult[] | null {
    try {
      const data = JSON.parse(json) as {
        results?: Array<Record<string, unknown>>;
      };
      if (!Array.isArray(data.results)) return null;
      const results: SearchResult[] = [];
      for (const item of data.results) {
        if (results.length >= maxResults) break;
        const title =
          typeof item.display_name === 'string' ? item.display_name : '';
        if (!title) continue;
        const doi = typeof item.doi === 'string' ? item.doi : '';
        const primary = item.primary_location as
          | Record<string, unknown>
          | undefined;
        const landing =
          typeof primary?.landing_page_url === 'string'
            ? primary.landing_page_url
            : '';
        const url = doi || landing;
        if (!url) continue;
        const abstract = reconstructOpenAlexAbstract(
          item.abstract_inverted_index
        );
        const year =
          typeof item.publication_year === 'number'
            ? ` (${item.publication_year})`
            : '';
        results.push({
          title,
          url,
          snippet: `${abstract}${year}`.trim().slice(0, 300),
          source: 'openalex',
        });
      }
      return results.length > 0 ? results : null;
    } catch {
      // @ignore-catch — OpenAlex 响应解析失败时该通道按无结果返回
      return null;
    }
  }

  /** 解析 arXiv Atom（P1-9 预印本通道） */
  private parseArxivResults(
    xml: string,
    maxResults: number
  ): SearchResult[] | null {
    const entries = [...xml.matchAll(/<entry[\s>][\s\S]*?<\/entry>/gi)].map(
      (match) => match[0]
    );
    if (entries.length === 0) return null;
    const results: SearchResult[] = [];
    for (const block of entries) {
      if (results.length >= maxResults) break;
      const title = decodeSearchText(
        /<title[^>]*>([\s\S]*?)<\/title>/i.exec(block)?.[1] ?? ''
      );
      const url = decodeSearchText(
        /<id[^>]*>([\s\S]*?)<\/id>/i.exec(block)?.[1] ?? ''
      );
      const summary = decodeSearchText(
        /<summary[^>]*>([\s\S]*?)<\/summary>/i.exec(block)?.[1] ?? ''
      );
      if (!title || !url) continue;
      results.push({
        title,
        url,
        snippet: summary.slice(0, 300),
        source: 'arxiv',
      });
    }
    return results.length > 0 ? results : null;
  }

  /**
   * 解析 DuckDuckGo 的 HTML 结果页（`result__a` / `result__snippet`）。
   *
   * 每条结果自成一块（以下一条 `result__a` 为界），避免依赖嵌套的 `div` 结构
   *（DDG 的 DOM 层级不稳定，按块切分对改版更耐受）。
   * 返回 `null` 表示页面不是结果页（验证码 / 空页 / 改版）——区别于"真零结果"。
   */
  private parseDuckDuckGoResults(
    html: string,
    maxResults: number
  ): SearchResult[] | null {
    const blocks = html.split(/(?=<a[^>]*class="[^"]*result__a)/i).slice(1);
    if (blocks.length === 0) return null;

    const results: SearchResult[] = [];
    for (const block of blocks) {
      if (results.length >= maxResults) break;

      const anchor =
        /<a[^>]*class="[^"]*result__a[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
      if (!anchor) continue;

      const openTag = anchor[0].slice(0, anchor[0].indexOf('>') + 1);
      const href = /href="([^"]+)"/i.exec(openTag)?.[1];
      if (!href) continue;

      const title = decodeSearchText(anchor[1]);
      if (!title) continue;

      const snippetMatch =
        /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(
          block
        );

      results.push({
        title,
        url: resolveDuckDuckGoHref(href),
        snippet: snippetMatch ? decodeSearchText(snippetMatch[1]) : '',
        source: 'duckduckgo',
      });
    }

    return results.length > 0 ? results : null;
  }

  private parseBingResults(
    html: string,
    maxResults: number
  ): SearchResult[] | null {
    const results: SearchResult[] = [];

    // 简单的 HTML 解析，提取搜索结果
    // 注意：这种方法可能会因 Bing 页面结构变化而失效

    // 只认**结构化结果块**：`b_algo` 或 `data-idx`。
    // 原实现还有一条"任意 li 含 h2"的宽泛模式，会把导航/侧栏块当结果，已移除。
    const patterns = [
      // 模式1: 匹配带有 class 的搜索结果项
      /<li[^>]*class="[^"\n]*b_algo[^"\n]*"[^>]*>(.*?)<\/li>/gs,
      // 模式2: 匹配带有 data-idx 属性的搜索结果项
      /<li[^>]*data-idx="[0-9]+"[^>]*>(.*?)<\/li>/gs,
    ];

    for (const pattern of patterns) {
      let match;
      while (
        (match = pattern.exec(html)) !== null &&
        results.length < maxResults
      ) {
        const resultHtml = match[1];

        // 提取标题和URL
        const titleMatch =
          /<h2[^>]*>.*?<a[^>]*href="([^"]+)"[^>]*>(.*?)<\/a>.*?<\/h2>/s.exec(
            resultHtml
          );
        if (!titleMatch) continue;

        const url = titleMatch[1];
        const title = titleMatch[2].replace(/<[^>]+>/g, '').trim();

        // 提取摘要
        let snippet = '';
        const snippetMatch =
          /<div[^>]*class="[^"\n]*b_caption[^"\n]*"[^>]*>(.*?)<\/div>/s.exec(
            resultHtml
          );
        if (!snippetMatch) {
          // 尝试其他摘要模式
          const snippetMatch2 = /<p[^>]*>(.*?)<\/p>/s.exec(resultHtml);
          if (snippetMatch2) {
            snippet = snippetMatch2[1].replace(/<[^>]+>/g, '').trim();
          }
        } else {
          snippet = snippetMatch[1].replace(/<[^>]+>/g, '').trim();
        }

        if (title && url) {
          // 避免重复结果
          const isDuplicate = results.some(
            (r) => r.url === url || r.title === title
          );
          if (!isDuplicate) {
            results.push({
              title,
              url,
              snippet,
              source: 'bing',
            });
          }
        }
      }

      if (results.length >= maxResults) break;
    }

    // 结构化结果块一个都没命中 ⇒ 页面不是结果页（验证页 / 区域跳转页 / 改版）。
    // 返回 `null` 表示"解析失败"，**不**把全页链接当结果——假结果比空结果更糟。
    return results.length === 0 ? null : results;
  }

  /**
   * 从文本中提取标题
   */
  private extractTitle(text: string): string {
    const colonIndex = text.indexOf(':');
    if (colonIndex > 0 && colonIndex < 100) {
      return text.substring(0, colonIndex).trim();
    }
    const dotIndex = text.indexOf('.');
    if (dotIndex > 0 && dotIndex < 100) {
      return text.substring(0, dotIndex).trim();
    }
    return text.length > 100 ? text.substring(0, 97) + '...' : text;
  }

  override toAutoClassifierInput(input: Record<string, unknown>): unknown {
    return {
      query: input.query,
      maxResults: input.maxResults || 10,
    };
  }

  override userFacingName(input?: Partial<Record<string, unknown>>): string {
    const query = (input?.query as string) || '';
    if (query) {
      return `Web Search: ${query}`;
    }
    return this.name;
  }

  override getActivityDescription(
    input?: Partial<Record<string, unknown>>
  ): string | null {
    const query = (input?.query as string) || '';
    if (query) {
      return `Searching the web for: ${query}`;
    }
    return null;
  }

  override getToolUseSummary(
    input?: Partial<Record<string, unknown>>
  ): string | null {
    const query = (input?.query as string) || '';
    if (query) {
      return `Search web for: ${query}`;
    }
    return null;
  }

  /**
   * 获取工具使用摘要文本
   */
  getToolUseSummaryText(input: Record<string, unknown>): string {
    const query = (input?.query as string) || '';
    return `Searching for: ${query}`;
  }

  override isSearchOrReadCommand(input: Record<string, unknown>): {
    isSearch: boolean;
    isRead: boolean;
    isList?: boolean;
  } {
    return { isSearch: true, isRead: true };
  }
}

export interface WebSearchResult {
  query: string;
  results: SearchResult[];
  totalResults: number;
  searchUrl: string;
  safeSearch: boolean;
  /** 部分通道不可用时的如实说明（非零命中） */
  message?: string;
}

/**
 * 创建WebSearch工具实例
 * @returns WebSearch工具实例
 */
export function createWebSearchTool(): WebSearchTool {
  return new WebSearchTool();
}
