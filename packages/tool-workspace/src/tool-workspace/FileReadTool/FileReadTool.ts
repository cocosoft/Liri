import { feature as buildFeature } from 'bun:bundle';
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants/toolNameConstants';
import { getNativeReadFileBridge } from '../utils/nativeRead';
import { formatMissingPathCandidateHint } from '../utils/missingPathCandidates';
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
import { imageFormatDetector } from '@openliri/infra/media/image/ImageFormatDetector';
import { imageSecurity } from '@openliri/infra/media/image/ImageSecurity';
import { persistToolResultImages } from '@openliri/infra/media/toolResultImages';
import { MAX_TOOL_RESULT_IMAGE_BYTES } from '@openliri/infra/constants/mediaLimits';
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

function readHeadBytesSync(filePath: string, bytes = 4096): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const read = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

/** 头部像二进制（含 NUL 字节；UTF-16 BOM 除外） */
function looksBinary(buffer: Buffer): boolean {
  if (buffer.length === 0) return false;
  if (buffer.length >= 2) {
    const [b0, b1] = [buffer[0], buffer[1]];
    if ((b0 === 0xff && b1 === 0xfe) || (b0 === 0xfe && b1 === 0xff)) {
      return false;
    }
  }
  return buffer.includes(0);
}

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
import {
  DocumentReadError,
  detectDocumentFormat,
  extractDocument,
  getDocumentHandler,
  legacyOfficeConvertTarget,
  type DocFormat,
} from '@openliri/infra/media/doc/documentReadService';
import { resolveOfficeKitCli } from '@openliri/infra/media/doc/officeKitAdapter';
import { checkPathAccessibility } from '@openliri/tool-base/utils/ToolUtils';

import { getLogger } from '@openliri/infra/monitoring';
import { readUtilEnv } from '@openliri/infra/utils/envAccess';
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

/**
 * 2026-12-26（根因修复，DSH 只读工具边界）：`file_read` 默认必须纯只读，
 * 不能隐式注册 FileRegistry / 摄取知识库。自动摄取仅在显式开启时执行：
 * `LIRI_FILE_READ_AUTO_INGEST=1`。
 */
export function isFileReadAutoIngestEnabled(): boolean {
  return readUtilEnv('LIRI_FILE_READ_AUTO_INGEST') === '1';
}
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
  '.ofd',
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

/** 单次按页读取的页数上限（防一次拉回整本书撑爆上下文；支持 PDF/PPTX/OFD） */
export const MAX_PAGES_PER_READ = 20;
/** @deprecated 使用 MAX_PAGES_PER_READ */
export const MAX_PDF_PAGES_PER_READ = MAX_PAGES_PER_READ;

/**
 * 图片扩展名（`file_read` 只能拿到尺寸/格式，**读不到图里的内容**）。
 *
 * `.svg` 刻意不在内：它是文本格式（XML），按文本读是有意义的。
 */
const FILE_READ_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.bmp',
  '.webp',
  '.tiff',
  '.tif',
  '.ico',
]);

/**
 * 进程内**没有文本层抽取器**的文档扩展名（按 UTF-8 读只会得到乱码）：
 * WPS 自有二进制（`.wps/.et/.dps`）、旧版 OLE Office（`.doc/.ppt`）。
 * `.ofd` 已由 infra `OfdExtractor` 支持（2026-12-18 T-03），不再列入。
 */
const FILE_READ_NO_TEXT_LAYER_EXTENSIONS: ReadonlySet<string> = new Set([
  '.wps',
  '.et',
  '.dps',
  '.doc',
  '.ppt',
]);

export type FileReadChannel = 'image' | 'no-text-layer';

/** 可直接作为工具结果图片块返回的格式（与 T-11 B1 工具结果图片支持集一致） */
const FILE_READ_TOOL_RESULT_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

/** 工具结果图片块支持的扩展名（其余图片格式需先转换） */
const FILE_READ_SUPPORTED_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
]);

/**
 * P2-5（2026-12-19，参考 DSH `read-image.ts` 的错误分型）：图片文件未能作为图片块
 * 返回时给出**精确原因**（格式不支持 / 扩展名与实际内容不符 / 内容损坏），而不是
 * 让模型拿到笼统提示反复猜。
 */
function buildUnreadableImageHint(filePath: string, ext: string): string {
  const quoted = JSON.stringify(filePath);
  let reason: string;
  if (!FILE_READ_SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
    reason =
      `扩展名 ${ext} 不在工具结果图片支持集（PNG/JPEG/WebP/GIF）内；` +
      '请先转换为受支持格式后再用 file_read 读取';
  } else {
    let detectedFormat: string | null = null;
    try {
      const head = readHeadBytesSync(filePath, 16);
      const format = imageFormatDetector.detectFormat(head);
      detectedFormat = format?.format ?? null;
    } catch {
      // @ignore-catch — 头部读取失败按“内容不可识别”诊断（下面统一提示）
      detectedFormat = null;
    }
    reason = detectedFormat
      ? `扩展名声明为 ${ext}，但文件内容实际是 ${detectedFormat.toUpperCase()}（不受工具结果图片支持）；请转换为 PNG/JPEG/WebP/GIF 后重试`
      : '文件内容不是可识别的 PNG/JPEG/WebP/GIF 图片（可能已损坏、被截断或不是图片）；请确认源文件，或转换为受支持格式后重试';
  }
  return (
    `无法将图片 ${filePath} 作为图片块返回：${reason}。\n` +
    '下一步（可照抄）:\n' +
    `- 识别图里的文字: image_analysis(action="ocr", inputPath=${quoted})\n` +
    `- 理解图像内容: image_analysis(action="vision", inputPath=${quoted})\n` +
    `- 查看实际格式/元数据: media_info(filePath=${quoted})`
  );
}

/**
 * 2026-12-19（参考 DSH `tool-fs/read-image.ts`）：按**魔数**识别图片（不依赖扩展名，
 * 支持无扩展名图片）；只接受工具结果图片支持集 PNG/JPEG/WebP/GIF。
 */
function detectSupportedImageMagic(filePath: string): string | null {
  try {
    const head = readHeadBytesSync(filePath, 16);
    const detected = imageFormatDetector.detectFormat(head);
    if (
      !detected ||
      !FILE_READ_TOOL_RESULT_IMAGE_MIMES.has(detected.mimeType)
    ) {
      return null;
    }
    return detected.mimeType;
  } catch {
    // @ignore-catch — 不可读/文件缺失 ⇒ 按非图片处理，交给既有通道
    return null;
  }
}

/**
 * 2026-12-19（参考 DSH `tool-fs/read-image.ts`）：`file_read` 读图片时不再只返回
 * "读不了图片内容" 的纠偏提示，而是把图片复制到受管工具结果媒体目录并作为
 * `images` 随工具结果返回（T-11 B1/B2 已具备协议侧直连能力）。
 *
 * - 读取权限：先过 `ReadProtectionService`（凭据/敏感路径仍拒绝，且不再引导去
 *   `image_analysis` 绕过）；
 * - 大小闸：超过工具结果图片字节上限直接给出可行动错误（参考 DSH 的 image-too-large 拒绝）；
 * - 持久化：走 `persistToolResultImages`（源路径校验由本处读取权限闸负责）；
 * - 不支持图片输入/协议时，B1 请求层会自动剥离图片并保留文本里的可照抄提示。
 */
async function tryReadImageAsToolResult(
  filePath: string,
  sessionId: string | undefined,
  mimeType: string
): Promise<ToolResult<unknown> | null> {
  const accessCheck = getReadProtectionService().checkReadAccess(filePath);
  if (!accessCheck.allowed) {
    const msg = accessCheck.reason || `读取被阻止: ${filePath}`;
    return createToolResult(msg, {
      failureKind: 'permission_denied',
      success: false,
      error: msg,
      newMessages: [{ role: 'system', content: msg }],
    });
  }

  const stat = fs.statSync(filePath);
  if (stat.size <= 0 || stat.size > MAX_TOOL_RESULT_IMAGE_BYTES) {
    const msg =
      `图片文件 ${filePath} 大小为 ${stat.size} 字节，超过工具结果图片上限 ` +
      `${MAX_TOOL_RESULT_IMAGE_BYTES} 字节或为空；请先缩小/转换后再读，不要直接重试。`;
    return createToolResult(msg, {
      failureKind: 'tool_error',
      success: false,
      error: msg,
      newMessages: [{ role: 'system', content: msg }],
    });
  }

  // 2026-12-19（参考 DSH `read_image` 的尺寸/像素闸）：超过尺寸或总像素上限的图
  // 进入工具结果后会随每条历史消息重放，并在模型/协议侧被拒 ⇒ 读取前就拦截并给
  // 可行动提示（复用既有 ImageSecurity，不另立阈值）。
  const security = imageSecurity.checkFile(filePath);
  if (!security.safe) {
    const failed = security.checks
      .filter((check) => !check.passed)
      .map((check) => `${check.name}: ${check.detail ?? '未通过'}`)
      .join('; ');
    const msg =
      `图片未通过安全检查（${failed}）；请先缩小/转换为受支持的 PNG/JPEG/WebP/GIF ` +
      '（满足上述尺寸/像素/格式限制）后再读，不要直接重试。';
    return createToolResult(msg, {
      failureKind: 'tool_error',
      success: false,
      error: msg,
      newMessages: [{ role: 'system', content: msg }],
    });
  }

  const dims = imageFormatDetector.detectDimensions(filePath);
  const persisted = await persistToolResultImages(
    [
      {
        path: filePath,
        mimeType,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
      },
    ],
    { sessionId, allowExternalSource: true }
  );
  const image = persisted.images[0];
  if (!image) return null;

  const dimText =
    image.width && image.height ? `，${image.width}x${image.height}` : '';
  const msg =
    `已读取图片：${filePath}（${image.mimeType}${dimText}）。` +
    `如当前模型不支持图片输入，可用 image_analysis(inputPath=${JSON.stringify(image.path)}, action="vision") 查看图片。`;
  return createToolResult(msg, {
    images: [image],
    metadata: {
      imagePath: image.path,
      sourcePath: filePath,
      mimeType: image.mimeType,
      ...(image.width && image.height
        ? { width: image.width, height: image.height }
        : {}),
    },
    newMessages: [
      { role: 'system', content: `Successfully read image: ${filePath}` },
    ],
  });
}

/**
 * 2026-12-13（方案 §8 第 7 步）：为 `file_read` **读不了**的类型给出可照抄的替代通道。
 *
 * 返回 `null` = 走既有路径（纯文本 / 可自动转换的二进制）。提示里的调用必须能直接执行
 * （INV-EC-A4）：工具名与参数名都照抄自各自工具的真实声明。
 */
export function resolveFileReadChannelHint(
  ext: string,
  filePath: string
): { channel: FileReadChannel; message: string } | null {
  const quoted = JSON.stringify(filePath);

  if (FILE_READ_IMAGE_EXTENSIONS.has(ext)) {
    return {
      channel: 'image',
      message:
        'file_read 未能把该图片作为图片块返回（仅支持可正常读取的 PNG/JPEG/WebP/GIF；' +
        '其它格式、文件损坏、超限或读取权限受限时会回落到本提示）。\n' +
        '下一步（可照抄）:\n' +
        `- 识别图里的文字: image_analysis(action="ocr", inputPath=${quoted})\n` +
        `- 理解图像内容: image_analysis(action="vision", inputPath=${quoted})\n` +
        `- 只看元数据: media_info(filePath=${quoted})`,
    };
  }

  if (FILE_READ_NO_TEXT_LAYER_EXTENSIONS.has(ext)) {
    // 旧格式（.doc/.ppt）：LibreOffice Kit 可用时可经转换后抽取，不再拦截
    if (
      legacyOfficeConvertTarget(ext) !== null &&
      resolveOfficeKitCli() !== null
    ) {
      return null;
    }
    return {
      channel: 'no-text-layer',
      message:
        `file_read 不支持 ${ext}：进程内没有该格式的文本层抽取器，按文本读只会得到乱码。\n` +
        '下一步（可照抄）:\n' +
        `- 先概览（格式/页数/文本覆盖/建议通道）: doc_inspect(filePath=${quoted})\n` +
        `- 能转换时: file_convert(file_path=${quoted}, target_format="md")\n` +
        '- 也可用 Office / WPS 另存为 docx 后再用 file_read；安装并配置 LibreOffice Kit 后可直接重试 file_read',
    };
  }

  return null;
}

/**
 * 2026-12-13（方案 §8 第 7 步）：自动转换**结果为空**时的纠偏（扫描件 / 纯图片版式）。
 *
 * 「转换成功但正文为空」此前会被当成"读到了空文件"，模型据此误判文档无内容；
 * 这里如实说明并给出下一步（PDF 可逐页渲染后 OCR，其它格式进程内无渲染器）。
 */
export function emptyConversionHint(ext: string, filePath: string): string {
  const quoted = JSON.stringify(filePath);
  const lines = [
    `${ext} 转换结果为空：该文档没有可用文本层（扫描件 / 纯图片版式）。`,
    '下一步（可照抄）:',
    `- 先概览并拿到需识别页: doc_inspect(filePath=${quoted})`,
  ];
  if (ext === '.pdf') {
    lines.push(
      `- 渲染页面直接看图（不依赖本机 OCR）: document_render(file_path=${quoted}, attachToContext=true)`,
      `- 逐页识别（本机 OCR，不外传）: media_pdf_extract(input=${quoted}, mode="auto")`,
      `- 云端视觉（需显式允许外传）: media_pdf_extract(input=${quoted}, mode="vision", allowCloudUpload=true)`
    );
  }
  return lines.join('\n');
}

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
    return { error: '文档未解析出任何页面，无法按页读取' };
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
      error: `页码越界：请求第 ${start}-${end} 页，但文档共 ${totalPages} 页`,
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
      description: '页码（1-based；支持 PDF/PPTX/OFD，与 pageRange 二选一）',
      required: false,
    },
    {
      name: 'pageRange',
      type: 'string',
      description:
        '页码范围，如 "3" / "3-5" / "5-"（到末页）/ "-3"（从第 1 页）；支持 PDF/PPTX/OFD，优先于 page',
      required: false,
    },
  ];

  // 2026-12-06：模型训练语料里常见 `read_file`（非本仓注册名）⇒ 作为别名解析到 file_read，
  // 避免 `Tool read_file not found` 白烧一轮（真机 `session_mwpj4amge75a67ec4f`）。
  override aliases = ['read', 'cat', 'read_file', 'read_image', 'view_image'];
  override searchHint =
    'Read content from a file; PNG/JPEG/WebP/GIF images are returned as image blocks for vision models; PDF/Office/binary is converted to Markdown; page/pageRange pagination for PDF/PPTX/OFD';
  // D-14（2026-12-18）：此前为 Infinity ⇒ 超长读取永不触发统一 spill，单条 200K 字符直接进上下文。
  // 改为有限上限：超限由 ToolResultPersister 落盘 + 8K 预览 + file_read 取回指引兜住。
  override maxResultSizeChars = 50_000;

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
        const candidateHint = !fs.existsSync(filePath)
          ? formatMissingPathCandidateHint(filePath, baseDir)
          : null;
        return createToolResult(
          msg +
            hint +
            globHint +
            (candidateHint ? `\n建议: ${candidateHint}` : ''),
          {
            // INV-EC-O2（2026-11-30）：不存在是**事实性回答**，不置 isError（避免模型按 TE08
            // 把"路径猜错"当"工具故障"而停机）；但必须结构化归因，供审计/统计区分两者。
            failureKind: 'not_found',
            newMessages: [{ role: 'system', content: `路径不可访问: ${msg}` }],
          }
        );
      }

      const ext = path.extname(filePath).toLowerCase();

      // 2026-12-19：按魔数识别图片并直接读成工具结果图片块（参考 DSH read_image，
      // 支持无扩展名图片）；不支持的图片格式仍回落到下方通道纠偏提示。
      const detectedImageMime = detectSupportedImageMagic(filePath);
      if (detectedImageMime) {
        const imageResult = await tryReadImageAsToolResult(
          filePath,
          context.sessionId,
          detectedImageMime
        );
        if (imageResult) return imageResult;
      }

      // 2026-12-19（P2-5）：图片扩展名但魔数嗅探未识别为受支持图片 ⇒ 精确诊断
      // （格式不支持 / 扩展名与实际内容不符 / 内容损坏），给出可照抄下一步。
      if (FILE_READ_IMAGE_EXTENSIONS.has(ext)) {
        const msg = buildUnreadableImageHint(filePath, ext);
        return createToolResult(msg, {
          failureKind: 'tool_error',
          success: false,
          error: msg,
          metadata: {
            hint:
              '该图片无法作为图片块返回（原因见正文）；请按提示改用 image_analysis/media_info，' +
              '不要用脚本自行解析。',
          },
          newMessages: [{ role: 'system', content: msg }],
        });
      }

      // 2026-12-13（方案 §8 第 7 步）：图片 / 无文本层格式**先纠偏**——直接失败并给出
      // 可照抄的下一次调用，而不是让模型拿到"元数据"或乱码后自己猜（真机走 bash+python 的根因）。
      const channelHint = resolveFileReadChannelHint(ext, filePath);
      if (channelHint) {
        return createToolResult(channelHint.message, {
          failureKind: 'tool_error',
          success: false,
          error: channelHint.message,
          newMessages: [{ role: 'system', content: channelHint.message }],
        });
      }

      // 2026-12-18（T-03 / D-12）：按**内容**检测格式（魔数 + zip 条目 + 扩展名兜底），
      // 与 `doc_inspect` 同源（documentReadService）；改名/无扩展名的文档也能走对抽取器。
      const detected = await detectDocumentFormat(filePath);
      const handler = getDocumentHandler(detected.format);
      const isLegacyOffice =
        handler === null && legacyOfficeConvertTarget(filePath) !== null;
      const isDocumentFormat = handler !== null || isLegacyOffice;

      // 2026-12-18（T-09）：未识别为文档格式的二进制文件不按 UTF-8 读成乱码，
      // 给出结构化出口（与 DocumentReadError 同口径的可行动提示）。
      if (
        !isDocumentFormat &&
        !FILE_READ_BINARY_EXTENSIONS.has(ext) &&
        looksBinary(readHeadBytesSync(filePath))
      ) {
        const msg =
          `不支持按文本读取该文件：内容为二进制且未识别为可抽取的文档格式（扩展名 ${ext || '无'}）。` +
          '请确认文件类型；若是文档/图片请先 doc_inspect，若已损坏请重新导出后再读。';
        return createToolResult(msg, {
          failureKind: 'tool_error',
          success: false,
          error: msg,
          metadata: {
            hint: '当前无法读取该二进制文件（未识别格式）。请如实告知用户，不要改用脚本自行解析。',
          },
          newMessages: [{ role: 'system', content: msg }],
        });
      }

      // page/pageRange 仅对支持分页的文档（PDF/PPTX/OFD）有意义；文本文件请用 offset/limit。
      if (
        (input.page !== undefined || input.pageRange !== undefined) &&
        !handler?.capabilities.pages
      ) {
        const msg =
          'page/pageRange 仅支持支持分页的文档格式（PDF/PPTX/OFD）；文本文件请改用 offset/limit 按行读取';
        return createToolResult(msg, {
          failureKind: 'tool_error',
          success: false,
          error: msg,
          newMessages: [{ role: 'system', content: msg }],
        });
      }

      if (isDocumentFormat || FILE_READ_BINARY_EXTENSIONS.has(ext)) {
        // 2026-08-24 修复：二进制转换路径透传 offset/limit——
        // 大文档（如 18 万字符 docx）可按行分段读取全文，不再被 30K 截断只读头尾
        return this.convertFile(
          filePath,
          onProgress,
          input.offset as number | undefined,
          input.limit as number | undefined,
          input.page as number | undefined,
          input.pageRange as string | undefined,
          isDocumentFormat ? detected.format : undefined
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

      // 2026-12-18（T-03 / D-08）：续读提示必须进入模型可见载荷（`data`），
      // 不能只写在 `newMessages`（chat 侧模型消息只读 `data`/`error`）。
      const endLine = result.offset + result.lineCount - 1;
      const continuationHint =
        result.truncated || result.lineCount < result.totalLines
          ? `\n\n———\n[file_read] 共 ${result.totalLines} 行，本次返回第 ${result.offset}-${endLine} 行；` +
            `可继续用 offset=${endLine + 1}&limit=... 读取后续内容。`
          : '';
      return createToolResult(result.content + continuationHint, {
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
    pageRange?: string,
    detectedFormat?: DocFormat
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

      const format =
        detectedFormat ?? (await detectDocumentFormat(filePath)).format;
      const handler = getDocumentHandler(format);
      const isLegacyOffice =
        handler === null && legacyOfficeConvertTarget(filePath) !== null;

      let fullMarkdown: string;
      let extractedPages: string[] | undefined;
      let extractedNotes: string[] | undefined;

      if (handler || isLegacyOffice) {
        // 2026-12-18（T-03 / D-03）：文档格式统一走 infra 文档读取服务（与 doc_inspect 同源）；
        // 旧格式由 extractDocument 内部经 LibreOffice Kit 转换后抽取。
        const extracted = await extractDocument(
          filePath,
          isLegacyOffice ? {} : { format }
        );
        fullMarkdown = extracted.markdown ?? extracted.text;
        extractedPages = extracted.pagesText;
        extractedNotes = extracted.notes;
      } else {
        // T6：通用转换器属于 office 能力；DROP_OFFICE 构建按需降级报错，不静态拖入 tool-office。
        const officeModule = buildFeature('DROP_OFFICE')
          ? null
          : await import('@openliri/tool-office');
        if (!officeModule) {
          const readExt = path.extname(filePath).toLowerCase();
          const msg = `当前构建不包含文档转换引擎，无法读取 ${readExt || '该文件'}；请改用支持的能力包或文本通道。`;
          return createToolResult(msg, {
            failureKind: 'tool_error',
            success: false,
            error: msg,
          });
        }
        const engine = officeModule.getConverterEngine();
        const detector = new officeModule.FileTypeDetector();
        const stat = fs.statSync(filePath);
        const fileInfo = detector.detect(filePath, stat.size);
        const content = fs.readFileSync(filePath);
        const result = await engine.convertContent(fileInfo, content);
        fullMarkdown = result.markdown;
        extractedPages = result.pages;
      }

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

      const ext = path.extname(filePath).toLowerCase();

      // 2026-12-14（真机 `session_mxmvk5wz36185d0a62`）：docx 曾因转换器缺 mammoth 报
      // 「转换失败」，模型据此把"写 python/zipfile 解析"固化成后续路径（并触发串行审批）。
      // 成功时**显式声明正文已直出**，避免它在同一会话里继续沿用脚本绕行。
      // 2026-12-18（T-03）：推广到全部进程内直出的文档格式（docx/xlsx/pptx/ofd）。
      //
      // 必须随**载荷**（`data`）返回：chat 侧模型消息只取 `data`/`error`
      //（见 `ToolExecutor.processResult`），`newMessages` 不进入模型上下文。
      const directTextNote =
        format === 'docx' ||
        format === 'xlsx' ||
        format === 'pptx' ||
        format === 'ofd'
          ? `\n\n———\n[file_read] 正文已直出（${format} → Markdown${
              format === 'pptx' ? '，含演讲者备注' : ''
            }），无需再写 python / zipfile / 解析脚本。`
          : '';

      // 2026-12-13（方案 §8 第 7 步）：「转换成功但正文为空」= 扫描件 / 纯图片版式。
      // 不能当成"文件是空的"回答（模型会据此认为文档无内容，再退回 bash+python）。
      if (
        page === undefined &&
        pageRange === undefined &&
        fullMarkdown.trim().length === 0
      ) {
        const msg = emptyConversionHint(ext, filePath);
        return createToolResult(msg, {
          failureKind: 'tool_error',
          success: false,
          error: msg,
          output: msg,
          newMessages: [{ role: 'system', content: msg }],
        });
      }

      // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：分页文档按页读取（PDF/PPTX/OFD）。
      // 优先于 offset/limit（行口径）：分页文档用页码定位比盲探行号可靠得多。
      if (page !== undefined || pageRange !== undefined) {
        const pages = extractedPages;
        if (!Array.isArray(pages) || pages.length === 0) {
          const msg =
            '当前文件不支持按页读取（page/pageRange 支持 PDF/PPTX/OFD）；请改用 offset/limit';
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
          selection.start + MAX_PAGES_PER_READ - 1
        );
        const bodyParts: string[] = [];
        for (let i = selection.start - 1; i < end; i++) {
          bodyParts.push(`[第 ${i + 1} 页]\n${pages[i]}`);
          const note = extractedNotes?.[i]?.trim();
          if (note) bodyParts.push(`[第 ${i + 1} 页备注]\n${note}`);
        }
        const body = bodyParts.join('\n\n');
        const capped = end < selection.end;
        const formatLabel =
          format === 'pdf'
            ? 'PDF'
            : format === 'pptx'
              ? 'PPTX'
              : format === 'ofd'
                ? 'OFD'
                : '文档';
        const header =
          `${formatLabel} 共 ${pages.length} 页；本次读取第 ${selection.start}-${end} 页` +
          (capped
            ? `（单次上限 ${MAX_PAGES_PER_READ} 页，可用 pageRange 继续）`
            : end < pages.length
              ? `，可用 pageRange 继续读取其余页`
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
        // 分段读取不加直出提示：首读（无 offset/limit）已经声明过一次，逐段重复只会污染正文
        const totalLines = lines.length;
        const endIdx = Math.min(startIdx + maxLines, totalLines);
        const truncated = endIdx < totalLines;
        // 2026-12-18（T-03 / D-08）：续读提示进入模型可见载荷（data）
        const footer =
          `\n\n———\n[file_read] 共 ${totalLines} 行，本次返回第 ${startIdx + 1}-${endIdx} 行` +
          (truncated
            ? `；可继续用 offset=${endIdx + 1}&limit=${limit ?? maxLines} 读取后续段落`
            : '');
        const markdown = selected.join('\n') + footer;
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
      const truncatedMarkdown = truncateConvertOutput(fullMarkdown);
      const isTruncated = truncatedMarkdown !== fullMarkdown;
      const totalLines = fullMarkdown.split('\n').length;
      // 2026-12-13（方案 §8 第 7 步）：PDF 转 Markdown 只给扁平文本（无逐页结构/表格，
      // 扫描页为空）⇒ 成功时补一句**可照抄**的深处理入口，避免模型另写脚本。
      const pdfDeepHint =
        format === 'pdf'
          ? `需要逐页结构/表格或识别扫描页时: media_pdf_extract(input=${JSON.stringify(filePath)}, mode="auto")（先 doc_inspect 可看哪些页需要识别）`
          : '';
      const footers: string[] = [];
      if (isTruncated) {
        footers.push(
          `共 ${totalLines} 行；内容过长已截断（仅保留头尾，中段丢弃），可用 offset=1&limit=... 分段读取完整内容`
        );
      }
      if (pdfDeepHint) footers.push(pdfDeepHint);
      const visibleFooter =
        footers.length > 0 ? `\n\n———\n[file_read] ${footers.join('；')}` : '';
      const markdown = truncatedMarkdown + directTextNote + visibleFooter;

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
              isTruncated
                ? '；内容过长已截断（仅保留头尾，中段丢弃），可用 offset/limit 分段读取完整内容'
                : ''
            }${pdfDeepHint ? `；${pdfDeepHint}` : ''}`,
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
        metadata: { hint: this.buildReadFailureHint(error, msg) },
        newMessages: [{ role: 'system', content: `转换失败: ${msg}` }],
      });
    }
  }

  /** 读取失败的可行动提示（2026-12-18，T-03/T-06：不引导 `npm install`，不阻止模型切换通道） */
  private buildReadFailureHint(error: unknown, msg: string): string {
    if (error instanceof DocumentReadError) {
      switch (error.code) {
        case 'DOC_UNSUPPORTED_FORMAT':
        case 'DOC_MISSING_DEPENDENCY':
          return `当前无法读取该文件（${msg}）。请如实告知用户该格式/读取器不可用；不要改用脚本自行解析该格式。`;
        case 'DOC_ENCRYPTED':
          return `${msg}。请告知用户去除密码/保护后重试。`;
        case 'DOC_TOO_LARGE':
          return `${msg}。请告知用户文件过大，或改用其他方式拆分后再读。`;
        case 'DOC_CORRUPT':
          return `文件内容损坏或不是有效的文档（${msg}）。请确认文件本身；不要改用脚本自行解析。`;
      }
    }
    return '请基于此错误调整后续方案。';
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
    if (!isFileReadAutoIngestEnabled()) return;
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
