import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants/toolNameConstants';
import { getNativeReadFileBridge } from '../utils/nativeRead';
/**
 * FileReadTool - 文件读取工具
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { getReadProtectionService } from '@openliri/infra/security';
import {
  resolveFilePath,
  getToolBaseDir,
} from '@openliri/tool-base/utils/ToolUtils';
import { resolveReadFileState } from '@openliri/infra/utils/fileStateCache';
import type { FileOperationResult } from '@openliri/infra/utils/toolContract/ToolResult';

export interface FileReadInput {
  filePath: string;
  offset?: number;
  limit?: number;
}

export interface FileReadResult extends FileOperationResult {
  content: string;
  totalLines: number;
  lineCount: number;
  offset: number;
  sizeBytes: number;
  truncated: boolean;
}

const FILE_READ_MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MiB
/** 分段读取整读硬上限（2026-09-03）：带 offset 的超限文件允许读（整读后切片返回，
 *  但 offset 只读几十行）；超过此阈值整读内存不划算，一律拒绝并引导 grep。 */
const SEGMENT_READ_HARD_LIMIT = 50 * 1024 * 1024;
const BLOCKED_PATHS = new Set(['/dev/zero', '/dev/random', '/dev/urandom']);
/**
 * 单次返回的**字符**上限（2026-10-31 真机取证：上下文溢出 400 的根因之一）。
 *
 * 既有分页只按**行**（默认 2000 行）⇒ 挡不住"超长单行"（压缩后的 JS / 单行 JSON）：
 * 10MiB 单行文件会整份返回 ≈250 万 tokens，直接打爆模型窗口（真机请求达 **1.79M tokens**、
 * provider 上限 1.05M ⇒ 400）。故在行分页之外再加一道字符闸：超限返回 head+tail 与可操作提示。
 */
const MAX_INLINE_READ_CHARS = 200_000;
const INLINE_READ_HEAD_CHARS = 140_000;
const INLINE_READ_TAIL_CHARS = 60_000;

export function readFile(input: FileReadInput): FileReadResult {
  const resolved = resolveFilePath(input.filePath);

  const readProtection = getReadProtectionService();
  const accessCheck = readProtection.checkReadAccess(resolved);
  if (!accessCheck.allowed) {
    throw new AppError(
      accessCheck.reason || `读取被阻止: ${resolved}`,
      ErrorCategory.FILESYSTEM,
      ErrorSeverity.HIGH,
      '101'
    );
  }

  if (BLOCKED_PATHS.has(resolved)) {
    throw new AppError(
      `Blocked device path: ${resolved}`,
      ErrorCategory.FILESYSTEM,
      ErrorSeverity.HIGH,
      '101'
    );
  }

  if (!fs.existsSync(resolved)) {
    throw new AppError(
      `File not found: ${resolved}`,
      ErrorCategory.FILESYSTEM,
      ErrorSeverity.HIGH,
      '100'
    );
  }

  const stat = fs.statSync(resolved);
  if (stat.isDirectory()) {
    throw new AppError(
      `Path is a directory: ${resolved}`,
      ErrorCategory.FILESYSTEM,
      ErrorSeverity.HIGH,
      '105'
    );
  }

  if (stat.size > FILE_READ_MAX_FILE_SIZE && typeof input.offset !== 'number') {
    throw new AppError(
      `File too large: ${(stat.size / 1024 / 1024).toFixed(1)} MiB (max 10 MiB). ` +
        `This tool cannot read the whole file in one call. Use segmented reads instead: ` +
        `pass offset (starting line number, 1-based) plus limit (rows per segment, e.g. 2000). ` +
        `Example: offset=1&limit=2000 reads the first segment; offset=2001&limit=2000 reads the next. ` +
        `Prefer tail segments or targeted searches (grep) for logs.`,
      ErrorCategory.FILESYSTEM,
      ErrorSeverity.MEDIUM,
      '108'
    );
  }
  // 超出分段整读硬上限：即使带 offset 也拒绝（整读进内存再切片不划算），引导 grep
  if (stat.size > SEGMENT_READ_HARD_LIMIT) {
    throw new AppError(
      `File too large: ${(stat.size / 1024 / 1024).toFixed(1)} MiB (> 50 MiB). ` +
        `This tool cannot segment this file efficiently. Use grep (with pattern and include) ` +
        `or tail-style targeted searches on a smaller slice instead.`,
      ErrorCategory.FILESYSTEM,
      ErrorSeverity.MEDIUM,
      '108'
    );
  }

  let content: string;
  try {
    // 使用 Rust 原生模块自动检测文件编码（支持 UTF-8 / GBK / GB18030）
    const native = getNativeReadFileBridge();
    if (!native) throw new Error('native read bridge unavailable');
    const result = native.readFileWithEncoding(resolved);
    if (result.encoding === 'error') {
      throw new Error(result.error || '编码检测失败');
    }
    content = result.content;
  } catch (e) {
    // 若原生模块不可用或调用失败，回退到 UTF-8 读取
    try {
      content = fs.readFileSync(resolved, 'utf-8');
    } catch (errUtf8) {
      handleError(errUtf8, {
        module: 'tools:FileReadTool',
        action: 'utf8FallbackRead',
      });
      throw new AppError(
        `读取文件失败: ${e instanceof Error ? e.message : String(e)}`,
        ErrorCategory.FILESYSTEM,
        ErrorSeverity.HIGH,
        '100'
      );
    }
  }
  const allLines = content.split('\n');
  const totalLines = allLines.length;
  const offset = input.offset ?? 1;
  const limit = input.limit ?? Math.min(totalLines, 2000);

  const startLine = Math.max(0, offset - 1);
  const endLine = Math.min(totalLines, startLine + limit);
  const selectedLines = allLines.slice(startLine, endLine);

  let result = selectedLines.join('\n');
  if (offset > 1 || limit < totalLines) {
    result = addLineNumbers(result, startLine + 1);
  }
  let truncated = endLine < totalLines;
  // 2026-10-31：字符闸（行分页管不住超长单行）。超限只回 head+tail，并给出可操作方向。
  if (result.length > MAX_INLINE_READ_CHARS) {
    const total = result.length;
    result =
      result.slice(0, INLINE_READ_HEAD_CHARS) +
      `\n\n…（输出已截断：本次共 ${total} 字符，超过单次读取上限 ${MAX_INLINE_READ_CHARS}。` +
      '超长单行使「offset/limit 按行分页」无效 —— 请改用 grep 定位关键片段，' +
      '或先经 file_convert / 命令行处理成多行后再按行分段读取。）…\n\n' +
      result.slice(-INLINE_READ_TAIL_CHARS);
    truncated = true;
  }

  return {
    content: result,
    filePath: input.filePath,
    canonicalPath: resolved,
    totalLines,
    lineCount: selectedLines.length,
    offset,
    sizeBytes: stat.size,
    truncated,
  };
}

export function addLineNumbers(content: string, startLine: number = 1): string {
  return content
    .split('\n')
    .map((line, i) => `${String(startLine + i).padStart(6, ' ')}  ${line}`)
    .join('\n');
}

import { BaseTool } from '@openliri/tool-base';
import { z } from 'zod';
import { ToolTag } from '@openliri/infra/utils/toolContract/Tool';
import type {
  ToolParam,
  ToolUseContext,
  ToolCallProgress,
  ToolResult,
} from '@openliri/infra/utils/toolContract/Tool';
import { createToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import { getConverterEngine, FileTypeDetector } from '@openliri/tool-office';
import { checkPathAccessibility } from '@openliri/tool-base/utils/ToolUtils';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:FileReadTool:FileReadTool');

/** 二进制文件转换结果最大字符数：超过则源头截断（保留头尾，中间省略提示） */
const MAX_CONVERT_OUTPUT_CHARS = 30_000;

/**
 * autoIngestFile 短窗口去重缓存（BUG-04 残留加固）：
 * 同一文件在 mtime 未变且距上次 autoIngest 在窗口期内时跳过，避免反复 read 同一文件
 * 触发重复的完整磁盘读 + FileRegistry 注册（MD5 + ref_count++）+ 知识库同步，
 * 放大运行期 IO/内存/DB 写压力（Liri 35 分钟空转反复读同一批文件即典型放大场景）。
 */
const AUTO_INGEST_DEDUP_TTL_MS = 60_000;
const autoIngestDedup = new Map<string, { mtimeMs: number; at: number }>();

/**
 * 截断二进制转换结果
 * 大文档（如 docx 技术规范书）转换结果可达数万 token，直接进入上下文会导致
 * tokenize 开销大、内存峰值高、GC 停顿阻塞事件循环（死机）。此处源头截断，
 * 保留头尾内容并提示可用 offset/limit 分段读取。
 */
function truncateConvertOutput(markdown: string): string {
  if (markdown.length <= MAX_CONVERT_OUTPUT_CHARS) return markdown;
  const headLen = Math.floor(MAX_CONVERT_OUTPUT_CHARS * 0.7);
  const tailLen = MAX_CONVERT_OUTPUT_CHARS - headLen;
  return (
    markdown.slice(0, headLen) +
    `\n\n[... 内容过长，已截断 ${markdown.length - MAX_CONVERT_OUTPUT_CHARS} 字符 ...]\n\n` +
    markdown.slice(-tailLen)
  );
}

const FILE_READ_BINARY_EXTENSIONS = new Set([
  '.docx',
  '.xlsx',
  '.xls',
  '.pptx',
  '.pdf',
  '.epub',
  '.zip',
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.bmp',
  '.svg',
  '.webp',
  '.ico',
  '.tiff',
  '.tif',
  '.mp3',
  '.wav',
  '.m4a',
  '.flac',
  '.ogg',
  '.wma',
  '.mp4',
  '.ipynb',
  '.msg',
]);

/** 2026-12-06：单次按页读取的页数上限（防一次拉回整本书撑爆上下文） */
export const MAX_PDF_PAGES_PER_READ = 20;

/**
 * 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：解析 PDF 页码/页码范围（纯函数）。
 *
 * 支持 `pageRange`：`"3"` / `"3-5"` / `"5-"`（到末页）/ `"-3"`（从第 1 页）；
 * `page` 为单页快捷方式；两者同时给出时 **pageRange 优先**。
 * 非法/越界返回 `{ error }`（面向模型的可行动说明），不静默截断。
 */
export function resolvePdfPageRange(
  totalPages: number,
  page?: number,
  pageRange?: string
): { start: number; end: number } | { error: string } {
  if (!Number.isFinite(totalPages) || totalPages <= 0) {
    return { error: 'PDF 未解析出任何页面，无法按页读取' };
  }
  let start: number;
  let end: number;
  const raw = pageRange?.trim();
  if (raw) {
    const single = /^(\d+)$/.exec(raw);
    const range = /^(\d+)\s*-\s*(\d*)$/.exec(raw);
    const fromStart = /^-\s*(\d+)$/.exec(raw);
    if (single) {
      start = end = Number(single[1]);
    } else if (range) {
      start = Number(range[1]);
      end = range[2] ? Number(range[2]) : totalPages;
    } else if (fromStart) {
      start = 1;
      end = Number(fromStart[1]);
    } else {
      return {
        error: `无法解析 pageRange="${raw}"；支持 "3" / "3-5" / "5-" / "-3"`,
      };
    }
  } else if (typeof page === 'number' && Number.isFinite(page)) {
    start = end = Math.floor(page);
  } else {
    return { error: '需要 page（单页）或 pageRange（页码范围）' };
  }
  if (start < 1 || end < 1 || start > totalPages || end > totalPages) {
    return {
      error: `页码越界：请求第 ${start}-${end} 页，但 PDF 共 ${totalPages} 页`,
    };
  }
  if (end < start) {
    return { error: `页码范围倒置：${start}-${end}` };
  }
  return { start, end };
}

export class FileReadTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.file_read;
  // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：PDF 读取能力放在 `searchHint`
  //（tool_search 详情会带出），不改源码 description —— AC-16 默认披露面预算只减不增。
  description = '读取文件内容';
  override tags = [ToolTag.FILE, ToolTag.READ];

  /**
   * 出参契约（P1-3 A 档，2026-09-28）。
   *
   * ⚠️ 本工具的 `data` 是**纯文本**（`createToolResult(<string>, …)` —— 文件正文 / 转换后的
   * Markdown / 错误说明**都走同一通道**），**不是结构对象** ⇒ 契约只能表达"**返回必须是字符串**"，
   * 用于捕获"返回值被改成对象 / undefined"这类**契约破坏**（本工具为**最高频**工具，占 36.7%）。
   *
   * **刻意不断言非空**：空文件是合法结果（曾因 `min(1)` 类约束误判而得不偿失）。
   */
  outputSchema = z.string();

  /**
   * U-03（2026-11-23）：模型可见出参结构 —— 与 `outputSchema` 同口径，`data` 恒为字符串
   * （文件正文 / 二进制转换后的 Markdown / 错误说明走同一通道）。
   */
  override outputJsonSchema = {
    type: 'string',
    description:
      '文件正文（offset/limit 生效时带行号）；二进制文件为转换后的 Markdown；失败为错误说明',
  };

  params: ToolParam[] = [
    {
      name: 'file_path',
      type: 'string',
      description: '文件路径',
      required: true,
    },
    {
      name: 'file_id',
      type: 'string',
      description:
        'FileRegistry ID（优先于 file_path 使用；由 file_read / file_write 注册后产生）',
      required: false,
    },
    {
      name: 'offset',
      type: 'number',
      description: '起始行号',
      required: false,
    },
    {
      name: 'limit',
      type: 'number',
      description: '最多读取的行数',
      required: false,
    },
    {
      name: 'page',
      type: 'number',
      description: 'PDF 页码（1-based；仅 PDF，与 pageRange 二选一）',
      required: false,
    },
    {
      name: 'pageRange',
      type: 'string',
      description:
        'PDF 页码范围，如 "3" / "3-5" / "5-"（到末页）/ "-3"（从第 1 页）；仅 PDF，优先于 page',
      required: false,
    },
  ];

  // 2026-12-06：模型训练语料里常见 `read_file`（非本仓注册名）⇒ 作为别名解析到 file_read，
  // 避免 `Tool read_file not found` 白烧一轮（真机 `session_mwpj4amge75a67ec4f`）。
  override aliases = ['read', 'cat', 'read_file'];
  override searchHint =
    'Read content from a file; PDF/binary is converted to Markdown; PDF page/pageRange pagination';
  override maxResultSizeChars = Infinity;

  override async execute(
    input: Record<string, unknown>,
    context: ToolUseContext,
    onProgress?: ToolCallProgress<any>
  ): Promise<ToolResult<unknown>> {
    try {
      // 如果提供了 file_id，优先从 FileRegistry 解析路径
      const fileId = input.file_id as string | undefined;
      if (fileId) {
        const resolvedPath = await this.resolveFileId(fileId);
        if (resolvedPath) {
          input.file_path = resolvedPath;
        }
      }

      // G3：相对路径优先解析到会话工作目录（cwd），缺省回退 outputDir
      const baseDir = getToolBaseDir(context);
      const filePath = resolveFilePath(input.file_path as string, baseDir);

      // 2026-10-31（真机 app.log 取证）：可访问性检查此前用**原始入参**（相对路径）⇒
      // `path.resolve` 按**进程 cwd** 校验，而实际读取用 `filePath`（baseDir 下）。
      // LRO 任务工作区里的 `output/PRD.md` 因此被判"文件不存在: E:\…\output\PRD.md"，
      // 模型反复换写法重试直至触发 IO 循环。检查必须针对**同一个已解析绝对路径**。
      const pathCheck = checkPathAccessibility(filePath, '文件');
      if (!pathCheck.accessible) {
        const msg = pathCheck.reason || '';
        const hint = pathCheck.suggestions?.length
          ? `\n建议: ${pathCheck.suggestions.join('; ')}`
          : '';
        // P1-3（2026-12-08）：`file_read` 不支持模式匹配。真机
        // `file_read app/src/**/RunLogger.ts` 只会得到"目录不存在"，
        // 模型据此误判源码缺失 ⇒ 明确指向 glob 工具。
        const globHint = /[*?[\]{}]/.test(String(input.file_path ?? ''))
          ? '\n建议: 路径含通配符（* ? [ ] { }）—— file_read 不支持模式匹配；按名字查找文件请用 glob 工具。'
          : '';
        return createToolResult(msg + hint + globHint, {
          // INV-EC-O2（2026-11-30）：不存在是**事实性回答**，不置 isError（避免模型按 TE08
          // 把"路径猜错"当"工具故障"而停机）；但必须结构化归因，供审计/统计区分两者。
          failureKind: 'not_found',
          newMessages: [{ role: 'system', content: `路径不可访问: ${msg}` }],
        });
      }

      const ext = path.extname(filePath).toLowerCase();

      // 2026-12-06：page/pageRange 只对 PDF 有意义；文本文件请用 offset/limit。
      if (
        (input.page !== undefined || input.pageRange !== undefined) &&
        ext !== '.pdf'
      ) {
        const msg =
          'page/pageRange 仅支持 PDF；文本文件请改用 offset/limit 按行读取';
        return createToolResult(msg, {
          failureKind: 'tool_error',
          success: false,
          error: msg,
          newMessages: [{ role: 'system', content: msg }],
        });
      }

      if (FILE_READ_BINARY_EXTENSIONS.has(ext)) {
        // 2026-08-24 修复：二进制转换路径透传 offset/limit——
        // 大文档（如 18 万字符 docx）可按行分段读取全文，不再被 30K 截断只读头尾
        return this.convertFile(
          filePath,
          onProgress,
          input.offset as number | undefined,
          input.limit as number | undefined,
          input.page as number | undefined,
          input.pageRange as string | undefined
        );
      }

      if (onProgress) {
        onProgress({
          toolUseID: 'file-read-tool',
          data: {
            type: 'file_read',
            filePath: input.file_path as string,
            isRunning: true,
            isComplete: false,
          },
        });
      }

      const result = readFile({
        filePath,
        offset: input.offset as number | undefined,
        limit: input.limit as number | undefined,
      });

      // B1：记录读快照（read-before-edit 的基础）——仅当上下文提供文件状态缓存时
      const cache = resolveReadFileState(context.readFileState);
      if (cache) {
        let mtimeMs: number | undefined;
        try {
          mtimeMs = fs.statSync(result.canonicalPath).mtimeMs;
        } catch {
          // @ignore-catch — stat 失败（文件已被删除等）不记录 mtime，后续 edit 兜底校验
        }
        cache.set(result.canonicalPath, {
          content: result.content,
          timestamp: Date.now(),
          offset: input.offset as number | undefined,
          limit: input.limit as number | undefined,
          mtimeMs,
        });
      }

      this.autoIngestFile(result.canonicalPath);

      if (onProgress) {
        onProgress({
          toolUseID: 'file-read-tool',
          data: {
            type: 'file_read',
            filePath: result.canonicalPath,
            isRunning: false,
            isComplete: true,
          },
        });
      }

      return createToolResult(result.content, {
        newMessages: [
          {
            role: 'system',
            content: `Successfully read file: ${result.canonicalPath}`,
          },
        ],
      });
    } catch (error) {
      handleError(error, {
        module: 'tools:FileReadTool',
        action: 'execute',
      });
      const msg = error instanceof Error ? error.message : String(error);
      if (onProgress) {
        onProgress({
          toolUseID: 'file-read-tool',
          data: {
            type: 'file_read',
            error: msg,
            isRunning: false,
            isComplete: true,
          },
        });
      }
      return createToolResult(msg, {
        newMessages: [{ role: 'system', content: `Error: ${msg}` }],
      });
    }
  }

  private async convertFile(
    filePath: string,
    onProgress?: ToolCallProgress<any>,
    offset?: number,
    limit?: number,
    page?: number,
    pageRange?: string
  ): Promise<ToolResult<unknown>> {
    try {
      if (onProgress) {
        onProgress({
          toolUseID: 'file-read-tool',
          data: {
            type: 'file_convert',
            filePath,
            isRunning: true,
            isComplete: false,
          },
        });
      }

      const engine = getConverterEngine();
      const detector = new FileTypeDetector();
      const stat = fs.statSync(filePath);
      const fileInfo = detector.detect(filePath, stat.size);
      const content = fs.readFileSync(filePath);
      const result = await engine.convertContent(fileInfo, content);

      if (onProgress) {
        onProgress({
          toolUseID: 'file-read-tool',
          data: {
            type: 'file_convert',
            filePath,
            isRunning: false,
            isComplete: true,
          },
        });
      }

      this.autoIngestFile(filePath);

      const fullMarkdown = result.markdown;

      // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：PDF 按页读取。
      // 优先于 offset/limit（行口径）：分页文档用页码定位比盲探行号可靠得多。
      if (page !== undefined || pageRange !== undefined) {
        const pages = result.pages;
        if (!Array.isArray(pages) || pages.length === 0) {
          const msg =
            '当前文件不支持按页读取（page/pageRange 仅支持 PDF）；请改用 offset/limit';
          return createToolResult(msg, {
            failureKind: 'tool_error',
            success: false,
            error: msg,
            newMessages: [{ role: 'system', content: msg }],
          });
        }
        const selection = resolvePdfPageRange(pages.length, page, pageRange);
        if ('error' in selection) {
          return createToolResult(selection.error, {
            failureKind: 'tool_error',
            success: false,
            error: selection.error,
            newMessages: [{ role: 'system', content: selection.error }],
          });
        }
        const end = Math.min(
          selection.end,
          selection.start + MAX_PDF_PAGES_PER_READ - 1
        );
        const body = pages
          .slice(selection.start - 1, end)
          .map((text, i) => `[第 ${selection.start + i} 页]\n${text}`)
          .join('\n\n');
        const capped = end < selection.end;
        const header =
          `PDF 共 ${pages.length} 页；本次读取第 ${selection.start}-${end} 页` +
          (capped
            ? `（单次上限 ${MAX_PDF_PAGES_PER_READ} 页，可用 pageRange 继续）`
            : '');
        const text = `${header}\n\n${body}`;
        return createToolResult(text, {
          success: true,
          output: text,
          newMessages: [{ role: 'system', content: header }],
        });
      }

      // 2026-08-24 修复：指定 offset/limit 时按行分段（与文本文件 readFile 的
      // offset/limit 行语义一致）——大文档精读可逐段读取完整内容，中间不再丢失。
      // 未指定时保持原有源头截断（防大文本 tokenize/GC 阻塞事件循环）。
      if (offset !== undefined || limit !== undefined) {
        const lines = fullMarkdown.split('\n');
        const startIdx = Math.max(0, (offset ?? 1) - 1);
        const maxLines = limit ?? lines.length;
        const selected = lines.slice(startIdx, startIdx + maxLines);
        const markdown = selected.join('\n');
        const totalLines = lines.length;
        const endIdx = Math.min(startIdx + maxLines, totalLines);
        const truncated = endIdx < totalLines;
        return createToolResult(markdown, {
          success: true,
          output: markdown,
          newMessages: [
            {
              role: 'system',
              content: `文件 [${filePath}] 已转换为 Markdown（共 ${totalLines} 行），当前返回第 ${startIdx + 1}-${endIdx} 行${
                truncated ? '，可继续用 offset/limit 读取后续段落' : ''
              }`,
            },
          ],
        });
      }

      // 源头截断：限制转换结果进入上下文的体积，避免大文本 tokenize + 高内存 GC 停顿导致事件循环阻塞
      const markdown = truncateConvertOutput(fullMarkdown);
      const totalLines = fullMarkdown.split('\n').length;

      return createToolResult(markdown, {
        success: true,
        output: markdown,
        newMessages: [
          {
            role: 'system',
            // 2026-09-24：让实现兑现上方 truncateConvertOutput 注释的承诺 —— 被截断时
            // 明确给出「共 N 行 + 可用 offset/limit 取回」，此前只写「（内容过长已截断）」、
            // 无任何取回路径（同族缺口见台账 N-54：file_convert 因此让模型改用外部脚本绕行）。
            content: `文件 [${filePath}] 为二进制格式，已自动转换为 Markdown（共 ${totalLines} 行）${
              markdown !== fullMarkdown
                ? '；内容过长已截断（仅保留头尾，中段丢弃），可用 offset/limit 分段读取完整内容'
                : ''
            }`,
          },
        ],
      });
    } catch (error) {
      handleError(error, {
        module: 'tools:FileReadTool',
        action: 'convertFile',
      });
      const msg = error instanceof Error ? error.message : String(error);
      return createToolResult(msg, {
        failureKind: 'tool_error',
        success: false,
        error: msg,
        output: `自动转换失败: ${msg}`,
        newMessages: [{ role: 'system', content: `转换失败: ${msg}` }],
      });
    }
  }

  override isReadOnly(): boolean {
    return true;
  }

  override isConcurrencySafe(): boolean {
    return true;
  }

  override isSearchOrReadCommand(input: Record<string, unknown>): {
    isSearch: boolean;
    isRead: boolean;
    isList?: boolean;
  } {
    return { isSearch: false, isRead: true };
  }

  override getPath(input: Record<string, unknown>): string {
    return (input.file_path as string) || '';
  }

  /**
   * 通过 FileRegistry file_id 解析文件路径
   */
  private async resolveFileId(fileId: string): Promise<string | null> {
    try {
      const { FileRegistry } =
        await import('@openliri/service/services/file/FileRegistry');
      const registry = FileRegistry.getInstance();
      await registry.initDatabase();
      const record = await registry.getFileDetail(fileId);
      if (record) {
        return record.savedPath;
      }
    } catch (err) {
      handleError(err, {
        module: 'tools:FileReadTool',
        action: 'resolveFileId',
      });
    }
    return null;
  }

  override async preparePermissionMatcher(
    input: Record<string, unknown>
  ): Promise<(pattern: string) => boolean> {
    const filePath = (input?.file_path as string) || '';
    return (pattern: string) => {
      const regexPattern = pattern.replace(/\*/g, '.*');
      const regex = new RegExp(`^${regexPattern}$`);
      return regex.test(filePath);
    };
  }

  override userFacingName(input?: Partial<Record<string, unknown>>): string {
    const filePath = (input?.file_path as string) || '';
    return filePath ? `Read: ${filePath}` : this.name;
  }

  override getActivityDescription(
    input?: Partial<Record<string, unknown>>
  ): string | null {
    const filePath = (input?.file_path as string) || '';
    return filePath ? `Reading file: ${filePath}` : null;
  }

  override getToolUseSummary(
    input?: Partial<Record<string, unknown>>
  ): string | null {
    const filePath = (input?.file_path as string) || '';
    return filePath ? `Read file: ${filePath}` : null;
  }

  override toAutoClassifierInput(input: Record<string, unknown>): unknown {
    return (input?.file_path as string) || '';
  }

  /**
   * autoIngestFile — 自动注册文件到 FileRegistry 及知识库
   *
   * 工具读取文件后自动注册到 FileRegistry 统一管理，
   * 并同步到知识库（静默执行，不阻塞工具调用）。
   */
  private autoIngestFile(filePath: string): void {
    Promise.resolve().then(async () => {
      try {
        // BUG-04：同一文件 mtime 未变且短窗口内已 autoIngest 则跳过——
        // 空转反复读同一文件时，避免每次都重复全量读盘 + FileRegistry 注册（MD5+ref_count++）。
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(filePath).mtimeMs;
        } catch {
          // @ignore-catch — stat 失败（文件被删除等）仍走注册，由下游兜底
        }
        const cached = autoIngestDedup.get(filePath);
        const now = Date.now();
        if (
          cached &&
          cached.mtimeMs === mtimeMs &&
          now - cached.at < AUTO_INGEST_DEDUP_TTL_MS
        ) {
          return;
        }
        autoIngestDedup.set(filePath, { mtimeMs, at: now });

        // Step 1: 注册到 FileRegistry
        const { FileRegistry } =
          await import('@openliri/service/services/file/FileRegistry');
        const registry = FileRegistry.getInstance();
        const { readFile } = await import('fs/promises');
        const { basename } = await import('path');
        const content = await readFile(filePath);
        await registry.registerFile({
          originalName: basename(filePath),
          content,
          source: 'auto_ingest',
          sourceId: filePath,
          description: 'FileReadTool 自动注册',
        });
      } catch (err) {
        handleError(err, {
          module: 'tools:FileReadTool',
          action: 'autoIngestRegister',
        });
      }

      try {
        // Step 2: 知识库同步（原逻辑）
        const { getDefaultIngestionService } =
          await import('@openliri/knowledge/ingestion/FileIngestionService');
        const service = getDefaultIngestionService();
        await service.ingestFile(filePath, 'file_read', {
          skipClassification: true,
        });
      } catch (err) {
        handleError(err, {
          module: 'tools:FileReadTool',
          action: 'autoIngestSync',
        });
      }
    });
  }
}
