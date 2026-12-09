/**
 * GrepTool - 代码搜索工具
 */
import * as fs from 'fs';
import * as path from 'path';
import { handleError } from '@openliri/infra/error';
import { yieldToEventLoop } from '@openliri/infra/utils/eventLoop';

import { getLogger } from '@openliri/infra/monitoring';
// 2026-09-22 归一化（CS01）：跳过清单纯量迁至 `tools/utils/searchSkipDirs`，
// 与 glob 共用同一事实来源（原为本文件私有常量，glob 侧无任何跳过逻辑）。
import { getSkipDirsForRoot } from '@openliri/tool-base/utils/searchSkipDirs';
import { getNativeReadFileBridge } from '../utils/nativeRead';
const logger = getLogger('tools:GrepTool:grep');

/**
 * U-03a（2026-10-17）：不可读目录聚合上报。
 *
 * `EACCES/EPERM/EBUSY/ENOENT` 属遍历用户目录/系统目录时的预期噪音；逐目录
 * `handleError` 会刷屏。此处按 30s 窗口聚合成一条 warn；其它错误仍走统一错误链。
 */
const GREP_SKIPPED_DIR_LOG_INTERVAL_MS = 30_000;
let skippedDirCount = 0;
let skippedDirLastLogAt = 0;

/**
 * 单条匹配行保留的最大字符数（2026-10-31，上下文溢出预防第三步）。
 *
 * 压缩成单行的文件（minified JS / 单行 JSON）被 grep 命中时，**一行**就可能是数 MB
 * （≈上百万 tokens）—— 与 `file_read` 的超长单行同族，单条结果即可把请求推过模型窗口
 * （同日 155 次上下文溢出 400、请求达 1.79M tokens）。超限行截断并标注原始长度，
 * 引导改用更精确的 pattern 或 `file_read` 分段查看。
 */
const MAX_MATCH_LINE_CHARS = 2_000;
/** 截断窗口内**匹配点之前**保留的字符数（其余留给命中后的上下文） */
const MATCH_LINE_LEAD_CHARS = 500;

/**
 * 超长匹配行裁剪：以**命中位置**为中心取窗口（不是简单截头），保证模型能看到真正命中的那段。
 */
function clipMatchLine(line: string, matchIndex: number): string {
  if (line.length <= MAX_MATCH_LINE_CHARS) return line;
  const start = Math.max(
    0,
    Math.min(
      matchIndex - MATCH_LINE_LEAD_CHARS,
      line.length - MAX_MATCH_LINE_CHARS
    )
  );
  const window = line.slice(start, start + MAX_MATCH_LINE_CHARS);
  const prefix = start > 0 ? `…（前 ${start} 字符已省略）` : '';
  const omittedTail = line.length - (start + MAX_MATCH_LINE_CHARS);
  const suffix =
    omittedTail > 0
      ? `…（本行共 ${line.length} 字符，已截断；请用更精确的 pattern 或 file_read 分段查看）`
      : '';
  return prefix + window + suffix;
}

function noteSkippedDir(dir: string, err: unknown): void {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (
    code !== 'EACCES' &&
    code !== 'EPERM' &&
    code !== 'EBUSY' &&
    code !== 'ENOENT'
  ) {
    handleError(err, { module: 'tools:grep', action: 'readdir' });
    return;
  }
  skippedDirCount++;
  const now = Date.now();
  if (now - skippedDirLastLogAt < GREP_SKIPPED_DIR_LOG_INTERVAL_MS) return;
  skippedDirLastLogAt = now;
  logger.warn('[readdir] 目录不可读，跳过（窗口聚合）', {
    skippedInWindow: skippedDirCount,
    lastDir: dir,
    code,
  });
  skippedDirCount = 0;
}

// 懒初始化 Rust 原生模块，用于自动检测文件编码
let nativeReadFile: ((filePath: string) => string) | null = null;

function lazyInitNativeRead() {
  if (nativeReadFile === undefined) {
    try {
      const native = getNativeReadFileBridge();
      if (native && typeof native.readFileWithEncoding === 'function') {
        nativeReadFile = (filePath) => {
          const result = native.readFileWithEncoding(filePath);
          if (result.encoding === 'error') {
            throw new Error(result.error || '编码检测失败');
          }
          return result.content;
        };
      } else {
        nativeReadFile = null;
      }
    } catch (err) {
      handleError(err, {
        module: 'tools:grep',
        action: 'initNativeReadFile',
      });
      nativeReadFile = null;
    }
  }
  return nativeReadFile;
}

export type GrepOutputMode = 'content' | 'files_with_matches' | 'count';

export interface GrepOptions {
  pattern: string;
  searchPath?: string;
  include?: string;
  outputMode?: GrepOutputMode;
  contextBefore?: number;
  contextAfter?: number;
  contextAround?: number;
  showLineNumbers?: boolean;
  caseInsensitive?: boolean;
  type?: string;
  headLimit?: number;
  offset?: number;
  multiline?: boolean;
}

/** 遍历规模统计（#5 耗时构成分解，2026-09-24）——**只计数**，不参与任何判定 */
export interface GrepStats {
  /** 遍历到的目录条目数（已排除 VCS / 点目录 / SKIP_DIRS） */
  entries: number;
  /** 实际进入内容匹配的文件数（调用 `searchFile` 的次数） */
  files: number;
  /**
   * 因**体积超上限**被跳过的文件数（2026-10-27，FIX-1）。
   *
   * 为什么必须暴露：原实现 `>1MiB 直接 return`，`files` 却已 +1 ⇒ 表现为
   * "看过这个文件但 0 命中"（真机实测 `session_mvq91mtme1e76c5808`：
   * `events.jsonl` 6.84 MB 被跳过，grep 返回 `{matchCount:0, files:1, durationMs:0}`，
   * 而 Select-String 在同文件命中 627 次）。静默跳过 = 把"没搜"伪装成"没命中"，
   * 违反 CS06；故计数上报，由调用方在输出里明示。
   */
  skippedLargeFiles?: number;
}

export interface GrepResult {
  matches: string[];
  matchCount: number;
  fileCount: number;
  truncated: boolean;
  durationMs: number;
  /** 正则非法时降级原因（无非法则为 undefined）。用于让调用方把问题反馈给 agent 自纠。 */
  invalidRegex?: string;
  /**
   * 遍历规模（#5）：用于把"慢"分解为「遍历范围大」还是「单文件读取慢」。
   * 仅异步路径（`grepAsync`）产出；同步 `grep()` 未插桩 ⇒ 缺省。
   */
  stats?: GrepStats;
}

const VCS_DIRS = new Set(['.git', '.svn', '.hg', '.bzr']);
const MAX_RESULTS = 500;

/**
 * 单文件文本扫描体积上限（2026-10-27，FIX-1）。
 *
 * 原值 1 MiB：会把会话日志（`events.jsonl` 6.8 MB / `messages.jsonl` 4.9 MB）与多数
 * 构建产物直接跳过且**不告知** ⇒ 模型把"没搜"当"没命中"继续换关键词（长程任务实测）。
 * 提到 16 MiB 覆盖常见日志；仍超限的文件按 `skippedLargeFiles` 计数并在输出中明示。
 */
const MAX_TEXT_FILE_BYTES = 16 * 1024 * 1024;

/**
 * 构建产物 / 备份 / 缓存目录的跳过清单已迁至 {@link SKIP_DIRS}
 * （`tools/utils/searchSkipDirs.ts`，与 glob 共用）——见该文件注释。
 */

/**
 * 构建 grep 正则。
 *
 * BUG-01/02 修复：AI/用户传入的正则编译失败属「输入层业务问题」，不是系统错误——
 * 不应走 handleError（那会落成 UNHANDLED_ERROR 系统错误记录，也掩盖了「正则写错」这一事实）。
 * 此处改为 warn 级记录 + 字面量降级，并返回 invalidRegex 供上层把问题反馈给调用方自纠，
 * 避免静默转义得到「未找到」的误导性空结果。
 */
function compileGrepRegex(
  pattern: string,
  multiline: boolean | undefined
): { regex: RegExp; invalidRegex?: string } {
  const flags = multiline ? 'gims' : 'gim';
  try {
    return { regex: new RegExp(pattern, flags) };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warn('[buildRegex] 正则非法，按字面量降级搜索', {
      pattern,
      reason,
    });
    return {
      regex: new RegExp(escapeRegex(pattern), 'gim'),
      invalidRegex: reason,
    };
  }
}

/**
 * 在指定目录中搜索匹配正则表达式的文件内容。
 * * @param options - 搜索配置选项
 * @param options.searchPath - 要搜索的根目录路径，默认为当前工作目录；若为文件路径则自动降级为单文件搜索
 * @param options.pattern - 用于匹配的正则表达式模式字符串
 * @param options.multiline - 是否启用多行匹配模式
 * @param options.outputMode - 输出模式：'files_with_matches'（仅文件名）、'count'（文件名及匹配数）、'content'（匹配的具体内容行）
 * @param options.headLimit - 最大返回结果行数限制，默认为 200
 * @param options.offset - 内容模式下的起始偏移量，用于跳过前面的匹配项
 * @returns 包含匹配结果、统计信息及执行耗时的对象
 */
export function grep(options: GrepOptions): GrepResult {
  const startTime = Date.now();
  const searchPath = options.searchPath || process.cwd();
  const outputMode = options.outputMode || 'files_with_matches';
  const headLimit = options.headLimit ?? 200;

  let regex: RegExp;
  let invalidRegex: string | undefined;
  // 构建正则：非法时 warn 级降级并标记，供上层反馈给调用方自纠（BUG-01/02）
  const compiled = compileGrepRegex(options.pattern, options.multiline);
  regex = compiled.regex;
  invalidRegex = compiled.invalidRegex;

  const fileMatches: Map<string, string[]> = new Map();
  let totalMatches = 0;

  // #5（2026-09-24）：遍历规模计数（只观测）
  const stats: GrepStats = { entries: 0, files: 0 };

  // 判断 searchPath 是文件还是目录，自动降级为单文件搜索
  try {
    const stat = fs.statSync(searchPath);
    if (stat.isFile()) {
      // 单文件搜索：直接搜索该文件，跳过 include/type 过滤
      stats.files++;
      searchFile(searchPath, regex, options, fileMatches, MAX_RESULTS, stats);
    } else {
      searchDir(
        searchPath,
        regex,
        options,
        fileMatches,
        MAX_RESULTS,
        stats,
        getSkipDirsForRoot(searchPath)
      );
    }
  } catch (err) {
    handleError(err, {
      module: 'tools:grep',
      action: 'statSearchPath',
    });
  }

  let outputLines: string[] = [];
  const matchedFiles = [...fileMatches.keys()];

  // 计算总的匹配次数
  for (const file of fileMatches.keys()) {
    totalMatches += fileMatches.get(file)!.length;
  }

  // 根据指定的输出模式格式化结果
  switch (outputMode) {
    case 'files_with_matches':
      outputLines = matchedFiles.map((f) => path.relative(searchPath, f));
      break;
    case 'count':
      for (const file of matchedFiles) {
        outputLines.push(
          `${path.relative(searchPath, file)}: ${fileMatches.get(file)!.length}`
        );
      }
      break;
    case 'content':
      for (const file of matchedFiles) {
        for (const line of fileMatches.get(file)!) {
          if (outputLines.length >= headLimit) break;
          if (options.offset && outputLines.length < options.offset) continue;
          outputLines.push(line);
        }
      }
      break;
  }

  // 确保最终输出不超过设定的行数限制
  if (outputLines.length > headLimit) {
    outputLines = outputLines.slice(0, headLimit);
  }

  return {
    matches: outputLines,
    matchCount: totalMatches,
    fileCount: matchedFiles.length,
    truncated: outputLines.length >= headLimit || totalMatches >= MAX_RESULTS,
    durationMs: Date.now() - startTime,
    invalidRegex,
    stats,
  };
}

/**
 * 协作式异步搜索（与 grep() 结果语义完全一致）。
 *
 * 根因修复（2026-08-31）：grep() 为纯同步递归（readdirSync/statSync/readFileSync），
 * 对大型目录（如项目根，6.5 万+ 文件）全量扫描时同步阻塞事件循环数分钟——
 * SSE 心跳/HTTP 请求全停，前端 60s/120s 无数据误判"流式响应超时"。
 * 本版本每处理 GREP_YIELD_BATCH_SIZE 个条目让出一次事件循环（对齐 TokenEstimator
 * yieldToEventLoop 协作式策略），扫描期间心跳保持，不再误判。
 */
const GREP_YIELD_BATCH_SIZE = 50;

export async function grepAsync(options: GrepOptions): Promise<GrepResult> {
  const startTime = Date.now();
  const searchPath = options.searchPath || process.cwd();
  const outputMode = options.outputMode || 'files_with_matches';
  const headLimit = options.headLimit ?? 200;

  let regex: RegExp;
  let invalidRegex: string | undefined;
  // 构建正则：非法时 warn 级降级并标记，供上层反馈给调用方自纠（BUG-01/02）
  const compiled = compileGrepRegex(options.pattern, options.multiline);
  regex = compiled.regex;
  invalidRegex = compiled.invalidRegex;

  const fileMatches: Map<string, string[]> = new Map();
  let totalMatches = 0;
  // #5（2026-09-24）：遍历规模计数（只观测）
  const stats: GrepStats = { entries: 0, files: 0 };

  try {
    const stat = fs.statSync(searchPath);
    if (stat.isFile()) {
      stats.files++;
      searchFile(searchPath, regex, options, fileMatches, MAX_RESULTS, stats);
    } else {
      await searchDirAsync(
        searchPath,
        regex,
        options,
        fileMatches,
        MAX_RESULTS,
        stats,
        getSkipDirsForRoot(searchPath)
      );
    }
  } catch (err) {
    handleError(err, {
      module: 'tools:grep',
      action: 'statSearchPath',
    });
  }

  let outputLines: string[] = [];
  const matchedFiles = [...fileMatches.keys()];

  for (const file of fileMatches.keys()) {
    totalMatches += fileMatches.get(file)!.length;
  }

  switch (outputMode) {
    case 'files_with_matches':
      outputLines = matchedFiles.map((f) => path.relative(searchPath, f));
      break;
    case 'count':
      for (const file of matchedFiles) {
        outputLines.push(
          `${path.relative(searchPath, file)}: ${fileMatches.get(file)!.length}`
        );
      }
      break;
    case 'content':
      for (const file of matchedFiles) {
        for (const line of fileMatches.get(file)!) {
          if (outputLines.length >= headLimit) break;
          if (options.offset && outputLines.length < options.offset) continue;
          outputLines.push(line);
        }
      }
      break;
  }

  if (outputLines.length > headLimit) {
    outputLines = outputLines.slice(0, headLimit);
  }

  return {
    matches: outputLines,
    matchCount: totalMatches,
    fileCount: matchedFiles.length,
    truncated: outputLines.length >= headLimit || totalMatches >= MAX_RESULTS,
    durationMs: Date.now() - startTime,
    invalidRegex,
    stats,
  };
}

/**
 * 协作式递归目录搜索：每处理 GREP_YIELD_BATCH_SIZE 个条目让出一次事件循环，
 * 保证 SSE 心跳 / HTTP 请求等 I/O 在扫描大型目录期间不被长时间阻塞。
 */
async function searchDirAsync(
  dir: string,
  regex: RegExp,
  options: GrepOptions,
  results: Map<string, string[]>,
  maxTotal: number,
  stats: GrepStats,
  skipDirs: ReadonlySet<string>
): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    noteSkippedDir(dir, err);
    return;
  }

  let processed = 0;
  for (const entry of entries) {
    if (getTotalCount(results) >= maxTotal) return;
    if (VCS_DIRS.has(entry.name)) continue;
    if (entry.name.startsWith('.') && entry.name !== '.') continue;

    stats.entries++;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      await searchDirAsync(
        fullPath,
        regex,
        options,
        results,
        maxTotal,
        stats,
        skipDirs
      );
    } else if (entry.isFile()) {
      if (options.include && !matchGlob(entry.name, options.include)) continue;
      stats.files++;
      searchFile(fullPath, regex, options, results, maxTotal, stats);
    }

    // 协作式让出：每处理一批条目让出事件循环，扫描期间 SSE 心跳保持
    if (++processed % GREP_YIELD_BATCH_SIZE === 0) {
      await yieldToEventLoop();
    }
  }
}

/**
 * 递归搜索指定目录及其子目录，查找匹配正则表达式的文件内容。
 * * @param dir - 要搜索的起始目录路径
 * @param regex - 用于匹配文件内容的正则表达式
 * @param options - 搜索选项，包含文件过滤规则等配置
 * @param results - 用于存储搜索结果的双向映射，键为文件路径，值为匹配的行内容数组
 * @param maxTotal - 允许收集的最大匹配项总数，达到此限制后停止搜索
 */
function searchDir(
  dir: string,
  regex: RegExp,
  options: GrepOptions,
  results: Map<string, string[]>,
  maxTotal: number,
  stats: GrepStats,
  skipDirs: ReadonlySet<string>
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    // U-03a（2026-10-17）：EPERM/EACCES/EBUSY/ENOENT 聚合上报，避免逐目录刷屏。
    noteSkippedDir(dir, err);
    return;
  }

  // 遍历目录下的所有条目，执行递归搜索或文件匹配
  for (const entry of entries) {
    if (getTotalCount(results) >= maxTotal) return;
    if (VCS_DIRS.has(entry.name)) continue;
    if (entry.name.startsWith('.') && entry.name !== '.') continue;

    stats.entries++;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      searchDir(fullPath, regex, options, results, maxTotal, stats, skipDirs);
    } else if (entry.isFile()) {
      if (options.include && !matchGlob(entry.name, options.include)) continue;
      stats.files++;
      searchFile(fullPath, regex, options, results, maxTotal, stats);
    }
  }
}

/**
 * 在指定文件中搜索匹配正则表达式的行，并将结果存储到 results Map 中。
 * * @param filePath - 要搜索的文件路径
 * @param regex - 用于匹配的正则表达式对象
 * @param options - grep 搜索选项配置
 * @param results - 用于累积搜索结果的对象，键为文件路径，值为匹配的行内容数组
 * @param maxTotal - 允许收集的最大匹配总数，超过此数量将提前终止搜索
 */
function searchFile(
  filePath: string,
  regex: RegExp,
  options: GrepOptions,
  results: Map<string, string[]>,
  maxTotal: number,
  stats: GrepStats
): void {
  // 如果已收集的匹配总数达到上限，则直接返回以停止进一步搜索
  if (getTotalCount(results) >= maxTotal) return;

  try {
    const stat = fs.statSync(filePath);
    // 超过上限 ⇒ 跳过，但**必须计数**（否则"没搜"会被当成"没命中"，见 FIX-1 注释）
    if (stat.size > MAX_TEXT_FILE_BYTES) {
      stats.skippedLargeFiles = (stats.skippedLargeFiles ?? 0) + 1;
      return;
    }
    // 2026-09-01 P1：跳过二进制文件（含 NUL 字节）——.db/.dll/.exe 等被
    // 当文本读取匹配既慢又产生误报（曾匹配到 _migration_backup\app.db）
    if (looksBinary(filePath)) return;

    const nativeRead = lazyInitNativeRead();
    let fileContent: string;
    if (nativeRead) {
      // 使用 Rust 原生模块自动检测编码（支持 UTF-8 / GBK / GB18030）
      fileContent = nativeRead(filePath);
    } else {
      // 原生模块不可用时回退到 UTF-8 读取
      fileContent = fs.readFileSync(filePath, 'utf-8');
    }

    const lines = fileContent.split('\n');
    const matches: string[] = [];

    // 逐行遍历文件内容，检查每行是否匹配正则表达式
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // 重置正则表达式的 lastIndex，确保每次测试从字符串开头开始（针对全局标志位的正则）
      regex.lastIndex = 0;
      const hit = regex.exec(line);
      if (hit) {
        // 2026-10-31：单行长度闸 —— 压缩成单行的文件（minified JS / 单行 JSON）被命中时，
        // 一行就可能是数 MB（≈上百万 tokens），直接把请求推过模型窗口（同日 155 次溢出 400）。
        const shown = clipMatchLine(line, hit.index ?? 0);
        // 根据配置决定是否在匹配结果中包含文件名和行号前缀
        if (options.showLineNumbers !== false) {
          matches.push(`${path.basename(filePath)}:${i + 1}:${shown}`);
        } else {
          matches.push(shown);
        }
      }
    }

    // 仅当存在匹配项时，才将结果写入 results 集合
    if (matches.length > 0) {
      results.set(filePath, matches);
    }
  } catch (err) {
    void handleError(err, { module: 'tools:GrepTool', action: 'catch_error' });
  }
}

/**
 * 二进制文件嗅探（2026-09-01 P1）：读取文件头 8KB，含 NUL 字节视为二进制。
 * 用于跳过 .db/.dll/.exe 等二进制文件，避免全项目搜索时无谓的文件读取与匹配。
 */
function looksBinary(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(8192);
      const bytesRead = fs.readSync(fd, buf, 0, 8192, 0);
      return buf.subarray(0, bytesRead).includes(0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false; // 读取失败交给上层（searchFile catch）处理
  }
}

/**
 * 计算 Map 中所有字符串数组的元素总数。
 * * @param results - 键为字符串，值为字符串数组的 Map 对象
 * @returns 所有数组中字符串元素的总数量
 */
function getTotalCount(results: Map<string, string[]>): number {
  let total = 0;
  // 遍历 Map 中的所有值（字符串数组），累加每个数组的长度
  for (const v of results.values()) total += v.length; /**
   * 对字符串中的正则表达式特殊字符进行转义，使其可以安全地用于构建正则表达式。
   *   * @param str - 需要转义的原始字符串
   * @returns 转义后的字符串，其中所有正则表达式特殊字符前都添加了反斜杠
   */
  function escapeRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return total;
}

/**
 * 对字符串中的特殊正则表达式字符进行转义，使其可以安全地用于构建正则表达式。
 * * @param str - 需要转义的原始字符串
 * @returns 转义后的字符串，其中所有正则表达式特殊字符都被反斜杠转义
 */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 检查文件名是否匹配给定的通配符模式。
 * * 该函数将简单的通配符模式（支持 '*' 和 '.'）转换为正则表达式进行匹配。
 * - '*' 被解释为任意字符序列（等价于正则中的 .*）
 * - '.' 被转义为字面量点号
 * 匹配过程不区分大小写。
 * * @param filename - 待匹配的文件名字符串
 * @param pattern - 通配符模式字符串，支持 '*' 作为通配符
 * @returns 如果文件名匹配模式则返回 true，否则返回 false；若正则表达式构建失败也返回 false
 */
function matchGlob(filename: string, pattern: string): boolean {
  // 将通配符模式转换为正则表达式字符串：转义点号，并将星号替换为 .*
  const regexStr = pattern.replace(/\./g, '\\.').replace(/\*/g, '.*');
  try {
    return new RegExp(`^${regexStr}$`, 'i').test(filename);
  } catch (err) {
    handleError(err, {
      module: 'tools:grep',
      action: 'matchGlob',
    });
    return false;
  }
}
