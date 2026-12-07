/**
 * WebSearch 区域/语言路由回归（2026-12-07）
 *
 * 真机背景（session_mxc03qo0310bf4e002）：西里尔蒙古语查询在默认 `zh-CN` 下被映射成
 * `kl=cn-zh`，返回影视站与无关站点。这里锁定「区域由查询文字体系决定」的两条根因修复。
 */
import { describe, expect, it } from 'bun:test';
import {
  buildArxivSearchUrl,
  buildBaseUrl,
  buildCoreUrl,
  buildCrossrefUrl,
  buildOpenAlexUrl,
  buildSearchCacheKey,
  buildSemanticScholarUrl,
  expandQueryVariants,
  mergeRankedResults,
  parseBaseResults,
  parseCoreResults,
  resolveAcademicRrfWeight,
  resolveBingLanguage,
  resolveChannelTimeoutMs,
  resolveDuckDuckGoRegion,
  resolveSearchQueries,
} from '@openliri/tool-web/WebSearchTool/WebSearchTool';
import { resolveCitationUrl } from '@openliri/tool-web/WebSearchTool/citationRedirect';

describe('WebSearch 区域/语言路由', () => {
  it('西里尔查询不再被默认 zh-CN 劫持到中文区', () => {
    const query = 'Их Монгол Улс судалгаа';
    expect(resolveDuckDuckGoRegion('zh-CN', query)).toBe('wt-wt');
    expect(resolveBingLanguage('zh-CN', query)).toBeNull();
  });

  it('拉丁查询 + 默认中文同样不塞中文区', () => {
    const query = 'Yuan dynasty historiography';
    expect(resolveDuckDuckGoRegion('zh-CN', query)).toBe('wt-wt');
    expect(resolveBingLanguage('zh-CN', query)).toBe('en-US');
  });

  it('汉字/日文/韩文按文字体系选择区域', () => {
    expect(resolveDuckDuckGoRegion('zh-CN', '元史研究')).toBe('cn-zh');
    expect(resolveDuckDuckGoRegion('zh-CN', '元朝の研究')).toBe('jp-jp');
    expect(resolveDuckDuckGoRegion('zh-CN', '원나라 연구')).toBe('kr-kr');
  });
});

describe('citationRedirect — Bing ck/a 解码', () => {
  it('把 ck/a 包装链接解成真实地址', () => {
    const target = 'https://example.com/paper?id=1';
    const b64 = Buffer.from(target)
      .toString('base64')
      .replace(/=+$/, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
    const wrapped = `https://www.bing.com/ck/a?!&&p=abc&u=a1${b64}`;
    expect(resolveCitationUrl(wrapped).resolvedUrl).toBe(target);
  });
});

describe('WebSearch P1 — 并行多引擎 / 学术通道', () => {
  it('RRF 融合：多引擎命中的 URL 去重并排在单引擎结果之前', () => {
    const merged = mergeRankedResults(
      [
        {
          engine: 'duckduckgo',
          results: [
            { title: 'A', url: 'https://a.com/x', snippet: '', source: 'ddg' },
            { title: 'B', url: 'https://b.com/', snippet: '', source: 'ddg' },
          ],
        },
        {
          engine: 'bing',
          results: [
            {
              title: 'B',
              url: 'https://www.b.com',
              snippet: '',
              source: 'bing',
            },
            { title: 'C', url: 'https://c.com/', snippet: '', source: 'bing' },
          ],
        },
      ],
      10
    );
    expect(merged.map((r) => r.title)).toEqual(['B', 'A', 'C']);
    expect(merged[0].source).toBe('bing');
    expect(merged[0].rank).toBe(1);
  });

  it('学术通道 URL 带上查询与条数限制', () => {
    const openAlex = new URL(buildOpenAlexUrl('元史', 10));
    expect(openAlex.searchParams.get('search')).toBe('元史');
    expect(openAlex.searchParams.get('per-page')).toBe('10');

    const arxiv = new URL(buildArxivSearchUrl('Yuan dynasty', 10));
    expect(arxiv.searchParams.get('search_query')).toBe('all:Yuan dynasty');
    expect(arxiv.searchParams.get('max_results')).toBe('10');

    const crossref = new URL(buildCrossrefUrl('元史', 10));
    expect(crossref.searchParams.get('query')).toBe('元史');
    expect(crossref.searchParams.get('rows')).toBe('10');

    const semanticScholar = new URL(
      buildSemanticScholarUrl('Yuan dynasty', 10)
    );
    expect(semanticScholar.searchParams.get('query')).toBe('Yuan dynasty');
    expect(semanticScholar.searchParams.get('fields')).toContain('abstract');

    const core = new URL(buildCoreUrl('元史', 10));
    expect(core.searchParams.get('q')).toBe('元史');
    expect(core.searchParams.get('limit')).toBe('10');

    const base = new URL(buildBaseUrl('元史', 10, 'secret-key'));
    expect(base.searchParams.get('func')).toBe('PerformSearch');
    expect(base.searchParams.get('query')).toBe('元史');
    expect(base.searchParams.get('format')).toBe('json');
    expect(base.searchParams.get('apikey')).toBe('secret-key');
  });

  // 2026-12-07（P3）：学术通道短列表不再与网页结果同权挤占名额。
  it('学术权重按查询意图：普通查询让位网页，学术查询优先', () => {
    const lists = [
      {
        engine: 'duckduckgo',
        results: [
          {
            title: 'Web',
            url: 'https://web.example/a',
            snippet: '',
            source: 'duckduckgo',
          },
        ],
      },
      {
        engine: 'openalex',
        results: [
          {
            title: 'Paper',
            url: 'https://paper.example/a',
            snippet: '',
            source: 'openalex',
          },
        ],
      },
    ];

    expect(
      mergeRankedResults(lists, 10, resolveAcademicRrfWeight('元史')).map(
        (r) => r.title
      )
    ).toEqual(['Web', 'Paper']);
    expect(
      mergeRankedResults(
        lists,
        10,
        resolveAcademicRrfWeight('元史研究论文')
      ).map((r) => r.title)
    ).toEqual(['Paper', 'Web']);
  });
});

describe('WebSearch P3 — CORE / BASE 响应解析', () => {
  it('CORE：从 results 取 title/摘要/年份，缺链接时回退到 work 页', () => {
    const json = JSON.stringify({
      results: [
        {
          id: 287146253,
          title: 'Yuan Dynasty <b>Studies</b>',
          abstract: 'A paper about the Yuan dynasty.',
          doi: '10.1234/demo',
          yearPublished: 2020,
        },
        { id: 'abc', title: 'No downloadable link' },
        { title: 'No id and no link' },
      ],
    });
    const results = parseCoreResults(json, 10);
    expect(results).not.toBeNull();
    expect(results).toHaveLength(2);
    expect(results?.[0]).toMatchObject({
      title: 'Yuan Dynasty Studies',
      url: 'https://doi.org/10.1234/demo',
      source: 'core',
    });
    expect(results?.[0].snippet).toContain('2020');
    expect(results?.[1].url).toBe('https://core.ac.uk/works/abc');
  });

  it('BASE：识别 DC 小写字段（dctitle/dcidentifier/dcdescription/dcyear）', () => {
    const json = JSON.stringify({
      response: {
        numFound: 2,
        docs: [
          {
            dctitle: ['Attention Is All You Need'],
            dcidentifier: ['https://example.org/paper.pdf'],
            dcdescription: ['Transformer paper'],
            dcyear: ['2017'],
          },
          {
            dctitle: 'No http identifier',
            dcidentifier: ['ftp://example.org/doc'],
          },
        ],
      },
    });
    const results = parseBaseResults(json, 10);
    expect(results).not.toBeNull();
    expect(results).toHaveLength(1);
    expect(results?.[0]).toMatchObject({
      title: 'Attention Is All You Need',
      url: 'https://example.org/paper.pdf',
      source: 'base',
    });
    expect(results?.[0].snippet).toContain('2017');
  });

  it('非法 JSON 返回 null（与"零命中"区分）', () => {
    expect(parseCoreResults('<html>', 10)).toBeNull();
    expect(parseBaseResults('<html>', 10)).toBeNull();
  });
});

describe('WebSearch P2 — 术语桥', () => {
  it('西里尔蒙古语查询扩写出中文/英文变体', () => {
    const variants = expandQueryVariants('Их Монгол Улс судалгаа');
    expect(variants.length).toBeGreaterThan(1);
    expect(variants.some((v) => v.includes('Mongolia'))).toBe(true);
    expect(variants.some((v) => v.includes('蒙古'))).toBe(true);
  });

  it('无术语命中时只返回原查询', () => {
    expect(expandQueryVariants('random gibberish')).toEqual([
      'random gibberish',
    ]);
  });
});

describe('WebSearch P2 — 查询分解', () => {
  it('子查询去空、去重、最多 5 条（含主查询）', () => {
    expect(
      resolveSearchQueries('元史', [
        '机构',
        ' 学者 ',
        '元史',
        '',
        '期刊',
        '会议',
        '史料',
      ])
    ).toEqual(['元史', '机构', '学者', '期刊', '会议']);
    expect(resolveSearchQueries('元史')).toEqual(['元史']);
  });
});

describe('WebSearch 通道超时 / 缓存 key（2026-12-07）', () => {
  it('网页通道 8s、学术通道 12s，且不超过用户总超时', () => {
    expect(resolveChannelTimeoutMs('duckduckgo', 30000)).toBe(8000);
    expect(resolveChannelTimeoutMs('bing', 30000)).toBe(8000);
    expect(resolveChannelTimeoutMs('openalex', 30000)).toBe(12000);
    expect(resolveChannelTimeoutMs('semanticscholar', 30000)).toBe(12000);
    // 用户显式更短的总超时优先
    expect(resolveChannelTimeoutMs('duckduckgo', 3000)).toBe(3000);
  });

  it('可用通道集变化 ⇒ 缓存 key 不同（配置 CORE key 后不命中旧快照）', () => {
    const base = {
      query: '元史',
      language: 'zh-CN',
      maxResults: 10,
      safeSearch: true,
      fetchTopN: 0,
    };
    const none = buildSearchCacheKey({ ...base, channels: [] });
    const withCore = buildSearchCacheKey({ ...base, channels: ['core'] });
    expect(none).not.toBe(withCore);
    // 同集合稳定（幂等）
    expect(buildSearchCacheKey({ ...base, channels: ['core'] })).toBe(withCore);
  });
});
