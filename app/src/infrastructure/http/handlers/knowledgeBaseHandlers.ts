/**
 * 知识库/上传编译/血缘 HTTP 处理器（P2 切片 59 / issue #1814 自 knowledge-handlers.ts 抽出）
 */
import type http from 'http';
import {
  sendApiError,
  sendError,
  readRequestBody,
  notifyFileChanged,
} from './handler-utils';
import { sanitizeFileName } from '@openliri/service/services/file/fileNaming';
import { handleError } from '@openliri/infra/error';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  KNOWLEDGE_CONVERT_BINARY_EXTENSIONS,
  sanitizeBaseName,
} from './knowledgeHandlerSupport';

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
    const body = await readRequestBody(req);
    const { name, label, icon } = JSON.parse(body);

    if (!name || !label) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'name and label are required' } })
      );
      return;
    }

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
    const body = await readRequestBody(req);
    const { label, enabled, icon } = JSON.parse(body);

    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const base = await kops.updateKnowledgeBase(baseName, {
      label,
      enabled,
      icon,
    });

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
    const body = await readRequestBody(req);
    const { target } = JSON.parse(body);

    if (!target) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '缺少 target 名称' } }));
      return;
    }

    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const result = await kops.cloneKnowledgeBase(baseName, target);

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
    const body = await readRequestBody(req);
    const { target } = JSON.parse(body);

    if (!target) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '缺少 target 名称' } }));
      return;
    }

    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const result = await kops.duplicateKnowledgeBaseConfig(baseName, target);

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
    const body = await readRequestBody(req);
    const { base, title, content, sessionId, source } = JSON.parse(body);

    if (!title || !content) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'title and content are required' },
        })
      );
      return;
    }

    // source 白名单：聊天保存 / 速记（Ctrl+Shift+N 全局速记复用本端点）
    const ALLOWED_SOURCES = new Set(['chat-save', 'quick-note']);
    const sourceValue = ALLOWED_SOURCES.has(source) ? source : 'chat-save';

    const { writeFile, mkdir } = await import('fs/promises');
    const { join } = await import('path');

    const kops = await getCoreAPI().getKnowledgeOpsPort();
    // B-D1 修复：baseName 必须经路径穿越清洗（base 为自由文本，可注入 ../../xxx）
    const baseName = sanitizeBaseName(base);
    const baseDir = join(await kops.getDefaultKnowledgeRoot(), baseName);

    await mkdir(baseDir, { recursive: true });

    const fileName = `${title.replace(/[\\/:*?"<>|]/g, '_')}.md`;
    const filePath = join(baseDir, fileName);

    const now = new Date().toISOString();
    const frontmatter = [
      '---',
      `title: "${title.replace(/"/g, '\\"')}"`,
      `source: "${sourceValue}"`,
      sessionId ? `savedFrom: "${sessionId}"` : '',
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
    const body = await readRequestBody(req);
    const {
      baseName: rawBaseName,
      filename,
      data,
      tags,
      category,
    } = JSON.parse(body);

    if (!rawBaseName || !filename || !data) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'baseName, filename and data are required' },
        })
      );
      return;
    }

    // KB-P0-3（2026-08-27）：baseName 为自由文本，直接 join 可注入 ../../xxx 逃逸
    // 知识库根目录写任意位置——解构后统一清洗，后续所有 baseName 引用均为安全值
    const baseName = sanitizeBaseName(rawBaseName);

    const { writeFile, mkdir } = await import('fs/promises');
    const { join, extname, basename } = await import('path');

    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();

    const safeName = sanitizeFileName(filename);
    const ext = extname(filename).toLowerCase();

    const baseDir = join(knowledgeRoot, baseName);
    const now = new Date().toISOString();
    const tagList = Array.isArray(tags) ? tags : [];

    let docRelativePath: string;
    const rawBuffer = Buffer.from(data, 'base64');

    if (ext === '.md') {
      docRelativePath = join(baseName, safeName);
      const fullPath = join(knowledgeRoot, docRelativePath);

      await mkdir(baseDir, { recursive: true });

      const rawContent = rawBuffer.toString('utf-8');
      const frontmatter = [
        '---',
        `title: "${safeName.replace(/\.md$/i, '')}"`,
        `source: "upload"`,
        `uploadedAt: "${now}"`,
        category ? `category: "${category}"` : '',
        tagList.length > 0
          ? `tags: [${tagList.map((t: string) => `"${t}"`).join(', ')}]`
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
      const docContent = [
        '---',
        `title: "${nameStem}"`,
        `source: "upload-extracted"`,
        `uploadedAt: "${now}"`,
        category ? `category: "${category}"` : '',
        tagList.length > 0
          ? `tags: [${tagList.map((t: string) => `"${t}"`).join(', ')}]`
          : '',
        `originalFile: "${baseName}/raw/${originalRawName}"`,
        `originalFormat: "${ext}"`,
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

      const frontmatter = [
        '---',
        `title: "${safeName}"`,
        `source: "upload"`,
        `uploadedAt: "${now}"`,
        category ? `category: "${category}"` : '',
        tagList.length > 0
          ? `tags: [${tagList.map((t: string) => `"${t}"`).join(', ')}]`
          : '',
        `originalFormat: "${ext}"`,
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
    const body = await readRequestBody(req);
    const { force, domain } = JSON.parse(body) as {
      force?: boolean;
      /** 目标域（缺省 ⇒ 全局 knowledge）；必须是**已注册**域，否则拼错会静默编译全局 */
      domain?: string;
    };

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
