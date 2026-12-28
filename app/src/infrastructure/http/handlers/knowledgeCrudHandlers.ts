/**
 * 知识 CRUD HTTP 处理器（P2 切片 59 / issue #1814 自 knowledge-handlers.ts 抽出）
 */
import type http from 'http';
import { sendError, readRequestBody, broadcastEvent } from './handler-utils';
import { handleError } from '@openliri/infra/error';
import { LOCAL_REQUEST_BASE_URL, LOCAL_SERVICE_HOST } from '@openliri/kernel';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import type { KnowledgeRoutePort } from '@openliri/service/runtime/api/knowledgeOpsPorts';
import {
  publishKnowledgeChanged,
  sanitizeBaseName,
  assertDocPathWithin,
} from './knowledgeHandlerSupport';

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
      const baseName = docPath.split(/[/\\]/)[0];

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

    if (!existsSync(fullPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '文档不存在' } }));
      return;
    }

    const content = await readFile(fullPath, 'utf-8');
    const fileStat = await stat(fullPath);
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
        base: docPath.split(/[/\\]/)[0],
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
    const body = await readRequestBody(req);
    const { query, tags } = JSON.parse(body);
    if (!query) {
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
    const filterTags = tags ?? urlTags;

    const { stat, open } = await import('fs/promises');
    const { join } = await import('path');
    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();

    // B4：共享单例取用**内聚在端口实现侧**（init 注入 vectorStore/semanticStore/graph，
    // 与工具通道同索引）。onlyKnowledge=true 保持 HTTP「仅用户知识库」语义
    // （共享单例额外含 app/docs 内置文档）
    const routes = await kops.searchKnowledgeRoutes(query, {
      maxResults: 20,
      onlyKnowledge: true,
      ...(domain ? { domain } : {}),
    });

    // KB-SEARCH-BASE（2026-08-29 导出复核）：前端 hybridSearch 传 base 期望库内搜索，
    // 原 _base 解析后未使用（死变量）→ 结果混入其他库文档。按 docPath 前缀过滤。
    const inBase = (route: KnowledgeRoutePort): boolean => {
      if (!base || base === '根目录') return true;
      const dp: string = route.docPath ?? '';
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
      filtered.map(async (route: KnowledgeRoutePort) => {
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
    const { realpath, readFile } = await import('fs/promises');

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

    const data = await readFile(realTarget);
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Length': data.length,
      'Content-Disposition': `inline; filename="${basename(file)}"`,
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
    const body = await readRequestBody(req);
    const { title, content, category } = JSON.parse(body);
    if (!title) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'title is required' } }));
      return;
    }
    const { writeFile, mkdir } = await import('fs/promises');
    const { existsSync } = await import('fs');
    const { join, relative } = await import('path');

    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();
    // P2-3: 与列表 docPath 语义统一（相对路径）；"根目录"不建子目录
    // KB-P0-3（2026-08-27）：category 为自由文本（前端可手动输入），
    // 直接 join(knowledgeRoot, category) 可注入 ../../xxx 逃逸根目录——统一走 sanitizeBaseName
    const useRootDir = !category || category === '根目录';
    const targetDir = useRootDir
      ? knowledgeRoot
      : join(knowledgeRoot, sanitizeBaseName(category));
    await mkdir(targetDir, { recursive: true });
    const fileName = `${title.replace(/[\\/:*?"<>|]/g, '_')}.md`;
    const filePath = join(targetDir, fileName);
    // KB-UNIQUE（2026-08-29 导出复核）：同名文档禁止静默覆盖——前端新建前未查重时，
    // writeFile 会直接覆盖旧文档正文（数据丢失）。返回 409 冲突让前端提示改标题。
    if (existsSync(filePath)) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `文档 "${title}" 已存在，请更换标题后再试`,
            code: 'KNOWLEDGE_DUPLICATE_TITLE',
          },
        })
      );
      return;
    }
    const fileContent = content
      ? `# ${title}\n\n${content}\n`
      : `# ${title}\n\n`;
    await writeFile(filePath, fileContent, 'utf-8');
    // KB-P0-2（2026-08-27）：创建后清缓存，否则新建文档要等其它操作触发清缓存才出现在列表
    await getCoreAPI().clearKnowledgeDocsCache();
    const docPath = relative(knowledgeRoot, filePath);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: docPath,
        title,
        content: content || '',
        category: category || '根目录',
        docPath,
        created_at: Date.now(),
        updated_at: Date.now(),
      })
    );
    broadcastEvent('knowledge:created', { id: docPath, title });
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
    const { title, content } = JSON.parse(body);
    const { writeFile } = await import('fs/promises');

    const kops = await getCoreAPI().getKnowledgeOpsPort();
    // KB-DOC（2026-08-27）：knowledgeId 来自 URL，补 assertDocPathWithin 防 ../ 逃逸
    const filePath = await assertDocPathWithin(
      await kops.getDefaultKnowledgeRoot(),
      knowledgeId
    );

    let fileContent: string;
    if (title && content) {
      fileContent = `---\ntitle: "${title}"\nupdated_at: ${Date.now()}\n---\n\n${content}\n`;
    } else if (content) {
      fileContent = content;
    } else {
      fileContent = `# ${title}\n\n`;
    }

    await writeFile(filePath, fileContent, 'utf-8');
    await getCoreAPI().clearKnowledgeDocsCache();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: knowledgeId,
        title: title || '',
        content: content || '',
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

    if (existsSync(filePath)) {
      await unlink(filePath);
      await getCoreAPI().clearKnowledgeDocsCache();
    }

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

/**
 * notebook-knowledge-bridge — 知识库搜索接入笔记检索的桥接
 *
 * `/v1/knowledge/search?buckets=1` 在根目录/无域查询时附加 `notes` 分桶；
 * 动态导入 tool-code 以避免把代码工具包静态拉入知识接口启动面。
 * 笔记检索失败时降级为空数组，不影响知识库原有搜索结果。
 */
export async function searchNotesBucketSafe(
  query: string,
  filterTags?: string[]
): Promise<unknown[]> {
  try {
    const { searchNoteKnowledgeBucket } = await import('@openliri/tool-code');
    return searchNoteKnowledgeBucket(query, filterTags, 5);
  } catch {
    // @ignore-catch — 笔记检索失败不影响知识库搜索
    return [];
  }
}
