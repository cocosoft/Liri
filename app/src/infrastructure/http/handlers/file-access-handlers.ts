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
 * file-access-handlers.ts — 文件访问类 handler
 *
 * 从 LocalHTTPService.ts 提取的文件打开/读取/路径解析/预览 handler，
 * 统一使用 (ctx, req, res) 标准签名。
 */

import type http from 'http';
import fs from 'fs';
import path from 'path';
import { homedir } from 'os';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';
import { readTextChunk } from './file-read-chunk';

/** 文本预览单次返回的最大字节数（大文件通过 offset 分页继续读取） */
const DEFAULT_TEXT_CHUNK_BYTES = 1024 * 1024;
/** 单次分页读取允许的最大字节数（防止 offset/limit 被放大成整文件读取） */
const MAX_TEXT_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * 文件访问统一白名单（Access denied 根治，2026-08-12）：
 * 此前 resolve-path 允许解析 8 个 baseDirs（含整个项目根），但 read/preview/open
 * 只校验 isPathWithin(pyappHome) → 能解析出来的项目源码文件（projectRoot/app、
 * projectRoot/client 等）读不了，点击 FileLink 即 403 "Access denied"。
 * 统一收口：所有文件访问类 handler 共用此白名单，解析范围 == 读取范围。
 */
export async function getAllowedBaseDirs(): Promise<string[]> {
  const {
    resolveProjectRoot,
    resolvePyappHome,
    resolveOutputDir,
    resolveDownloadsDir,
    resolveDataDir,
    resolveDocsDir,
  } = await import('@openliri/infra/environment');
  const projectRoot = resolveProjectRoot();
  return [
    // 2026-08-24：用户主目录——file_write/FileLink 引用 AI 生成到主目录根下的
    // 文件（如 C:\Users\csdnc\xxx.html）需可预览/读取；否则 resolve-path 返回
    // restricted → 前端回退原始路径 → read/html serve 一律 403 "Access denied"。
    // 本地应用读用户自身主目录文件，安全范围与已含的 projectRoot/~/.pyapp 相当。
    homedir(),
    projectRoot,
    resolvePyappHome(),
    resolveOutputDir(),
    resolveDownloadsDir(),
    resolveDataDir(),
    resolveDocsDir(),
    path.join(projectRoot, 'app'),
    path.join(projectRoot, 'client'),
  ];
}

/** 判断文件路径是否在文件访问白名单（任一 baseDir）内 */
export async function isPathAllowed(filePath: string): Promise<boolean> {
  const { isPathWithin } = await import('@openliri/infra/environment');
  const baseDirs = await getAllowedBaseDirs();
  return baseDirs.some((dir) => isPathWithin(dir, filePath));
}

/**
 * 处理文件打开请求
 * GET /api/file/open?path=<encoded_path>
 * 在 Tauri WebView 中点击文件链接时调用，通过 child_process 在系统默认程序中打开文件
 */
export async function handleFileOpen(
  ctx: HandlerCtx,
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

    // 安全校验：路径必须在文件访问白名单（统一 baseDirs，见 getAllowedBaseDirs）
    if (!(await isPathAllowed(filePath))) {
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

    // 使用 spawn 替代 exec 避免 shell 解析注入（& | ; 等字符）
    const { spawn } = await import('child_process');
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
  ctx: HandlerCtx,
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

    // 安全校验：路径必须在文件访问白名单（统一 baseDirs，见 getAllowedBaseDirs）
    if (!(await isPathAllowed(filePath))) {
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
      '.avif': 'image/avif',
      '.ico': 'image/x-icon',
      '.bmp': 'image/bmp',
      '.tif': 'image/tiff',
      '.tiff': 'image/tiff',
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

    // 文本文件：按块读取（默认 1MB），返回 truncated / nextOffset 供前端「加载更多」
    const offsetParam = parsedUrl.searchParams.get('offset');
    const offset = offsetParam === null ? 0 : Number(offsetParam);
    if (!Number.isInteger(offset) || offset < 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'Invalid offset parameter' } })
      );
      return;
    }
    const limitParam = parsedUrl.searchParams.get('limit');
    const rawLimit =
      limitParam === null ? DEFAULT_TEXT_CHUNK_BYTES : Number(limitParam);
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(Math.floor(rawLimit), MAX_TEXT_CHUNK_BYTES)
        : DEFAULT_TEXT_CHUNK_BYTES;
    const chunk = readTextChunk(filePath, offset, limit, size);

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
      '.tfvars': { type: 'code', language: 'hcl' },
      '.hcl': { type: 'code', language: 'hcl' },
      '.dockerfile': { type: 'code', language: 'dockerfile' },
      '.makefile': { type: 'code', language: 'makefile' },
      '.mjs': { type: 'code', language: 'javascript' },
      '.cjs': { type: 'code', language: 'javascript' },
      '.mts': { type: 'code', language: 'typescript' },
      '.cts': { type: 'code', language: 'typescript' },
      '.pyw': { type: 'code', language: 'python' },
      '.pyi': { type: 'code', language: 'python' },
      '.cc': { type: 'code', language: 'cpp' },
      '.cxx': { type: 'code', language: 'cpp' },
      '.hh': { type: 'code', language: 'cpp' },
      '.cs': { type: 'code', language: 'csharp' },
      '.sass': { type: 'code', language: 'scss' },
      '.less': { type: 'code', language: 'less' },
      '.kts': { type: 'code', language: 'kotlin' },
      '.fish': { type: 'code', language: 'bash' },
      '.psm1': { type: 'code', language: 'powershell' },
      '.groovy': { type: 'code', language: 'groovy' },
      '.gradle': { type: 'code', language: 'groovy' },
      '.gql': { type: 'code', language: 'graphql' },
      '.proto': { type: 'code', language: 'protobuf' },
      '.tex': { type: 'code', language: 'latex' },
      '.latex': { type: 'code', language: 'latex' },
      '.cmake': { type: 'code', language: 'cmake' },
      '.mk': { type: 'code', language: 'makefile' },
      '.asm': { type: 'code', language: 'x86asm' },
      '.s': { type: 'code', language: 'x86asm' },
      '.ex': { type: 'code', language: 'elixir' },
      '.exs': { type: 'code', language: 'elixir' },
      '.erl': { type: 'code', language: 'erlang' },
      '.hs': { type: 'code', language: 'haskell' },
      '.ml': { type: 'code', language: 'ocaml' },
      '.fs': { type: 'code', language: 'fsharp' },
      '.fsx': { type: 'code', language: 'fsharp' },
      '.pl': { type: 'code', language: 'perl' },
      '.pm': { type: 'code', language: 'perl' },
      '.vim': { type: 'code', language: 'vim' },
      '.ini': { type: 'yaml', language: 'ini' },
      '.cfg': { type: 'yaml', language: 'ini' },
      '.conf': { type: 'yaml', language: 'ini' },
      '.properties': { type: 'yaml', language: 'properties' },
      '.jsonc': { type: 'json', language: 'json' },
      '.json5': { type: 'json', language: 'json' },
      '.jsonl': { type: 'json', language: 'json' },
      '.ndjson': { type: 'json', language: 'json' },
      '.markdown': { type: 'markdown', language: 'markdown' },
      '.tsv': { type: 'text', language: undefined },
      '.text': { type: 'text', language: undefined },
      '.clj': { type: 'code', language: 'clojure' },
    };

    const fileInfo = typeMap[ext] || { type: 'text', language: undefined };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        content: chunk.content,
        type: fileInfo.type,
        size,
        language: fileInfo.language,
        truncated: chunk.truncated,
        nextOffset: chunk.truncated ? chunk.nextOffset : null,
      })
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await handleError(err, {
      module: 'infra:http',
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
  ctx: HandlerCtx,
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
 * 处理文件路径解析请求
 * GET /api/file/resolve-path?path=<encoded_path>
 * 将可能不完整的文件路径解析为完整的绝对路径
 * 如果路径已存在，直接返回；否则依次在各基础目录下尝试查找
 */
export async function handleFileResolvePath(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsedUrl = new URL(
      req.url!,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const rawPath = parsedUrl.searchParams.get('path');

    if (!rawPath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Missing path parameter' } }));
      return;
    }

    const { resolveProjectRoot, resolvePyappHome, containsPathTraversal } =
      await import('@openliri/infra/environment');

    // BUG-C 修复：绝对路径必须验证在文件访问白名单（统一 baseDirs）
    if (path.isAbsolute(rawPath)) {
      if (!(await isPathAllowed(rawPath))) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            resolvedPath: rawPath,
            exists: false,
            restricted: true,
          })
        );
        return;
      }
      if (fs.existsSync(rawPath)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ resolvedPath: rawPath, exists: true }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ resolvedPath: rawPath, exists: false }));
      return;
    }

    if (rawPath.startsWith('~')) {
      const pyappHome = resolvePyappHome();
      const withoutTilde = rawPath.replace(/^~[/\\]?/, '');
      // BUG-D 修复：禁止 tilde 展开后的路径遍历
      if (containsPathTraversal(withoutTilde)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            resolvedPath: rawPath,
            exists: false,
            restricted: true,
          })
        );
        return;
      }
      const fullPath = path.join(pyappHome, withoutTilde);
      if (fs.existsSync(fullPath)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ resolvedPath: fullPath, exists: true }));
        return;
      }
    }

    const projectRoot = resolveProjectRoot();
    // 统一白名单：与 read/preview/open 的允许范围一致（getAllowedBaseDirs）
    const baseDirs = await getAllowedBaseDirs();

    for (const baseDir of baseDirs) {
      const candidate = path.join(baseDir, rawPath);
      if (fs.existsSync(candidate)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ resolvedPath: candidate, exists: true }));
        return;
      }
    }

    const guessedPath = path.join(projectRoot, rawPath);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ resolvedPath: guessedPath, exists: false }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await handleError(err, {
      module: 'infra:http',
      action: 'file_resolve_path',
      context: { path: req.url },
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: `Failed to resolve path: ${message}`,
    });
  }
}

/**
 * 处理文件预览转换请求
 * GET /api/file/preview?path=<encoded_path>
 * 对 Office 文件（pdf/docx/pptx）自动转换为 Markdown 后返回，
 * 非 Office 文件降级为纯文本预览（用于前端在转换失败时的兜底展示）
 */
export async function handleFilePreview(
  ctx: HandlerCtx,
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

    // 安全校验：路径必须在文件访问白名单（统一 baseDirs，见 getAllowedBaseDirs）
    if (!(await isPathAllowed(filePath))) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Access denied' } }));
      return;
    }

    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: `File not found: ${filePath}` } })
      );
      return;
    }

    const stats = fs.statSync(filePath);
    const ext = path.extname(filePath).toLowerCase();

    // Office 文件扩展名：使用 ConverterEngine 转为 Markdown
    const officeExts = ['.pdf', '.docx', '.pptx', '.xlsx'];

    if (officeExts.includes(ext)) {
      const coreAPI = getCoreAPI();
      const result = await coreAPI.convertFile({ filePath });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          content: result.markdown,
          type: 'markdown',
          size: stats.size,
          language: 'markdown',
          title: result.title,
        })
      );
      return;
    }

    // 非 Office 文件：读取纯文本内容降级预览
    const content = fs.readFileSync(filePath, 'utf-8');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        content,
        type: 'text',
        size: stats.size,
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'file_preview',
      context: { path: req.url },
    });
    const message = err instanceof Error ? err.message : String(err);
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: `Failed to preview file: ${message}`,
    });
  }
}

/**
 * 网页预览资源 MIME 映射（html/css/js/图片/字体等）
 */
const WEB_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

/**
 * 处理 HTML 预览静态资源服务
 * GET /api/file/html/<path-segments>
 *
 * 采用路径段（而非 query）方式定位文件，使 HTML 中相对引用的本地资源
 * （如 <link href="./style.css">、<script src="./app.js">、<img src="./a.png">）
 * 能基于 iframe 文档 URL 正常解析并加载。
 */
export async function handleFileHtmlServe(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const PREFIX = '/api/file/html/';
    const rawUrl = req.url || '';
    if (!rawUrl.startsWith(PREFIX)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not found' } }));
      return;
    }

    const pathPart = rawUrl.slice(PREFIX.length).split('?')[0].split('#')[0];
    if (!pathPart) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Missing path' } }));
      return;
    }

    // 逐段解码并重组（保留 / 作为路径分隔符）
    let filePath: string;
    try {
      filePath = pathPart
        .split('/')
        .map((seg) => decodeURIComponent(seg))
        .join('/');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Malformed path' } }));
      return;
    }

    // 安全校验：路径必须在文件访问白名单（与 read/preview 一致）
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
    if (!stats.isFile()) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not a file' } }));
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = WEB_MIME_TYPES[ext] || 'application/octet-stream';

    res.writeHead(200, {
      'Content-Length': stats.size,
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'file_html_serve',
      context: { path: req.url },
    });
    if (!res.headersSent) {
      const message = err instanceof Error ? err.message : String(err);
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: `Failed to serve: ${message}`,
      });
    }
  }
}
