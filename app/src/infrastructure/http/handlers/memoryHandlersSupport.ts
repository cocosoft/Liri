/**
 * 记忆 CRUD 与文件 HTTP 处理器（P2 切片 45 / issue #1800 自 memory-handlers.ts 抽出）
 */
import type http from 'http';
import fs from 'fs';
import path from 'path';
import {
  sendApiError,
  sendError,
  readRequestBody,
  checkFilePathPermission,
} from './handler-utils';
import { handleError } from '@openliri/infra/error';
import { SandboxPermission } from '@openliri/kernel/sandboxPermission.js';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';

/** v1.3: 后端 MemoryType → 前端类型名映射 */
export const MEMORY_TYPE_TO_FRONTEND: Record<string, string> = {
  user_fact: 'user_identity',
  user_preference: 'user_preference',
  project_knowledge: 'project_context',
  code_pattern: 'system_instruction',
  decision: 'knowledge',
};

// ---- Memory Manager（T-①07 T1-5：统一走 `@openliri/infra/memory` 进程内共享工厂，不再自建单例）----

export async function getMemoryManager(): Promise<
  import('@openliri/infra/memory').MemoryManagerImpl
> {
  const { getMemoryManager: getSharedMemoryManager } =
    await import('@openliri/infra/memory');
  return getSharedMemoryManager();
}

export async function handleListMemories(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const mm = await getMemoryManager();
    const memories = await mm.getAllMemories();

    // v1.2: priority 缺省值归一化（存量数据可能缺失此字段）
    for (const m of memories) {
      if (m.metadata.priority === undefined) {
        m.metadata.priority = 0;
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, memories }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleSearchMemories(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsedUrl = new URL(
      req.url!,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const query = parsedUrl.searchParams.get('query') || '';
    if (!query) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'query is required' } }));
      return;
    }

    const mm = await getMemoryManager();
    const memories = await mm.getRelevantMemories(query);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, memories }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleGetMemory(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  memoryId: string
): Promise<void> {
  try {
    const mm = await getMemoryManager();
    const memory = await mm.getMemory(memoryId);

    if (!memory) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Memory not found' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, memory }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleCreateMemory(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const params = JSON.parse(body);

    if (!params.content) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'content is required' } }));
      return;
    }

    const mm = await getMemoryManager();
    const memory = await mm.createMemory({
      content: params.content,
      metadata: {
        name: params.name || '',
        description: params.description || '',
        type: params.type || 'note',
        tags: params.tags || [],
        ...(params.metadata || {}),
      },
    });

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, memory }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 处理从文件创建记忆请求
 * POST /v1/memory/create-from-file
 * 读取文件内容，将其存入记忆系统
 */
export async function handleCreateMemoryFromFile(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const { filePath, name, tags } = JSON.parse(body);

    if (!filePath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'filePath is required' } }));
      return;
    }

    // 沙箱权限检查
    const filePermission = await checkFilePathPermission(
      filePath,
      SandboxPermission.READ_FILE
    );
    if (!filePermission.allowed) {
      const reason = filePermission.reason ?? 'not allowed';
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: `Access denied: ${reason}` } })
      );
      return;
    }

    const { readFile } = await import('fs/promises');
    const { existsSync } = await import('fs');
    const { basename } = await import('path');

    if (!existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'File not found' } }));
      return;
    }

    const content = await readFile(filePath, 'utf-8');
    const fileName = basename(filePath);

    const mm = await getMemoryManager();
    const now = new Date();
    const memory = await mm.createMemory({
      content,
      metadata: {
        name: name || fileName,
        description: `从文件 ${fileName} 导入`,
        type: 'knowledge',
        createdAt: now,
        updatedAt: now,
        tags: tags || ['file-import'],
        source: filePath,
      },
    });

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, memory, fileName }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleUpdateMemory(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  memoryId: string
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const updates = JSON.parse(body);

    const mm = await getMemoryManager();
    const memory = await mm.updateMemory(memoryId, updates);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, memory }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleDeleteMemory(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  memoryId: string
): Promise<void> {
  try {
    const mm = await getMemoryManager();
    await mm.deleteMemory(memoryId);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleDeleteAllMemories(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const mm = await getMemoryManager();
    const count = await mm.deleteAllMemories();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, deletedCount: count }));
  } catch (err) {
    sendError(res, err);
  }
}

export async function handleGetMemorySummary(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  memoryId: string
): Promise<void> {
  try {
    const mm = await getMemoryManager();
    const memory = await mm.getMemory(memoryId);

    if (!memory) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Memory not found' } }));
      return;
    }

    const summary = {
      id: memory.id,
      contentPreview:
        memory.content.length > 200
          ? memory.content.slice(0, 200) + '...'
          : memory.content,
      type: memory.metadata.type || 'unknown',
      tags: memory.metadata.tags || [],
      createdAt: memory.createdAt,
      updatedAt: memory.updatedAt,
    };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, summary }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 处理文件打开请求
 * GET /api/file/open?path=<encoded_path>
 * 在 Tauri WebView 中点击文件链接时调用，通过 child_process 在系统默认程序中打开文件
 */
export async function handleFileOpen(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsedUrl = new URL(
      req.url!,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const filePath = parsedUrl.searchParams.get('path');

    if (!filePath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Missing path parameter' } }));
      return;
    }

    const { spawn } = await import('child_process');

    // 安全校验：路径必须在 pyappHome 范围内
    const { isPathWithin, resolvePyappHome } =
      await import('@openliri/infra/environment');
    const home = resolvePyappHome();
    if (!isPathWithin(home, filePath)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Access denied: path outside allowed directory' },
        })
      );
      return;
    }

    // 安全校验：禁止文件名含双引号，防止命令注入
    if (filePath.includes('"')) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Invalid path: contains illegal characters' },
        })
      );
      return;
    }

    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '""', filePath], {
        shell: false,
        stdio: 'ignore',
        detached: true,
      });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [filePath], {
        shell: false,
        stdio: 'ignore',
        detached: true,
      });
      child.unref();
    } else {
      const child = spawn('xdg-open', [filePath], {
        shell: false,
        stdio: 'ignore',
        detached: true,
      });
      child.unref();
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'file_open',
      context: { path: req.url },
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: `Failed to open file: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

/**
 * 处理文件读取请求
 * GET /api/file/read?path=<encoded_path>
 * 读取文件内容并返回，支持代码/Markdown/JSON/图片等类型
 */
export async function handleFileRead(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsedUrl = new URL(
      req.url!,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const filePath = parsedUrl.searchParams.get('path');

    if (!filePath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Missing path parameter' } }));
      return;
    }

    // 安全校验：路径必须在 pyappHome 范围内
    const { isPathWithin, resolvePyappHome } =
      await import('@openliri/infra/environment');
    const home = resolvePyappHome();
    if (!isPathWithin(home, filePath)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Access denied' } }));
      return;
    }

    // 检查文件是否存在
    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: `File not found: ${filePath}` } })
      );
      return;
    }

    const stats = fs.statSync(filePath);
    const size = stats.size;

    // 判断文件 MIME 类型
    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.svg': 'image/svg+xml',
      '.webp': 'image/webp',
      '.ico': 'image/x-icon',
      '.bmp': 'image/bmp',
    };

    // 图片文件：返回 base64
    if (mimeTypes[ext]) {
      const imageBuffer = fs.readFileSync(filePath);
      const base64 = imageBuffer.toString('base64');
      const dataUri = `data:${mimeTypes[ext]};base64,${base64}`;

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          content: dataUri,
          type: 'image',
          size,
          language: undefined,
        })
      );
      return;
    }

    // 不支持预览的二进制文件
    const binaryExts = [
      '.exe',
      '.zip',
      '.rar',
      '.7z',
      '.gz',
      '.tar',
      '.dll',
      '.so',
      '.dylib',
      '.bin',
      '.dat',
      '.wasm',
      '.pdf',
    ];
    if (binaryExts.includes(ext)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          content: `不支持预览该文件类型 (${ext})`,
          type: 'text',
          size,
          language: undefined,
        })
      );
      return;
    }

    // 文本文件：读取内容
    const maxPreviewSize = 1 * 1024 * 1024; // 1MB
    let content: string;
    if (size > maxPreviewSize) {
      const fd = fs.openSync(filePath, 'r');
      const buffer = Buffer.alloc(maxPreviewSize);
      fs.readSync(fd, buffer, 0, maxPreviewSize, 0);
      fs.closeSync(fd);
      content =
        buffer.toString('utf-8') + '\n\n... 文件过大，仅显示前 1MB 内容';
    } else {
      content = fs.readFileSync(filePath, 'utf-8');
    }

    // 根据扩展名判断类型和语言
    const typeMap: Record<string, { type: string; language?: string }> = {
      '.ts': { type: 'code', language: 'typescript' },
      '.tsx': { type: 'code', language: 'tsx' },
      '.js': { type: 'code', language: 'javascript' },
      '.jsx': { type: 'code', language: 'jsx' },
      '.py': { type: 'code', language: 'python' },
      '.rs': { type: 'code', language: 'rust' },
      '.go': { type: 'code', language: 'go' },
      '.java': { type: 'code', language: 'java' },
      '.c': { type: 'code', language: 'c' },
      '.cpp': { type: 'code', language: 'cpp' },
      '.h': { type: 'code', language: 'c' },
      '.hpp': { type: 'code', language: 'cpp' },
      '.css': { type: 'code', language: 'css' },
      '.scss': { type: 'code', language: 'scss' },
      '.html': { type: 'html' },
      '.htm': { type: 'html' },
      '.xml': { type: 'code', language: 'xml' },
      '.yaml': { type: 'yaml', language: 'yaml' },
      '.yml': { type: 'yaml', language: 'yaml' },
      '.toml': { type: 'yaml', language: 'toml' },
      '.json': { type: 'json', language: 'json' },
      '.md': { type: 'markdown', language: 'markdown' },
      '.mdx': { type: 'markdown', language: 'mdx' },
      '.txt': { type: 'text', language: undefined },
      '.log': { type: 'text', language: undefined },
      '.csv': { type: 'text', language: undefined },
      '.env': { type: 'text', language: undefined },
      '.sql': { type: 'code', language: 'sql' },
      '.sh': { type: 'code', language: 'bash' },
      '.bash': { type: 'code', language: 'bash' },
      '.zsh': { type: 'code', language: 'bash' },
      '.ps1': { type: 'code', language: 'powershell' },
      '.bat': { type: 'code', language: 'batch' },
      '.cmd': { type: 'code', language: 'batch' },
      '.rb': { type: 'code', language: 'ruby' },
      '.php': { type: 'code', language: 'php' },
      '.swift': { type: 'code', language: 'swift' },
      '.kt': { type: 'code', language: 'kotlin' },
      '.scala': { type: 'code', language: 'scala' },
      '.r': { type: 'code', language: 'r' },
      '.lua': { type: 'code', language: 'lua' },
      '.dart': { type: 'code', language: 'dart' },
      '.vue': { type: 'code', language: 'vue' },
      '.svelte': { type: 'code', language: 'svelte' },
      '.astro': { type: 'code', language: 'astro' },
      '.graphql': { type: 'code', language: 'graphql' },
      '.prisma': { type: 'code', language: 'prisma' },
      '.tf': { type: 'code', language: 'hcl' },
      '.dockerfile': { type: 'code', language: 'dockerfile' },
      '.makefile': { type: 'code', language: 'makefile' },
    };

    const fileInfo = typeMap[ext] || { type: 'text', language: undefined };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        content,
        type: fileInfo.type,
        size,
        language: fileInfo.language,
      })
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await handleError(err, {
      module: 'infra:handler:memory',
      action: 'file_read',
      context: { path: req.url },
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: `Failed to read file: ${message}`,
    });
  }
}

/**
 * 处理获取基础路径请求
 * GET /api/file/paths
 * 返回所有已知的基础目录路径，供前端解析不完整的文件路径使用
 */
export async function handleFilePaths(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const {
    resolveProjectRoot,
    resolvePyappHome,
    resolveOutputDir,
    resolveDownloadsDir,
    resolveDataDir,
    resolveDocsDir,
  } = await import('@openliri/infra/environment');
  const projectRoot = resolveProjectRoot();
  const basePaths = {
    projectRoot,
    pyappHome: resolvePyappHome(),
    outputDir: resolveOutputDir(),
    downloadsDir: resolveDownloadsDir(),
    dataDir: resolveDataDir(),
    docsDir: resolveDocsDir(),
    appDir: path.join(projectRoot, 'app'),
    clientDir: path.join(projectRoot, 'client'),
  };
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(basePaths));
}

/**
 * 处理文件流播放请求（音视频）
 * GET /api/file/stream?path=<encoded_path>
 * 返回文件二进制流，支持 Range 请求用于视频拖动/音频 seek
 */
export async function handleFileStream(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsedUrl = new URL(
      req.url!,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const filePath = parsedUrl.searchParams.get('path');

    if (!filePath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Missing path parameter' } }));
      return;
    }

    // 安全校验：与 read/preview/html 共用同一白名单。
    // 2026-12-07 修复：此前只允许 `~/.pyapp` ⇒ 项目 sandbox 内的
    // docx/xlsx/pptx（OfficePreview 走本接口）与音视频一律 403、无法预览。
    const { isPathAllowed } = await import('./file-access-handlers');
    if (!(await isPathAllowed(filePath))) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Access denied' } }));
      return;
    }

    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'File not found' } }));
      return;
    }

    const stats = fs.statSync(filePath);
    const fileSize = stats.size;
    const ext = path.extname(filePath).toLowerCase();

    // 音视频 MIME 类型映射
    const mimeTypes: Record<string, string> = {
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.ogg': 'audio/ogg',
      '.opus': 'audio/opus',
      '.aac': 'audio/aac',
      '.m4a': 'audio/mp4',
      '.flac': 'audio/flac',
      '.wma': 'audio/x-ms-wma',
      '.mp4': 'video/mp4',
      '.m4v': 'video/mp4',
      '.webm': 'video/webm',
      '.mov': 'video/quicktime',
      '.avi': 'video/x-msvideo',
      '.mkv': 'video/x-matroska',
      '.flv': 'video/x-flv',
      '.wmv': 'video/x-ms-wmv',
    };
    const contentType = mimeTypes[ext] || 'application/octet-stream';

    // Range 请求支持（视频拖动/音频 seek）
    const range = req.headers.range;
    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
      const chunkSize = end - start + 1;

      const fileStream = fs.createReadStream(filePath, { start, end });
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': contentType,
      });
      fileStream.pipe(res);
      return;
    }

    // 无 Range 请求：完整返回
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await handleError(err, {
      module: 'infra:handler:memory',
      action: 'file_stream',
      context: { path: req.url },
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: `Stream failed: ${message}`,
      });
    }
  }
}
