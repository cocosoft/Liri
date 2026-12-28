/**
 * 原始文件/导入导出/文档更新 HTTP 处理器（P2 切片 59 / issue #1814 自 knowledge-handlers.ts 抽出）
 */
import type http from 'http';
import {
  sendError,
  readRequestBody,
  broadcastEvent,
  checkFilePathPermission,
} from './handler-utils';
import { SandboxPermission } from '@openliri/kernel/sandboxPermission.js';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  KNOWLEDGE_CONVERT_BINARY_EXTENSIONS,
  publishKnowledgeChanged,
  sanitizeBaseName,
  assertDocPathWithin,
  scheduleDigestRebuild,
} from './knowledgeHandlerSupport';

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

    const entries = await readdir(rawDir);
    const metaFiles = entries.filter((f) => f.endsWith('.meta.json'));
    const dataFiles = entries.filter((f) => !f.endsWith('.meta.json'));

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
    const body = await readRequestBody(req);
    const { docPath, title } = JSON.parse(body);

    if (!docPath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'docPath is required' } }));
      return;
    }

    const { readFile, writeFile, mkdir } = await import('fs/promises');
    const { join } = await import('path');
    const { resolveOutputDir } = await import('@openliri/infra/environment');

    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const sourcePath = join(await kops.getDefaultKnowledgeRoot(), docPath);

    const content = await readFile(sourcePath, 'utf-8');

    const notebooksDir = join(resolveOutputDir(), 'notebooks');
    await mkdir(notebooksDir, { recursive: true });

    const safeName = (title || docPath.replace(/\.md$/i, '')).replace(
      /[\\/:*?"<>|]/g,
      '_'
    );
    const exportPath = join(notebooksDir, `${safeName}_${Date.now()}.md`);

    await writeFile(exportPath, content, 'utf-8');

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        exportPath,
        fileName: `${safeName}_${Date.now()}.md`,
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
    const body = await readRequestBody(req);
    const { filePath, baseName, tags } = JSON.parse(body);

    if (!filePath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'filePath is required' } }));
      return;
    }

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

    const { readFile, writeFile, mkdir } = await import('fs/promises');
    const { join, basename, extname } = await import('path');
    const { existsSync } = await import('fs');

    if (!existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: `File not found: ${filePath}` } })
      );
      return;
    }

    const originalName = basename(filePath);
    const ext = extname(originalName).toLowerCase();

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

    const docPath = join(targetBase, originalName);
    const fullPath = join(knowledgeRoot, docPath);

    const tagList = Array.isArray(tags) ? tags : [];
    const now = new Date().toISOString();

    if (!rawContent.startsWith('---')) {
      const frontmatter = [
        '---',
        `title: "${originalName.replace(/\.md$/i, '')}"`,
        `source: "import"`,
        `importedAt: "${now}"`,
        tagList.length > 0
          ? `tags: [${tagList.map((t: string) => `"${t}"`).join(', ')}]`
          : '',
        KNOWLEDGE_CONVERT_BINARY_EXTENSIONS.has(ext)
          ? `originalFormat: "${ext}"`
          : '',
        KNOWLEDGE_CONVERT_BINARY_EXTENSIONS.has(ext)
          ? `originalFile: "${filePath}"`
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
        title: originalName.replace(/\.\w+$/, ''),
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
    const body = await readRequestBody(req);
    const { docPath, content, title, tags, category, base } = JSON.parse(body);

    // P2-4: 移动场景允许 content 为空（仅提供 base）
    if (!docPath || (!content && !base)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'docPath and content are required' },
        })
      );
      return;
    }

    const { readFile, writeFile, mkdir, rename } = await import('fs/promises');
    const { join, relative, basename, dirname } = await import('path');
    const { existsSync } = await import('fs');

    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();
    let effectiveDocPath = docPath;
    // KB-DOC（2026-08-27）：docPath 来自请求体，先校验再 join，防止 ../ 逃逸根目录
    const filePath = await assertDocPathWithin(knowledgeRoot, docPath);

    // P2-4: 移动文档到目标知识库（base 语义与 list 的 baseName 一致）
    if (base !== undefined) {
      const sepIdx = Math.max(
        docPath.lastIndexOf('/'),
        docPath.lastIndexOf('\\')
      );
      const currentBase = sepIdx === -1 ? '' : docPath.slice(0, sepIdx);
      // KB-P0-3（2026-08-27）：base 移动目标为自由文本，防路径穿越逃逸根目录
      const targetBase =
        !base || base === '根目录' ? '' : sanitizeBaseName(base);
      if (targetBase !== currentBase && existsSync(filePath)) {
        const fileName = basename(docPath);
        const newPath = targetBase
          ? join(knowledgeRoot, targetBase, fileName)
          : join(knowledgeRoot, fileName);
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
      const lines = existingContent.split('\n');

      if (lines[0]?.trim() === '---') {
        const endIdx = lines.indexOf('---', 1);
        if (endIdx !== -1) {
          const fmLines = lines.slice(1, endIdx);

          const hasTags = Array.isArray(tags);
          const hasCategory = category !== undefined;

          for (const line of fmLines) {
            if (title && line.startsWith('title:')) {
              const escapedTitle = title.replace(/"/g, '\\"');
              frontmatterLines.push(`title: "${escapedTitle}"`);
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
            const tagStr = tags.map((t: string) => `"${t}"`).join(', ');
            frontmatterLines.push(`tags: [${tagStr}]`);
          }
          if (hasCategory) {
            frontmatterLines.push(`category: "${category}"`);
          }
          // KB-P1-6（2026-08-27）：保存/标签更新时刷新 frontmatter 时间戳，
          // 统一 updated_at 数字格式（旧文件 updatedAt: "ISO" 一并收敛）
          frontmatterLines.push(`updated_at: ${Date.now()}`);

          const restLines = lines.slice(endIdx + 1);

          // KB-C（2026-08-27）：编辑器 content 为文件全文（含旧 frontmatter），
          // 直接写入会与下方新 frontmatter 重复；若 content 自带 frontmatter 则剥离
          let bodyContent: string;
          if (content) {
            const cLines = content.split('\n');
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

    const newContent = [
      '---',
      title ? `title: "${title.replace(/"/g, '\\"')}"` : 'title: "未命名文档"',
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
