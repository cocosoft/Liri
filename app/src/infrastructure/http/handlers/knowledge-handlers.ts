/**
 * knowledge-handlers.ts — 知识库相关 HTTP 处理器（从 LocalHTTPService 提取）
 */
import type http from 'http';
import {
  sendApiError,
  sendError,
  readRequestBody,
  broadcastEvent,
  checkFilePathPermission,
  notifyFileChanged,
} from './handler-utils';
import { searchNotesBucketSafe } from './notebook-knowledge-bridge';
// 2026-10-01 D-186（子批 C）：`SandboxPermission` 是 core 叶子 ⇒ 相对直连，消除 `infrastructure -> app`。
import { SandboxPermission } from '@openliri/kernel/sandboxPermission.js';
import { sanitizeFileName } from '@openliri/service/services/file/fileNaming';
import { randomIdSuffix } from '@openliri/infra/utils/common';
import {
  yamlQuote,
  updateKnowledgeFrontmatter,
} from '@openliri/knowledge/frontmatter';
import { handleError } from '@openliri/infra/error';
import {
  globalEventBus,
  LOCAL_REQUEST_BASE_URL,
  LOCAL_SERVICE_HOST,
} from '@openliri/kernel';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
// C1（2026-09-30 D-97，`knowledge` 域 P3）：类型位改为服务层端口类型
// （原文由 docs 域提供；此处**故意不写完整导入路径** —— 门禁不剥离注释，写了会让「对」复活，见台账 D-77）
import type { KnowledgeRoutePort } from '@openliri/service/runtime/api/knowledgeOpsPorts';
import {
  parseJsonObjectBody,
  validateBaseTarget,
  validateBatchIds,
  validateBatchTag,
  validateCreateBase,
  validateCompileKnowledge,
  validateCreateKnowledge,
  validateExportToNotebook,
  validateImportFromFile,
  validateSaveFromChat,
  validateUpdateBase,
  validateUpdateKnowledgeDoc,
  validateUploadKnowledge,
} from './knowledge-request-validation';
/** 需要 ConverterEngine 转换的二进制文件扩展名 */
// B5-2⑳（2026-10-14）：原为本文件**两处函数级同名副本**（内容逐字相同）⇒ 合一为模块级单一真源
const KNOWLEDGE_CONVERT_BINARY_EXTENSIONS = new Set([
  '.docx',
  '.xlsx',
  '.xls',
  '.pptx',
  '.pdf',
  '.epub',
  '.ipynb',
  '.zip',
  '.msg',
  '.rss',
  '.atom',
]);
/**
 * B4（2026-09-08）：HTTP 知识搜索复用共享单例 getKnowledgeRouter()，
 * 不再自建 KnowledgeRouter——此前 KB-SEARCH-REUSE 仅收敛为"模块级私有单例"，
 * 与 AI 工具通道的共享单例构成双实例（双份全量倒排重建 + HTTP 无语义/图谱）。
 * 复用后能力对齐工具通道；语义/图谱由 init.ts 属性注入。
 */
/**
 * KB-SEM（2026-08-27）：发布全局 knowledge:changed 事件，驱动语义索引增量更新。
 * broadcastEvent 仅走 websocket 通知（前端刷新用），进不了 globalEventBus；
 * SemanticIndexUpdater 只订阅 knowledge:changed——此前前端所有写操作都不触发
 * 语义索引更新（事件断链）。此处统一补发全局事件。
 */
export function publishKnowledgeChanged(
  action: 'created' | 'updated' | 'deleted',
  filePath: string
): void {
  globalEventBus.publish('knowledge:changed', { action, filePath });
}
/**
 * B-D1 修复：知识库 baseName 防路径穿越。
 * base 输入框为自由文本（SaveKnowledgeModal 可手动输入），若直接
 * `join(knowledgeRoot, baseName)`，注入 `../../xxx` 可逃逸知识库根目录
 * 写任意位置文件。清洗规则：去掉路径分隔符与 `..`，空值回退 default。
 */
function sanitizeBaseName(name: string | undefined | null): string {
  const cleaned = (name ?? '')
    .replace(/[\\/]/g, '')
    .replace(/\.\./g, '')
    .trim();
  return cleaned || 'default';
}
function resolveDocBase(docPath: string): string {
  const idx = docPath.search(/[/\\]/);
  return idx === -1 ? '根目录' : docPath.slice(0, idx);
}
/**
 * KB-DOC（2026-08-27）：docPath 相对路径校验——delete/trash/update/batch 等
 * handler 直接 join(knowledgeRoot, docPath) 可被 ../ 逃逸根目录越权读写。
 * resolve 后必须仍在知识库根目录内，否则抛错。
 *
 * KB-DOC-FIX（2026-08-27）：逃逸判断必须段感知——`rel.startsWith('..')` 会误杀
 * 根内合法目录名 `..evil/`（relative 返回 `..evil\x.md` 同样以 `..` 开头）；
 * 仅当 rel 恰为 `..` 或以 `..` + 分隔符开头才是真正逃逸到父目录。
 */
export async function assertDocPathWithin(
  knowledgeRoot: string,
  docPath: string
): Promise<string> {
  const { resolve, relative, isAbsolute, sep } = await import('path');
  const resolved = resolve(knowledgeRoot, docPath);
  const rel = relative(knowledgeRoot, resolved);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    // 2-1（2026-09-03）：越权拦截统一审计（docPath 逃逸知识库根目录）
    const { logSecurityBlock } =
      await import('@openliri/infra/security/SecurityAuditLogger');
    logSecurityBlock({
      kind: 'unauthorized_path',
      requestedPath: docPath,
      detail: 'docPath 逃逸知识库根目录',
    });
    throw new Error('非法文档路径：逃逸知识库根目录');
  }
  return resolved;
}
// KB-P2-13（2026-08-27）：digest 全量重建 debounce——原每次保存串行 await 全量重建，
// 文档多时保存变慢；合并 500ms 内多次写操作（连续保存/标签/移动）为一次重建
let digestTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleDigestRebuild(): void {
  if (digestTimer) clearTimeout(digestTimer);
  digestTimer = setTimeout(async () => {
    digestTimer = null;
    try {
      const kops = await getCoreAPI().getKnowledgeOpsPort();
      await kops.rebuildKnowledgeDigest();
    } catch (err) {
      handleError(err, {
        module: 'infrastructure:http:handlers:knowledge-handlers',
        action: 'digestRebuildFailed',
      });
    }
  }, 500);
}
export async function handleListKnowledge(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { stat } = await import('fs/promises');
    const { join } = await import('path');
    const parsedUrl = new URL(req.url || '', LOCAL_REQUEST_BASE_URL);
    const baseFilter = parsedUrl.searchParams.get('base');
    // KB-P1-7.5（2026-08-27）：includeContent=false 时裁剪 content（列表场景用），
    // 默认 true 保持完整返回（详情/编辑器依赖），向后兼容
    const includeContent =
      parsedUrl.searchParams.get('includeContent') !== 'false';
    const offset = Math.max(
      0,
      parseInt(parsedUrl.searchParams.get('offset') || '0', 10) || 0
    );
    const limit = Math.min(
      100,
      Math.max(
        1,
        parseInt(parsedUrl.searchParams.get('limit') || '50', 10) || 50
      )
    );
    // KB-C6：排序下移服务端（updated/title/created），先全局排序再分页，
    // 修复原前端仅排当前页导致跨页顺序错乱
    const sortBy = parsedUrl.searchParams.get('sortBy') || 'updated';
    // KB-L2：按 docPath 精确过滤（getFileByDocPath 单文档查询，避免前端全量拉取）
    const docPathFilter = parsedUrl.searchParams.get('docPath');
    // P1（2026-09-08）：分类/来源过滤下移服务端——此前前端仅过滤当前页，
    // 与服务端分页冲突（第 1 页无匹配即空、跨页命中不可达）
    const categoryFilter = parsedUrl.searchParams.get('category');
    const sourceFilter = parsedUrl.searchParams.get('source');
    const tagsFilter = new Set(
      (parsedUrl.searchParams.get('tags') ?? '')
        .split(',')
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean)
    );
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();
    const docs = await getCoreAPI().buildKnowledgeDocsIndex();
    // KB-P1-7（2026-08-27）：stat 并行化——原 for 内串行 await stat，
    // 文档多时列表延迟显著；先 Promise.all 并行采集元数据再组装
    const statResults = await Promise.all(
      docs.map(async (doc) => {
        const docPath = doc.relativePath || '';
        const fullPath = join(knowledgeRoot, docPath);
        try {
          const fileStat = await stat(fullPath);
          return {
            docPath,
            size: fileStat.size,
            updatedAt: fileStat.mtimeMs,
            createdAt: fileStat.birthtimeMs,
          };
        } catch (err) {
          // 文件可能已被移动，使用默认值
          handleError(err, {
            module: 'infrastructure:http:handlers:knowledge-handlers',
            action: 'fileMovedFallback',
          });
          return { docPath, size: 0, updatedAt: 0, createdAt: 0 };
        }
      })
    );
    const statMap = new Map(statResults.map((r) => [r.docPath, r]));
    const result = [];
    // P2#9：base 级分类/来源全量分布（跨分页返回，供前端筛选 chips）
    const categoryCount = new Map<string, number>();
    const sourceCount = new Map<string, number>();
    for (let i = 0; i < docs.length; i++) {
      const doc = docs[i];
      const docPath = doc.relativePath || '';
      const baseName = resolveDocBase(docPath);
      if (baseFilter && baseName !== baseFilter) continue;
      // KB-L2：docPath 精确过滤
      if (docPathFilter && docPath !== docPathFilter) continue;
      const meta = statMap.get(docPath) ?? {
        size: 0,
        updatedAt: 0,
        createdAt: 0,
      };
      const size = meta.size;
      const updatedAt = meta.updatedAt;
      const createdAt = meta.createdAt;
      let source = 'manual';
      const content = doc.content || '';
      // KB-P1-8（2026-08-27）：使用公共 frontmatter parser，收敛重复手写解析
      const parsed = await kops.parseKnowledgeFrontmatter(content);
      let category = doc.category || '根目录';
      let tags: string[] = [];
      if (parsed) {
        if (parsed.source) source = parsed.source;
        if (parsed.category) category = parsed.category;
        if (parsed.tags.length > 0) tags = parsed.tags;
      }
      // P2#9：分类/来源分布聚合（不受当前 category/source 筛选影响，跨页完整）
      categoryCount.set(category, (categoryCount.get(category) ?? 0) + 1);
      sourceCount.set(source, (sourceCount.get(source) ?? 0) + 1);
      // P1：分类/来源服务端过滤（与 base/docPath 同为列表查询条件）
      if (categoryFilter && category !== categoryFilter) continue;
      if (sourceFilter && source !== sourceFilter) continue;
      if (
        tagsFilter.size > 0 &&
        !tags.some((t) => tagsFilter.has(t.toLowerCase()))
      ) {
        continue;
      }
      result.push({
        id: docPath,
        title: doc.title || '',
        // KB-A（2026-08-27）：返回完整内容——原 slice(0,500) 截断版被编辑器/详情直接使用，
        // 保存会把长文档截断丢数据；完整返回仅增大响应体，后端 buildIndex 本就已读全文
        // KB-P1-7.5：includeContent=false 时裁剪为 200 字符摘要（列表优化）
        content: includeContent ? content : content.slice(0, 200),
        category,
        tags,
        docPath,
        size,
        updated_at: updatedAt,
        created_at: createdAt,
        source,
        base: baseName,
      });
    }
    const total = result.length;
    // KB-C6：全局排序后再分页（默认最近更新倒序；title 中文感知；created 按创建倒序）
    const sorted = [...result].sort((a, b) => {
      if (sortBy === 'title') return a.title.localeCompare(b.title, 'zh');
      if (sortBy === 'created') return b.created_at - a.created_at;
      return b.updated_at - a.updated_at;
    });
    const paged = sorted.slice(offset, offset + limit);
    // P2#9：跨页分类/来源全量清单（按名称排序；前端筛选 chips 直接消费）
    const categoryNames = [...categoryCount.keys()].sort();
    const sourceNames = [...sourceCount.keys()].sort();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        items: paged,
        total,
        offset,
        limit,
        categoryNames,
        sourceNames,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}
/**
 * 处理单文档读取请求 GET /v1/knowledge/doc?docPath=<相对路径>
 *
 * KB-DOC（2026-08-27）：编辑器/详情按需拉全文的通道——列表接口 includeContent=false
 * 裁剪 content 后，前端打开文档时经此接口获取完整内容，避免 KB-A 全量返回的性能
 * 问题。同时作为 docPath 路径校验的统一入口（assertDocPathWithin）。
 */
export async function handleGetKnowledgeDoc(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsedUrl = new URL(req.url || '', LOCAL_REQUEST_BASE_URL);
    const docPath = parsedUrl.searchParams.get('docPath');
    if (!docPath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'docPath required' } }));
      return;
    }
    const { readFile, stat } = await import('fs/promises');
    const { existsSync } = await import('fs');
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();
    // KB-DOC：路径校验（防 ../ 逃逸）+ 解析绝对路径
    const fullPath = await assertDocPathWithin(knowledgeRoot, docPath);
    const fileStat = existsSync(fullPath) ? await stat(fullPath) : null;
    if (!fileStat?.isFile()) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '文档不存在' } }));
      return;
    }
    const content = await readFile(fullPath, 'utf-8');
    const parsed = await kops.parseKnowledgeFrontmatter(content);
    const h1 = content.match(/^#\s+(.+)$/m);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: docPath,
        title: parsed?.title ?? h1?.[1]?.trim() ?? '未命名文档',
        content,
        category: parsed?.category ?? '根目录',
        tags: parsed?.tags ?? [],
        docPath,
        size: fileStat.size,
        updated_at: fileStat.mtimeMs,
        created_at: fileStat.birthtimeMs,
        source: parsed?.source ?? 'manual',
        base: resolveDocBase(docPath),
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}
/**
 * 处理搜索知识请求
 * 使用 HybridKnowledgeRouter 进行混合搜索
 */
export async function handleSearchKnowledge(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsed = parseJsonObjectBody(await readRequestBody(req)) ?? {};
    const { query, tags } = parsed;
    if (typeof query !== 'string' || !query.trim()) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }
    // 解析 URL 查询参数（base, domain, tags 等）
    const url = new URL(
      req.url!,
      `http://${req.headers.host ?? LOCAL_SERVICE_HOST}`
    );
    const base = url.searchParams.get('base') ?? undefined;
    const domain = url.searchParams.get('domain') ?? undefined;
    const urlTags = url.searchParams
      .get('tags')
      ?.split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const rawTags = Array.isArray(tags)
      ? tags.filter((t): t is string => typeof t === 'string')
      : typeof tags === 'string'
        ? tags.split(',')
        : (urlTags ?? []);
    const filterTags = rawTags.map((t) => t.trim()).filter(Boolean);
    const hasPostFilter = !!(filterTags.length || base);
    const { stat, open } = await import('fs/promises');
    const { join } = await import('path');
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();
    // B4：共享单例取用**内聚在端口实现侧**（init 注入 vectorStore/semanticStore/graph，
    // 与工具通道同索引）。onlyKnowledge=true 保持 HTTP「仅用户知识库」语义
    // （共享单例额外含 app/docs 内置文档）
    const routes = await kops.searchKnowledgeRoutes(query, {
      maxResults: hasPostFilter ? 100 : 20,
      onlyKnowledge: true,
      ...(domain ? { domain } : {}),
    });
    // KB-SEARCH-BASE（2026-08-29 导出复核）：前端 hybridSearch 传 base 期望库内搜索，
    // 原 _base 解析后未使用（死变量）→ 结果混入其他库文档。按 docPath 前缀过滤。
    const inBase = (route: KnowledgeRoutePort): boolean => {
      if (!base) return true;
      const dp: string = route.docPath ?? '';
      if (base === '根目录') return !dp.includes('/') && !dp.includes('\\');
      return dp === base || dp.startsWith(`${base}/`);
    };
    // P2-2: 按标签过滤（大小写不敏感）+ base 过滤
    const filtered = (
      filterTags?.length
        ? routes.filter((route: KnowledgeRoutePort) =>
            filterTags.some((t: string) =>
              (route.tags ?? []).some(
                (tag: string) => tag.toLowerCase() === t.toLowerCase()
              )
            )
          )
        : routes
    ).filter(inBase);
    // P2-7: 补充 size/updated_at/source（stat + frontmatter 头部解析）
    const result = await Promise.all(
      filtered.slice(0, 20).map(async (route: KnowledgeRoutePort) => {
        let size = 0;
        let updatedAt = 0;
        let source = 'manual';
        try {
          const fullPath = join(knowledgeRoot, route.docPath);
          const fileStat = await stat(fullPath);
          size = fileStat.size;
          updatedAt = fileStat.mtimeMs;
          // 仅读取文件头部（frontmatter 所在区域）解析 source
          const fileHandle = await open(fullPath, 'r');
          try {
            const head = Buffer.alloc(2048);
            const { bytesRead } = await fileHandle.read(
              head,
              0,
              head.length,
              0
            );
            // KB-P1-8（2026-08-27）：改用公共 parseFrontmatter——原手写
            // `split(':')[1]` 在值含冒号时拆错；head 仅 2048B 覆盖 frontmatter 足够
            const parsed = await kops.parseKnowledgeFrontmatter(
              head.toString('utf-8', 0, bytesRead)
            );
            if (parsed?.source) source = parsed.source;
          } finally {
            await fileHandle.close();
          }
        } catch {
          // 文件不存在等异常时保持默认值
        }
        return {
          id: `knowledge-${route.docPath}`,
          title: route.title,
          content: route.snippet || '',
          category: route.category || '根目录',
          score: route.score,
          matchType: route.matchType,
          docPath: route.docPath,
          tags: route.tags ?? [],
          size,
          updated_at: updatedAt,
          source,
          // B10 透出（F2 前置）：keyword/语义命中行号，供前端定位行
          startLine: route.startLine,
          endLine: route.endLine,
        };
      })
    );
    // R3+B7：buckets=1 时附加 rules/faqs/records/sources 分桶（docs 仍为兼容原形状的增强数组）
    if (url.searchParams.get('buckets') === '1') {
      const { rules, faqs, records, sources } =
        await kops.searchKnowledgeBuckets(query, {
          limit: filtered.length || 5,
          base,
          domain,
          ...(filterTags.length ? { tags: filterTags } : {}),
        });
      // 笔记作为知识检索的补充桶（AutoRAG 检索可复用）：仅根目录/无域时附加
      const notes =
        !domain && (!base || base === '根目录')
          ? await searchNotesBucketSafe(query, filterTags)
          : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          docs: result,
          rules,
          faqs,
          records,
          sources,
          notes,
        })
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    sendError(res, err);
  }
}
/**
 * F5：原文（raw）文件预览 GET /v1/knowledge/raw-preview?file=<相对 KB 根路径>
 *
 * file 为 KB 根相对路径（sources 桶 rawPath 语义：顶层 raw/foo.pdf 或 {base}/raw/foo.pdf
 * ——base 子目录保留了原始 PDF，顶层 raw/ 仅为编译器消费副本）。因此按知识库根目录解析，
 * realpath 拘禁在根内（防路径穿越）；当前支持 PDF（浏览器原生 <iframe/#page=N> 预览）。
 * DOCX 等无浏览器内嵌渲染，返回 415 明确提示。
 */
export async function handleKnowledgeRawPreview(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { resolve, sep, extname, basename } = await import('path');
    const { realpath, readFile, stat } = await import('fs/promises');
    const url = new URL(
      req.url!,
      `http://${req.headers.host ?? LOCAL_SERVICE_HOST}`
    );
    const file = url.searchParams.get('file');
    if (!file) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'file 参数必填' } }));
      return;
    }
    const ext = extname(file).toLowerCase();
    if (ext !== '.pdf') {
      res.writeHead(415, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `暂不支持 ${ext || '未知'} 类型的内嵌预览（仅 PDF）`,
          },
        })
      );
      return;
    }
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();
    // 路径穿越防护：realpath 后必须仍位于 knowledgeRoot 内
    // （解析基准=知识库根而非根/raw——file 已含 base/raw 前缀，见函数头注记）
    let realRoot: string;
    try {
      realRoot = await realpath(knowledgeRoot);
    } catch {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '知识库目录不存在' } }));
      return;
    }
    let realTarget: string;
    try {
      realTarget = await realpath(resolve(realRoot, file));
    } catch {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '文件不存在' } }));
      return;
    }
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '不允许访问该路径' } }));
      return;
    }
    const targetStat = await stat(realTarget).catch(() => null);
    if (!targetStat?.isFile()) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '文件不存在' } }));
      return;
    }
    const data = await readFile(realTarget);
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Length': data.length,
      'Content-Disposition': `inline; filename="preview.pdf"; filename*=UTF-8''${encodeURIComponent(basename(file))}`,
    });
    res.end(data);
  } catch (err) {
    sendError(res, err);
  }
}
/**
 * 处理创建知识条目请求
 * 将新知识写入用户知识库目录（~/.pyapp/knowledge/）
 */
export async function handleCreateKnowledge(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const validation = validateCreateKnowledge(
      parseJsonObjectBody(await readRequestBody(req))
    );
    if (!validation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: validation.error } }));
      return;
    }
    const {
      title: titleText,
      content: contentText,
      category: categoryText,
    } = validation.value;
    const { writeFile, mkdir } = await import('fs/promises');
    const { existsSync } = await import('fs');
    const { join, relative } = await import('path');
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();
    // P2-3: 与列表 docPath 语义统一（相对路径）；"根目录"不建子目录
    // KB-P0-3（2026-08-27）：category 为自由文本（前端可手动输入），
    // 直接 join(knowledgeRoot, category) 可注入 ../../xxx 逃逸根目录——统一走 sanitizeBaseName
    const useRootDir = !categoryText || categoryText === '根目录';
    const targetDir = useRootDir
      ? knowledgeRoot
      : join(knowledgeRoot, sanitizeBaseName(categoryText));
    await mkdir(targetDir, { recursive: true });
    const fileName = `${sanitizeFileName(titleText) || '未命名文档'}.md`;
    const filePath = join(targetDir, fileName);
    // KB-UNIQUE（2026-08-29 导出复核）：同名文档禁止静默覆盖——前端新建前未查重时，
    // writeFile 会直接覆盖旧文档正文（数据丢失）。返回 409 冲突让前端提示改标题。
    if (existsSync(filePath)) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `文档 "${titleText}" 已存在，请更换标题后再试`,
            code: 'KNOWLEDGE_DUPLICATE_TITLE',
          },
        })
      );
      return;
    }
    const fileContent = contentText
      ? `# ${titleText}\n\n${contentText}\n`
      : `# ${titleText}\n\n`;
    await writeFile(filePath, fileContent, 'utf-8');
    // KB-P0-2（2026-08-27）：创建后清缓存，否则新建文档要等其它操作触发清缓存才出现在列表
    await getCoreAPI().clearKnowledgeDocsCache();
    const docPath = relative(knowledgeRoot, filePath);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: docPath,
        title: titleText,
        content: contentText,
        category: categoryText || '根目录',
        docPath,
        created_at: Date.now(),
        updated_at: Date.now(),
      })
    );
    broadcastEvent('knowledge:created', { id: docPath, title: titleText });
    publishKnowledgeChanged('created', filePath);
  } catch (err) {
    sendError(res, err);
  }
}
/**
 * 处理更新知识条目请求
 * knowledgeId 为 docPath（相对路径），从知识库根目录查找文件
 */
export async function handleUpdateKnowledge(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  knowledgeId: string
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const parsed = parseJsonObjectBody(body);
    if (!parsed) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '请求体必须为 JSON 对象' } }));
      return;
    }
    const { title, content } = parsed as {
      title?: unknown;
      content?: unknown;
    };
    const hasTitle = typeof title === 'string' && title.trim().length > 0;
    const hasContent = typeof content === 'string' && content.trim().length > 0;
    if (!hasTitle && !hasContent) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'title or content is required' } })
      );
      return;
    }
    const titleText = hasTitle ? (title as string) : '';
    const contentText = hasContent ? (content as string) : '';
    const { writeFile, readFile, stat } = await import('fs/promises');
    const { existsSync } = await import('fs');
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    // KB-DOC（2026-08-27）：knowledgeId 来自 URL，补 assertDocPathWithin 防 ../ 逃逸
    const filePath = await assertDocPathWithin(
      await kops.getDefaultKnowledgeRoot(),
      knowledgeId
    );
    if (
      existsSync(filePath) &&
      !(await stat(filePath).catch(() => null))?.isFile()
    ) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '文档不存在' } }));
      return;
    }
    let fileContent: string;
    if (hasTitle && hasContent) {
      const existing = await readFile(filePath, 'utf-8').catch(() => null);
      fileContent = updateKnowledgeFrontmatter(
        existing,
        titleText,
        contentText
      );
    } else if (hasContent) {
      fileContent = contentText;
    } else {
      fileContent = `# ${titleText}\n\n`;
    }
    await writeFile(filePath, fileContent, 'utf-8');
    await getCoreAPI().clearKnowledgeDocsCache();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: knowledgeId,
        title: titleText,
        content: contentText,
        updated_at: Date.now(),
      })
    );
    broadcastEvent('knowledge:updated', { id: knowledgeId });
    publishKnowledgeChanged('updated', filePath);
  } catch (err) {
    sendError(res, err);
  }
}
/**
 * 处理删除知识条目请求
 * knowledgeId 为 docPath（相对路径），从知识库根目录删除文件
 */
export async function handleDeleteKnowledge(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  knowledgeId: string
): Promise<void> {
  try {
    const { unlink } = await import('fs/promises');
    const { existsSync } = await import('fs');
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    // KB-DOC（2026-08-27）：knowledgeId 来自 URL，直接 join 可 ../ 逃逸根目录越权删除
    const filePath = await assertDocPathWithin(
      await kops.getDefaultKnowledgeRoot(),
      knowledgeId
    );
    if (!existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '文档不存在' } }));
      return;
    }
    await unlink(filePath);
    await getCoreAPI().clearKnowledgeDocsCache();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
    broadcastEvent('knowledge:deleted', { id: knowledgeId });
    publishKnowledgeChanged('deleted', filePath);
  } catch (err) {
    sendError(res, err);
  }
}
/**
 * 处理列出知识库请求 GET /v1/knowledge/bases
 */
export async function handleListKnowledgeBases(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const bases = await kops.listKnowledgeBases();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(bases));
  } catch (err) {
    sendError(res, err);
  }
}
/**
 * 处理创建知识库请求 POST /v1/knowledge/bases
 */
export async function handleCreateKnowledgeBase(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const validation = validateCreateBase(
      parseJsonObjectBody(await readRequestBody(req))
    );
    if (!validation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: validation.error } }));
      return;
    }
    const { name, label, icon } = validation.value;
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const base = await kops.createKnowledgeBase(name, label, icon);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(base));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('已存在')) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message } }));
      return;
    }
    sendError(res, err);
  }
}
/**
 * 处理更新知识库请求 PUT /v1/knowledge/bases/:name
 */
export async function handleUpdateKnowledgeBase(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  baseName: string
): Promise<void> {
  try {
    const validation = validateUpdateBase(
      parseJsonObjectBody(await readRequestBody(req))
    );
    if (!validation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: validation.error } }));
      return;
    }
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const base = await kops.updateKnowledgeBase(baseName, validation.value);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(base));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('不存在')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message } }));
      return;
    }
    sendError(res, err);
  }
}
/**
 * 处理删除知识库请求 DELETE /v1/knowledge/bases/:name
 */
export async function handleDeleteKnowledgeBase(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  baseName: string
): Promise<void> {
  try {
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    await kops.deleteKnowledgeBase(baseName);
    await getCoreAPI().clearKnowledgeDocsCache();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('不存在')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message } }));
      return;
    }
    sendError(res, err);
  }
}
/**
 * 克隆知识库（含所有文件） POST /v1/knowledge/bases/:name/clone
 */
export async function handleCloneKnowledgeBase(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  baseName: string
): Promise<void> {
  try {
    const validation = validateBaseTarget(
      parseJsonObjectBody(await readRequestBody(req))
    );
    if (!validation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: validation.error } }));
      return;
    }
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const result = await kops.cloneKnowledgeBase(
      baseName,
      validation.value.target
    );
    await getCoreAPI().clearKnowledgeDocsCache();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.writeHead(message.includes('不存在') ? 404 : 409, {
      'Content-Type': 'application/json',
    });
    res.end(JSON.stringify({ error: { message } }));
  }
}
/**
 * 复制知识库配置 POST /v1/knowledge/bases/:name/duplicate
 */
export async function handleDuplicateKnowledgeBase(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  baseName: string
): Promise<void> {
  try {
    const validation = validateBaseTarget(
      parseJsonObjectBody(await readRequestBody(req))
    );
    if (!validation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: validation.error } }));
      return;
    }
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const result = await kops.duplicateKnowledgeBaseConfig(
      baseName,
      validation.value.target
    );
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.writeHead(message.includes('不存在') ? 404 : 409, {
      'Content-Type': 'application/json',
    });
    res.end(JSON.stringify({ error: { message } }));
  }
}
/**
 * 处理聊天保存到知识库请求 POST /v1/knowledge/save-from-chat
 */
export async function handleSaveFromChat(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const validation = validateSaveFromChat(
      parseJsonObjectBody(await readRequestBody(req))
    );
    if (!validation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: validation.error } }));
      return;
    }
    const { base, title, content, sessionId, source } = validation.value;
    // source 白名单：聊天保存 / 速记（Ctrl+Shift+N 全局速记复用本端点）
    const ALLOWED_SOURCES = new Set(['chat-save', 'quick-note']);
    const sourceValue =
      source && ALLOWED_SOURCES.has(source) ? source : 'chat-save';
    const { writeFile, mkdir } = await import('fs/promises');
    const { existsSync } = await import('fs');
    const { join } = await import('path');
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    // B-D1 修复：baseName 必须经路径穿越清洗（base 为自由文本，可注入 ../../xxx）
    const baseName = sanitizeBaseName(base);
    const baseDir = join(await kops.getDefaultKnowledgeRoot(), baseName);
    await mkdir(baseDir, { recursive: true });
    const baseFileName = sanitizeFileName(title) || '未命名文档';
    let fileName = `${baseFileName}.md`;
    let filePath = join(baseDir, fileName);
    if (sourceValue === 'quick-note' && existsSync(filePath)) {
      fileName = `${baseFileName}-${Date.now()}-${randomIdSuffix(4)}.md`;
      filePath = join(baseDir, fileName);
    }
    const action = existsSync(filePath) ? 'updated' : 'created';
    const now = new Date().toISOString();
    const frontmatter = [
      '---',
      `title: ${yamlQuote(title)}`,
      `source: "${sourceValue}"`,
      sessionId ? `savedFrom: ${yamlQuote(sessionId)}` : '',
      `savedAt: "${now}"`,
      '---',
      '',
    ]
      .filter(Boolean)
      .join('\n');
    // KB-SMOKE（2026-08-27）：filter(Boolean) 会剔除末尾空串，frontmatter join 后
    // 以 `---` 结尾无换行，content 直接粘连成 `---## 二级开头`——frontmatter 闭合
    // 行与正文同行导致后续 indexOf('---') 匹配失败、PUT 走主分支产生重复 frontmatter。
    // 显式补两个换行保证 frontmatter 与正文分行。
    const fileContent = `${frontmatter}\n\n${content}\n`;
    await writeFile(filePath, fileContent, 'utf-8');
    await getCoreAPI().clearKnowledgeDocsCache();
    broadcastEvent(`knowledge:${action}`, { id: join(baseName, fileName) });
    publishKnowledgeChanged(action, filePath);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        docPath: join(baseName, fileName),
        title,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}
// ========== Knowledge Upload & Compile Handlers ==========
/**
 * 处理知识库文件上传请求 POST /v1/knowledge/upload
 *
 * 请求体: { baseName, filename, data (base64), tags?, category? }
 * 处理逻辑:
 *   - .md 文件直接写入目标知识库目录，补充 YAML frontmatter
 *   - 可转换的二进制文件（.docx/.xlsx/.pdf 等）使用 ConverterEngine 提取文本，
 *     保存原始文件 + 提取的 Markdown，并写入 knowledge/raw/ 供编译器消费
 *   - 其他文本类非 .md 文件写入 raw/ 子目录，以触发后续 LLM 编译
 */
export async function handleKnowledgeUpload(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const validation = validateUploadKnowledge(
      parseJsonObjectBody(await readRequestBody(req))
    );
    if (!validation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: validation.error } }));
      return;
    }
    const {
      baseName: rawBaseName,
      filename,
      data,
      tags,
      category,
    } = validation.value;
    // KB-P0-3（2026-08-27）：baseName 为自由文本，直接 join 可注入 ../../xxx 逃逸
    // 知识库根目录写任意位置——解构后统一清洗，后续所有 baseName 引用均为安全值
    const baseName = sanitizeBaseName(rawBaseName);
    const { writeFile, mkdir } = await import('fs/promises');
    const { existsSync } = await import('fs');
    const { join, extname, basename } = await import('path');
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();
    const safeName = sanitizeFileName(filename);
    const ext = extname(filename).toLowerCase();
    const baseDir = join(knowledgeRoot, baseName);
    const now = new Date().toISOString();
    const tagList = Array.isArray(tags) ? tags : [];
    let docRelativePath: string;
    let uploadAction: 'created' | 'updated' = 'created';
    const rawBuffer = Buffer.from(data, 'base64');
    if (ext === '.md') {
      docRelativePath = join(baseName, safeName);
      const fullPath = join(knowledgeRoot, docRelativePath);
      uploadAction = existsSync(fullPath) ? 'updated' : 'created';
      await mkdir(baseDir, { recursive: true });
      const rawContent = rawBuffer.toString('utf-8');
      const frontmatter = [
        '---',
        `title: ${yamlQuote(safeName.replace(/\.md$/i, ''))}`,
        `source: "upload"`,
        `uploadedAt: "${now}"`,
        category ? `category: ${yamlQuote(category)}` : '',
        tagList.length > 0
          ? `tags: [${tagList.map(yamlQuote).join(', ')}]`
          : '',
        '---',
        '',
      ]
        .filter(Boolean)
        .join('\n');
      // KB-SMOKE（2026-08-27）：frontmatter join 后以 --- 结尾无换行，直接拼 rawContent
      // 会粘连成 `---## 正文`（frontmatter 闭合行与正文同行）——显式补两个换行
      const fileContent = rawContent.startsWith('---')
        ? rawContent
        : `${frontmatter}\n\n${rawContent}\n`;
      await writeFile(fullPath, fileContent, 'utf-8');
    } else if (KNOWLEDGE_CONVERT_BINARY_EXTENSIONS.has(ext)) {
      const nameStem = basename(safeName, ext);
      const rawDir = join(baseDir, 'raw');
      await mkdir(rawDir, { recursive: true });
      // 1. 保存原始二进制文件到 {baseDir}/raw/original_*
      const originalRawName = `original_${safeName}`;
      await writeFile(join(rawDir, originalRawName), rawBuffer);

      // 2. 使用 ConverterEngine 提取文本
      const port = await getCoreAPI().getToolsPort();
      const fileInfo = await port.detectFileInfo(filename, rawBuffer.length);
      const result = await port.convertContent(fileInfo, rawBuffer);
      const extractedContent = result.markdown;

      // 3. 保存提取的 Markdown 到 {baseDir}/raw/{stem}.md（伴侣文件）
      const companionName = `${nameStem}.md`;
      await writeFile(join(rawDir, companionName), extractedContent, 'utf-8');

      // 4. 同时写入 knowledge/raw/ 顶层目录供编译器消费
      const topRawDir = join(knowledgeRoot, 'raw');
      await mkdir(topRawDir, { recursive: true });
      const compilerFileName = `${baseName}_${nameStem}.txt`;
      await writeFile(
        join(topRawDir, compilerFileName),
        extractedContent,
        'utf-8'
      );

      // 5. 写 companion meta.json，记录原始文件路径
      const metaPath = join(topRawDir, `${compilerFileName}.meta.json`);
      await writeFile(
        metaPath,
        JSON.stringify({
          originalFile: `${baseName}/raw/${originalRawName}`,
          originalFormat: ext,
          source: 'upload-extracted',
          uploadedAt: now,
          category: category || null,
        }),
        'utf-8'
      );

      // 6. 创建知识文档，frontmatter 包含 originalFile 追溯信息
      docRelativePath = join(baseName, `${nameStem}.md`);
      const fullPath = join(knowledgeRoot, docRelativePath);
      uploadAction = existsSync(fullPath) ? 'updated' : 'created';
      const docContent = [
        '---',
        `title: ${yamlQuote(nameStem)}`,
        `source: "upload-extracted"`,
        `uploadedAt: "${now}"`,
        category ? `category: ${yamlQuote(category)}` : '',
        tagList.length > 0
          ? `tags: [${tagList.map(yamlQuote).join(', ')}]`
          : '',
        `originalFile: ${yamlQuote(`${baseName}/raw/${originalRawName}`)}`,
        `originalFormat: ${yamlQuote(ext)}`,
        '---',
        '',
        extractedContent,
      ]
        .filter(Boolean)
        .join('\n');
      await writeFile(fullPath, docContent, 'utf-8');
    } else {
      // 其他文本类非 .md 文件（.txt/.json/.csv/.yaml 等）
      const rawContent = rawBuffer.toString('utf-8');
      const rawDir = join(baseDir, 'raw');
      await mkdir(rawDir, { recursive: true });

      const rawRelativePath = join(baseName, 'raw', safeName);
      const fullRawPath = join(knowledgeRoot, rawRelativePath);
      await writeFile(fullRawPath, rawContent, 'utf-8');

      // 也写入 knowledge/raw/ 顶层，供编译器消费
      const topRawDir = join(knowledgeRoot, 'raw');
      await mkdir(topRawDir, { recursive: true });
      const compilerFileName = `${baseName}_${safeName}.txt`;
      await writeFile(join(topRawDir, compilerFileName), rawContent, 'utf-8');

      docRelativePath = join(baseName, `${safeName}.md`);
      const fullPath = join(knowledgeRoot, docRelativePath);
      uploadAction = existsSync(fullPath) ? 'updated' : 'created';
      const frontmatter = [
        '---',
        `title: ${yamlQuote(safeName)}`,
        `source: "upload"`,
        `uploadedAt: "${now}"`,
        category ? `category: ${yamlQuote(category)}` : '',
        tagList.length > 0
          ? `tags: [${tagList.map(yamlQuote).join(', ')}]`
          : '',
        `originalFormat: ${yamlQuote(ext)}`,
        `needsCompile: true`,
        '---',
        '',
        `> 此文件来自 ${ext} 格式上传，尚未经过 LLM 编译。请触发「编译 raw」操作以生成结构化文档。`,
        '',
        '```',
        rawContent.slice(0, 1000),
        rawContent.length > 1000 ? '\n...（内容已截断）' : '',
        '```',
        '',
      ].join('\n');

      await writeFile(fullPath, frontmatter, 'utf-8');
    }

    await getCoreAPI().clearKnowledgeDocsCache();
    broadcastEvent(`knowledge:${uploadAction}`, { id: docRelativePath });
    publishKnowledgeChanged(uploadAction, join(knowledgeRoot, docRelativePath));
    if (ext !== '.md') {
      notifyFileChanged();
    }

    const size = rawBuffer.length;

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        docPath: docRelativePath,
        title: safeName.replace(/\.\w+$/, ''),
        size,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 处理知识库编译请求 POST /v1/knowledge/compile
 *
 * 触发 KnowledgeCompiler 对 raw/ 目录中的原始文件进行 LLM 编译
 */
export async function handleKnowledgeCompile(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const validation = validateCompileKnowledge(
      parseJsonObjectBody(await readRequestBody(req))
    );
    if (!validation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: validation.error } }));
      return;
    }
    const { force, domain } = validation.value;

    // PR #14 接线：域必须存在（`DomainManager.create()` 建目录 + 配置）——否则 400，
    // 避免"拼错域名 ⇒ 202 已启动 ⇒ 实际什么都没编"的静默失败。
    if (domain) {
      const { DomainManager } =
        await import('@openliri/knowledge/domain/DomainManager');
      const config = await new DomainManager().getConfig(domain);
      if (!config) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ error: { message: `domain not found: ${domain}` } })
        );
        return;
      }
    }

    // ⚠️ 句柄须为**真对象**（原样透传给 `runKnowledgeCompile`）
    const aiService = await (
      await getCoreAPI().getAiOpsPort()
    ).getAiServiceHandle();
    const kops = await getCoreAPI().getKnowledgeOpsPort();

    // KB-COMPILE-ASYNC（2026-08-28）：编译耗时较长（几十秒~数分钟），
    // 同步 await 会长时间占用事件循环（compile-status 也无法响应）。
    // 改为后台执行 + 立即返回 202，前端轮询 GET /v1/knowledge/compile-status
    // 显示实时进度（current/total），避免用户不知情。
    setImmediate(async () => {
      try {
        await kops.runKnowledgeCompile(aiService, {
          force: !!force,
          ...(domain ? { domain } : {}),
        });
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:knowledge-handlers',
          action: 'compile:background',
        });
      }
    });

    res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        success: true,
        started: true,
        async: true,
        // 回显目标域（缺省不带该键）⇒ 调用方可确认"编的是哪个域"
        ...(domain ? { domain } : {}),
        message: '编译已启动，可通过 /v1/knowledge/compile-status 查询进度',
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * W9: 获取编译进度 GET /v1/knowledge/compile-status
 *
 * 返回 KnowledgeCompiler.compile() 的实时进度
 */
export async function handleKnowledgeCompileStatus(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const progress = await kops.getKnowledgeCompileProgress();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(progress));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 血缘反查 GET /v1/knowledge/lineage
 *
 * 查询参数（全部可选，至少提供一个）：
 *   docPath      按源文档反查其全部产物
 *   artifactType + artifactId   按产物反查源文档（artifactType: page|record|rule|node）
 *   domain / version   附加过滤
 * 返回：{ links: LineageLink[], count }
 */
export async function handleKnowledgeLineage(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(
      req.url ?? '/',
      `http://${req.headers.host ?? LOCAL_SERVICE_HOST}`
    );
    const docPath = url.searchParams.get('docPath') ?? undefined;
    const artifactTypeRaw = url.searchParams.get('artifactType') ?? undefined;
    const artifactId = url.searchParams.get('artifactId') ?? undefined;
    const domain = url.searchParams.get('domain') ?? undefined;
    const versionRaw = url.searchParams.get('version');

    const query: {
      docPath?: string;
      artifactType?: 'page' | 'record' | 'rule' | 'node';
      artifactId?: string;
      domain?: string;
      version?: number;
    } = {};
    if (docPath) query.docPath = docPath;
    if (artifactId) query.artifactId = artifactId;
    if (domain) query.domain = domain;
    if (versionRaw !== null && versionRaw !== '') {
      const v = Number(versionRaw);
      if (!Number.isNaN(v)) query.version = v;
    }
    if (artifactTypeRaw) {
      const allowed = ['page', 'record', 'rule', 'node'];
      if (!allowed.includes(artifactTypeRaw)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ error: `artifactType 须为 ${allowed.join('|')}` })
        );
        return;
      }
      query.artifactType = artifactTypeRaw as
        | 'page'
        | 'record'
        | 'rule'
        | 'node';
    }
    if (
      !query.docPath &&
      !query.artifactId &&
      !query.artifactType &&
      !query.domain
    ) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message:
          '至少提供一个过滤条件（docPath/artifactType+artifactId/domain）',
      });
      return;
    }

    // 实例生命周期（新建/初始化/关闭）内聚在端口实现侧
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const links = await kops.queryKnowledgeLineage(query);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ links, count: links.length }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 获取待编译的 raw 文件列表 GET /v1/knowledge/raw-files
 *
 * 返回 raw/ 目录中所有未编译文件的详细信息（文件名、大小、修改时间、元数据）
 */
export async function handleGetRawFiles(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { readdir, stat } = await import('fs/promises');
    const { join, extname } = await import('path');
    const { readFileSync, existsSync } = await import('fs');

    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const rawDir = join(await kops.getDefaultKnowledgeRoot(), 'raw');

    if (!existsSync(rawDir)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ files: [], totalCount: 0 }));
      return;
    }

    const { isRawCompanionFile } =
      await import('@openliri/knowledge/ingestion/ingestionRules');
    const entries = (await readdir(rawDir, { withFileTypes: true }))
      .filter((d) => d.isFile())
      .map((d) => d.name);
    const metaFiles = entries.filter((f) => f.endsWith('.meta.json'));
    const dataFiles = entries.filter((f) => !isRawCompanionFile(f));
    const files = [];
    for (const file of dataFiles) {
      const filePath = join(rawDir, file);
      const fileStat = await stat(filePath);
      const metaFile = `${file}.meta.json`;
      let meta = null;
      if (metaFiles.includes(metaFile)) {
        try {
          const metaContent = readFileSync(join(rawDir, metaFile), 'utf-8');
          meta = JSON.parse(metaContent);
        } catch (err) {
          // 元数据文件损坏，忽略
          handleError(err, {
            module: 'infrastructure:http:handlers:knowledge-handlers',
            action: 'metaFileCorrupted',
          });
        }
      }
      files.push({
        fileName: file,
        ext: extname(file).toLowerCase(),
        size: fileStat.size,
        modifiedAt: fileStat.mtimeMs,
        createdAt: fileStat.birthtimeMs || fileStat.ctimeMs,
        category: meta?.category || null,
        source: meta?.source || null,
      });
    }

    files.sort((a, b) => b.modifiedAt - a.modifiedAt);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        files,
        totalCount: files.length,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}
/**
 * 导出知识文档到 Notebook 兼容格式
 * POST /v1/knowledge/export-to-notebook
 *
 * 将知识文档内容导出为 .md 文件，存放在 ~/.pyapp/output/notebooks/ 目录
 */
export async function handleExportToNotebook(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const validation = validateExportToNotebook(
      parseJsonObjectBody(await readRequestBody(req))
    );
    if (!validation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: validation.error } }));
      return;
    }
    const { docPath, title } = validation.value;
    const { readFile, writeFile, mkdir, stat } = await import('fs/promises');
    const { join } = await import('path');
    const { resolveOutputDir } = await import('@openliri/infra/environment');
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();
    const sourcePath = await assertDocPathWithin(knowledgeRoot, docPath);
    const sourceStat = await stat(sourcePath).catch(() => null);
    if (!sourceStat?.isFile()) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '文档不存在' } }));
      return;
    }
    const content = await readFile(sourcePath, 'utf-8');
    const notebooksDir = join(resolveOutputDir(), 'notebooks');
    await mkdir(notebooksDir, { recursive: true });
    const safeName = (title || docPath.replace(/\.md$/i, '')).replace(
      /[\\/:*?"<>|]/g,
      '_'
    );
    const ts = Date.now();
    const exportPath = join(notebooksDir, `${safeName}_${ts}.md`);
    await writeFile(exportPath, content, 'utf-8');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        exportPath,
        fileName: `${safeName}_${ts}.md`,
        size: content.length,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}
/**
 * 从外部文件导入知识文档
 * POST /v1/knowledge/import-from-file
 *
 * 读取指定路径的 .md 文件，将其内容导入到知识库
 */
export async function handleImportFromFile(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const validation = validateImportFromFile(
      parseJsonObjectBody(await readRequestBody(req))
    );
    if (!validation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: validation.error } }));
      return;
    }
    const { filePath, baseName, tags } = validation.value;
    // 沙箱权限检查
    if (!checkFilePathPermission(filePath, SandboxPermission.READ_FILE)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Access denied: file path not in whitelist' },
        })
      );
      return;
    }

    const { readFile, writeFile, mkdir, stat } = await import('fs/promises');
    const { join, basename, extname } = await import('path');
    const { existsSync } = await import('fs');
    const sourceStat = await stat(filePath).catch(() => null);
    if (!sourceStat?.isFile()) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: `File not found: ${filePath}` } })
      );
      return;
    }

    const originalName = basename(filePath);
    const ext = extname(originalName).toLowerCase();
    const stem = originalName.replace(/\.[^.]+$/, '') || originalName;
    let rawContent: string;

    if (KNOWLEDGE_CONVERT_BINARY_EXTENSIONS.has(ext)) {
      const result = await (
        await getCoreAPI().getToolsPort()
      ).convertFile(filePath);
      rawContent = result.markdown;
    } else {
      rawContent = await readFile(filePath, 'utf-8');
    }

    // KB-IMP（2026-08-27）：targetBase 为自由文本，直接 join 可注入 ../../xxx 逃逸
    // 知识库根目录写任意位置——与 upload/update/create 一致走 sanitizeBaseName
    const targetBase = sanitizeBaseName(baseName || 'default');
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();
    const baseDir = join(knowledgeRoot, targetBase);

    await mkdir(baseDir, { recursive: true });

    const docPath = join(targetBase, `${stem}.md`);
    const fullPath = join(knowledgeRoot, docPath);
    const importAction = existsSync(fullPath) ? 'updated' : 'created';
    const tagList = Array.isArray(tags) ? tags : [];
    const now = new Date().toISOString();

    if (!rawContent.startsWith('---')) {
      const frontmatter = [
        '---',
        `title: ${yamlQuote(stem)}`,
        `source: "import"`,
        `importedAt: "${now}"`,
        tagList.length > 0
          ? `tags: [${tagList.map(yamlQuote).join(', ')}]`
          : '',
        KNOWLEDGE_CONVERT_BINARY_EXTENSIONS.has(ext)
          ? `originalFormat: ${yamlQuote(ext)}`
          : '',
        KNOWLEDGE_CONVERT_BINARY_EXTENSIONS.has(ext)
          ? `originalFile: ${yamlQuote(filePath)}`
          : '',
        '---',
        '',
      ]
        .filter(Boolean)
        .join('\n');
      // KB-SMOKE（2026-08-27）：frontmatter 与正文之间显式补换行，避免粘连成 `---## 正文`
      await writeFile(fullPath, `${frontmatter}\n\n${rawContent}\n`, 'utf-8');
    } else {
      await writeFile(fullPath, rawContent, 'utf-8');
    }

    await getCoreAPI().clearKnowledgeDocsCache();
    broadcastEvent(`knowledge:${importAction}`, { id: docPath });
    publishKnowledgeChanged(importAction, fullPath);
    // P1-2：登记原文件「已入知识库」（原文件在 FileRegistry 登记过才命中；失败不影响导入）
    try {
      const { FileRegistry } =
        await import('@openliri/service/services/file/FileRegistry');
      const { getLogger } = await import('@openliri/infra/monitoring');
      await FileRegistry.getInstance().linkKnowledgeBySavedPath(filePath);
      getLogger('knowledge:http:import').info('文件已标记入知识库', {
        filePath,
      });
    } catch (_markErr) {
      // @ignore-catch 标记失败不阻断导入主流程（登记/缺失均可接受）
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        docPath,
        title: stem,
        size: rawContent.length,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}
/**
 * 处理知识库文档内容更新请求 PUT /v1/knowledge/docs
 *
 * 请求体: { docPath, content, title? }
 * 处理逻辑:
 *   1. 读取原文件，解析 frontmatter
 *   2. 保留或更新 frontmatter
 *   3. 将新内容写入文件
 *   4. 重建 DigestService 缓存
 */
export async function handleUpdateKnowledgeDoc(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const validation = validateUpdateKnowledgeDoc(
      parseJsonObjectBody(await readRequestBody(req))
    );
    if (!validation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: validation.error } }));
      return;
    }
    const { docPath, content, title, tags, category, base } = validation.value;
    const { readFile, writeFile, mkdir, rename, stat } =
      await import('fs/promises');
    const { join, relative, basename, dirname } = await import('path');
    const { existsSync } = await import('fs');
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();
    let effectiveDocPath = docPath;
    // KB-DOC（2026-08-27）：docPath 来自请求体，先校验再 join，防止 ../ 逃逸根目录
    const filePath = await assertDocPathWithin(knowledgeRoot, docPath);
    if (
      existsSync(filePath) &&
      !(await stat(filePath).catch(() => null))?.isFile()
    ) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '文档不存在' } }));
      return;
    }
    // P2-4: 移动文档到目标知识库（base 语义与 list 的 baseName 一致）
    if (base !== undefined) {
      const firstSep = docPath.search(/[/\\]/);
      const currentBaseDir = firstSep === -1 ? '' : docPath.slice(0, firstSep);
      const innerPath =
        currentBaseDir === '' ? docPath : docPath.slice(firstSep + 1);
      // KB-P0-3（2026-08-27）：base 移动目标为自由文本，防路径穿越逃逸根目录
      const targetBase =
        !base || base === '根目录' ? '' : sanitizeBaseName(base);
      if (targetBase !== currentBaseDir && existsSync(filePath)) {
        const newPath = targetBase
          ? join(knowledgeRoot, targetBase, innerPath)
          : join(knowledgeRoot, innerPath);
        if (newPath !== filePath && existsSync(newPath)) {
          sendApiError(res, {
            status: 409,
            code: 'KNOWLEDGE_DUPLICATE_TITLE',
            message: `目标知识库已存在同名文档：${basename(innerPath)}`,
          });
          return;
        }
        await mkdir(dirname(newPath), { recursive: true });
        await rename(filePath, newPath);
        effectiveDocPath = relative(knowledgeRoot, newPath);
      }
    }
    // P2-4: 移动后使用新路径继续处理
    const effectiveFilePath = join(knowledgeRoot, effectiveDocPath);
    let frontmatterLines: string[] = [];
    if (existsSync(effectiveFilePath)) {
      const existingContent = await readFile(effectiveFilePath, 'utf-8');
      const lines = existingContent.replace(/\r\n?/g, '\n').split('\n');
      if (lines[0]?.trim() === '---') {
        const endIdx = lines.indexOf('---', 1);
        if (endIdx !== -1) {
          const fmLines = lines.slice(1, endIdx);
          const hasTags = Array.isArray(tags);
          const hasCategory = category !== undefined;

          for (const line of fmLines) {
            if (title && line.startsWith('title:')) {
              frontmatterLines.push(`title: ${yamlQuote(title)}`);
            } else if (hasTags && line.startsWith('tags:')) {
              continue;
            } else if (hasCategory && line.startsWith('category:')) {
              continue;
            } else if (
              line.startsWith('updated_at:') ||
              line.startsWith('updatedAt:')
            ) {
              // KB-P1-6（2026-08-27）：跳过旧时间戳行，末尾统一写入新值
              continue;
            } else {
              frontmatterLines.push(line);
            }
          }

          if (hasTags) {
            const tagStr = tags.map(yamlQuote).join(', ');
            frontmatterLines.push(`tags: [${tagStr}]`);
          }
          if (hasCategory) {
            frontmatterLines.push(`category: ${yamlQuote(category)}`);
          }
          // KB-P1-6（2026-08-27）：保存/标签更新时刷新 frontmatter 时间戳，
          // 统一 updated_at 数字格式（旧文件 updatedAt: "ISO" 一并收敛）
          frontmatterLines.push(`updated_at: ${Date.now()}`);

          const restLines = lines.slice(endIdx + 1);
          // KB-C（2026-08-27）：编辑器 content 为文件全文（含旧 frontmatter），
          // 直接写入会与下方新 frontmatter 重复；若 content 自带 frontmatter 则剥离
          let bodyContent: string;
          if (content) {
            const cLines = content.replace(/\r\n?/g, '\n').split('\n');
            if (cLines[0]?.trim() === '---') {
              const cEnd = cLines.indexOf('---', 1);
              bodyContent =
                cEnd !== -1
                  ? cLines
                      .slice(cEnd + 1)
                      .join('\n')
                      .trim()
                  : content.trim();
            } else {
              bodyContent = content.trim();
            }
          } else {
            bodyContent = restLines.join('\n').trim();
          }

          // KB-B（2026-08-27）：列表 title 来自正文首个 H1（FileDocsProvider.extractTitle），
          // 仅改 frontmatter title 列表不更新——同步替换正文 H1 保证显示名一致
          // KB-P0-4（2026-08-27）：边界修复——若正文首个非空行不是 H1（## 二级/直接段落），
          // 原逻辑不替换也不插入导致列表仍不更新；现改为在开头插入 H1
          if (title) {
            const bodyLines = bodyContent.split('\n');
            let h1Replaced = false;
            for (let i = 0; i < bodyLines.length; i++) {
              if (bodyLines[i].trim() === '') continue;
              if (bodyLines[i].trim().startsWith('# ')) {
                bodyLines[i] = `# ${title}`;
                h1Replaced = true;
              }
              break;
            }
            bodyContent = h1Replaced
              ? bodyLines.join('\n').trim()
              : `# ${title}\n\n${bodyContent}`;
          }

          const newContent = [
            '---',
            ...frontmatterLines,
            '---',
            '',
            bodyContent,
            '',
          ].join('\n');
          await writeFile(effectiveFilePath, newContent, 'utf-8');
          await getCoreAPI().clearKnowledgeDocsCache();
          // KB-P2-13（2026-08-27）：digest 重建改为 debounce（500ms 合并），不再每次串行全量
          scheduleDigestRebuild();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              docPath: effectiveDocPath,
              updatedAt: new Date().toISOString(),
            })
          );
          broadcastEvent('knowledge:updated', { id: effectiveDocPath });
          publishKnowledgeChanged('updated', effectiveFilePath);
          return;
        }
      }
    }

    // P1-6（2026-08-28，Liri 复查发现）：文件存在但无 frontmatter（如新建文档）时，
    // 原兜底分支用空 content 覆盖写入 → 批量移动/仅改 base 会清空正文。
    // 修复：文件存在且未显式传 content → 保留原文件全文作为正文，仅应用 title/base 变更。
    let bodyContent = content ?? '';
    if (!content && existsSync(effectiveFilePath)) {
      bodyContent = (await readFile(effectiveFilePath, 'utf-8')).trim();
    }
    const fallbackFm = [
      ...(category !== undefined ? [`category: ${yamlQuote(category)}`] : []),
      ...(Array.isArray(tags)
        ? [`tags: [${tags.map(yamlQuote).join(', ')}]`]
        : []),
    ];
    const newContent = [
      '---',
      title ? `title: ${yamlQuote(title)}` : 'title: "未命名文档"',
      ...fallbackFm,
      // KB-P2-14（2026-08-27）：新建分支时间戳与主分支 KB-P1-6 统一为
      // `updated_at: 数字`，避免 frontmatter 里 updatedAt: "ISO" 与数字格式并存
      `updated_at: ${Date.now()}`,
      '---',
      '',
      bodyContent,
      '',
    ].join('\n');
    await writeFile(effectiveFilePath, newContent, 'utf-8');
    await getCoreAPI().clearKnowledgeDocsCache();
    // KB-P2-13（2026-08-27）：digest 重建改为 debounce（500ms 合并），不再每次串行全量
    scheduleDigestRebuild();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        docPath: effectiveDocPath,
        updatedAt: new Date().toISOString(),
      })
    );
    broadcastEvent('knowledge:updated', { id: effectiveDocPath });
    publishKnowledgeChanged('updated', effectiveFilePath);
  } catch (err) {
    sendError(res, err);
  }
}
/**
 * 处理批量删除知识文档请求 POST /v1/knowledge/batch-delete
 *
 * 请求体: { ids: string[] }
 * 批量删除指定的知识库文档文件
 */
export async function handleBatchDeleteKnowledge(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const validation = validateBatchIds(
      parseJsonObjectBody(await readRequestBody(req))
    );
    if (!validation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: validation.error } }));
      return;
    }
    const { ids } = validation.value;
    const { unlink, stat } = await import('fs/promises');

    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();

    let deleted = 0;
    const deletedPaths: string[] = [];
    for (const id of ids) {
      // KB-DOC（2026-08-27）：ids 来自请求体，防 ../ 逃逸根目录批量删除
      const filePath = await assertDocPathWithin(knowledgeRoot, id);
      const fileStat = await stat(filePath).catch(() => null);
      if (!fileStat?.isFile()) continue;
      await unlink(filePath);
      deleted++;
      deletedPaths.push(filePath);
      broadcastEvent('knowledge:deleted', { id });
    }

    await getCoreAPI().clearKnowledgeDocsCache();
    // KB-P2-11（2026-08-27）：批量删除广播事件，多窗口/托盘场景同步；
    // KB-SEM：同步发布 knowledge:changed 驱动语义索引清理
    for (const p of deletedPaths) {
      publishKnowledgeChanged('deleted', p);
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ deleted }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 处理批量添加标签请求 POST /v1/knowledge/batch-tag
 *
 * 请求体: { ids: string[], tags: string[] }
 * 为多个知识文档批量添加标签
 */
export async function handleBatchTagKnowledge(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const validation = validateBatchTag(
      parseJsonObjectBody(await readRequestBody(req))
    );
    if (!validation.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: validation.error } }));
      return;
    }
    const { ids, tags } = validation.value;
    const { readFile, writeFile } = await import('fs/promises');
    const { existsSync } = await import('fs');

    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();

    let updated = 0;
    const updatedPaths: string[] = [];
    for (const id of ids) {
      // KB-DOC（2026-08-27）：ids 来自请求体，防 ../ 逃逸根目录批量打标签
      const filePath = await assertDocPathWithin(knowledgeRoot, id);
      if (!existsSync(filePath)) continue;

      const content = await readFile(filePath, 'utf-8');
      const lines = content.replace(/\r\n?/g, '\n').split('\n');

      if (lines[0]?.trim() !== '---') continue;

      const endIdx = lines.indexOf('---', 1);
      if (endIdx === -1) continue;

      const fmLines = lines.slice(1, endIdx);

      const existingTagLine = fmLines.find((l) => l.startsWith('tags:'));
      const existingTags: string[] = [];

      if (existingTagLine) {
        // KB-BT（2026-08-27）：改用公共 parseTags 解析现有 tags，收敛第三处手写正则
        const existingVal = existingTagLine
          .split(':')
          .slice(1)
          .join(':')
          .trim();
        existingTags.push(...(await kops.parseKnowledgeTags(existingVal)));
      }

      const mergedTags = [...new Set([...existingTags, ...tags])];
      const tagStr = mergedTags.map(yamlQuote).join(', ');

      // KB-BT（2026-08-27）：批量打标签同步刷新 updated_at（与 update-doc 分支
      // KB-P1-6 一致，旧文件 updatedAt: ISO 一并收敛为数字格式）
      const newFmLines = (
        existingTagLine
          ? fmLines.map((l) =>
              l.startsWith('tags:') ? `tags: [${tagStr}]` : l
            )
          : [...fmLines, `tags: [${tagStr}]`]
      ).filter(
        (l) => !l.startsWith('updated_at:') && !l.startsWith('updatedAt:')
      );
      newFmLines.push(`updated_at: ${Date.now()}`);

      const newContent = [
        '---',
        ...newFmLines,
        '---',
        ...lines.slice(endIdx + 1),
      ].join('\n');

      await writeFile(filePath, newContent, 'utf-8');
      updated++;
      updatedPaths.push(filePath);
      broadcastEvent('knowledge:updated', { id });
    }

    await getCoreAPI().clearKnowledgeDocsCache();
    // KB-P2-11（2026-08-27）：批量标签更新广播事件，多窗口/托盘场景同步；
    // KB-SEM：同步发布 knowledge:changed 驱动语义索引增量更新
    for (const p of updatedPaths) {
      publishKnowledgeChanged('updated', p);
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ updated }));
  } catch (err) {
    sendError(res, err);
  }
}

// 维护类 handlers（健康巡检 / 快照与恢复 / 回收站 / ZIP 导出 / 知识库配置）已外迁
// `./knowledge-maintenance-handlers.ts`（大文件拆分 spec file-size-debt-partition-plan §39）。
// 该模块单向 import 本文件的 `assertDocPathWithin` / `publishKnowledgeChanged`（无循环）。
// （快照 & 恢复 handlers 已外迁 knowledge-maintenance-handlers.ts，spec §39）
// （回收站 handlers（移入/恢复/列表/永久删除）已外迁 knowledge-maintenance-handlers.ts，spec §39）
// （ZIP 导出 handler 已外迁 knowledge-maintenance-handlers.ts，spec §39）
// （知识库配置 handlers 已外迁 knowledge-maintenance-handlers.ts，spec §39）
