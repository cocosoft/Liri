/**
 * LibreOffice Kit 适配器（K1，2026-12-20）
 *
 * 通过 `@deepseek-ai/libreoffice-kit` 的 CLI（`lib/cli.js`）调用随包/旁加载的
 * 原生/WASM LibreOffice 引擎，作为系统 `soffice` 的优先替代；不可用时由调用方回退 soffice。
 *
 * 契约：
 * - 不拼 shell：统一 `execFile(runtime, [cliPath, ...args])` 参数数组；
 * - 输出路径必须不存在（kit 独占创建）；临时目录由本适配器创建并清理；
 * - 失败按 kit `ConversionError.code` 映射为 `DocumentRenderError`，保留可行动 hint；
 * - 找不到 CLI/运行时不抛错，返回 `null`（由调用方决定回退或报不可用）。
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import {
  resolveProjectRoot,
  resolvePyappHome,
  resolveTempDir,
} from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import { DEFAULT_OFFICE_CONVERT_TIMEOUT_MS } from '../../constants/mediaLimits';
import { findExecutableInPath } from './officeRenderAdapter';
import { DocumentRenderError } from './renderErrors';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

const logger = getLogger('media:doc:office-kit');

/** LibreOffice Kit CLI 入口与驱动它的运行时（bun/node 可执行文件） */
export interface OfficeKitCli {
  readonly runtime: string;
  readonly cliPath: string;
}

export interface OfficeKitResolveOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  pyappHome?: string;
  exeDir?: string;
  projectRoot?: string;
}

export interface OfficeKitRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  /** kit 失败分类（timeout/unavailable/invalid-document/...）或进程级错误码 */
  errorCode?: string;
  errorMessage?: string;
}

/** 可注入的 kit CLI 执行器（单测验证参数透传/错误映射，不真启动引擎） */
export type OfficeKitRunner = (
  entry: OfficeKitCli,
  args: string[],
  timeoutMs?: number
) => Promise<OfficeKitRunResult>;

export interface KitOperationOptions {
  /** 指定 kit 入口；缺省自动解析；`null` 表示未安装（直接报不可用） */
  entry?: OfficeKitCli | null;
  runner?: OfficeKitRunner;
  timeoutMs?: number;
}

export interface KitConvertToPdfResult {
  pdfPath: string;
  workDir: string;
  cleanup: () => void;
  missingFonts: string[];
}

export interface KitConvertDocumentResult {
  filePath: string;
  workDir: string;
  cleanup: () => void;
  missingFonts: string[];
}

export interface KitRecalculateXlsxResult {
  xlsxPath: string;
  workDir: string;
  cleanup: () => void;
  missingFonts: string[];
}

export interface KitRenderOptions extends KitOperationOptions {
  /** 必须不存在的新目录；kit 会创建它，失败时删除整个目录 */
  outputDir: string;
  pages?: number[];
  sheet?: string;
  range?: string;
  dpi?: number;
  maxPages?: number;
}

export interface KitRenderedImage {
  index: number;
  page?: number;
  sheet?: string;
  range?: string;
  path: string;
  width: number;
  height: number;
  byteLength: number;
}

export interface KitRenderImagesResult {
  pageCount: number;
  images: KitRenderedImage[];
  missingFonts: string[];
}

function nonEmptyFile(path: string): boolean {
  try {
    return (
      existsSync(path) && statSync(path).isFile() && statSync(path).size > 0
    );
  } catch {
    // @ignore-catch — 无权限/瞬时 IO 视为候选不可用
    return false;
  }
}

function kitCliCandidates(
  env: NodeJS.ProcessEnv,
  pyappHome: string,
  exeDir: string,
  projectRoot: string
): string[] {
  const rel = join('@deepseek-ai', 'libreoffice-kit', 'lib', 'cli.js');
  const candidates: string[] = [];
  const override = env['LIRI_LIBREOFFICE_KIT_CLI']?.trim();
  if (override) candidates.push(override);
  // 旁加载 sidecar 目录（用户同意后安装到受管目录）
  candidates.push(
    join(pyappHome, 'tools', 'libreoffice-kit', 'node_modules', rel)
  );
  // 随包外部依赖（编译产物 exe 同级 node_modules / deps，与 externalDeps 口径一致）
  candidates.push(join(exeDir, 'node_modules', rel));
  candidates.push(join(exeDir, 'deps', rel));
  // 开发态：仓库根 / app 的 node_modules 或 vendor 目录
  candidates.push(join(projectRoot, 'node_modules', rel));
  candidates.push(join(projectRoot, 'app', 'node_modules', rel));
  candidates.push(
    join(projectRoot, 'vendor', 'libreoffice-kit', 'node_modules', rel)
  );
  return candidates;
}

function kitRuntimeCandidates(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  exeDir: string,
  projectRoot: string
): string[] {
  const bunName = platform === 'win32' ? 'bun.exe' : 'bun';
  const candidates: string[] = [];
  const override = env['LIRI_LIBREOFFICE_KIT_RUNTIME']?.trim();
  if (override) candidates.push(override);
  // 正在以 bun 运行时执行（开发态 / 便携 bun 入口）：可直接复用当前可执行文件
  if (basename(process.execPath).toLowerCase().startsWith('bun')) {
    candidates.push(process.execPath);
  }
  // 分发包自带便携运行时（dist/pkg/runtime/bun.exe）
  candidates.push(join(exeDir, 'runtime', bunName));
  candidates.push(join(projectRoot, 'runtime', bunName));
  candidates.push(join(projectRoot, 'dist', 'pkg', 'runtime', bunName));
  const fromPath = findExecutableInPath('bun', env, platform);
  if (fromPath) candidates.push(fromPath);
  const nodeFromPath = findExecutableInPath('node', env, platform);
  if (nodeFromPath) candidates.push(nodeFromPath);
  return candidates;
}

/**
 * 解析 LibreOffice Kit CLI 入口（CLI 文件 + 运行时）。
 * 未找到返回 `null`，不抛错；调用方据此回退系统 soffice 或报不可用。
 */
export function resolveOfficeKitCli(
  options: OfficeKitResolveOptions = {}
): OfficeKitCli | null {
  const env = options.env ?? readUtilEnvSnapshot();
  const platform = options.platform ?? process.platform;
  const pyappHome = options.pyappHome ?? resolvePyappHome(env);
  const exeDir = options.exeDir ?? dirname(process.execPath);
  const projectRoot = options.projectRoot ?? resolveProjectRoot(env);

  const cliPath = kitCliCandidates(env, pyappHome, exeDir, projectRoot).find(
    nonEmptyFile
  );
  if (!cliPath) return null;
  const runtime = kitRuntimeCandidates(env, platform, exeDir, projectRoot).find(
    nonEmptyFile
  );
  if (!runtime) return null;
  return { runtime, cliPath };
}

function parseKitErrorJson(text: string): {
  code?: string;
  error?: string;
} | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  try {
    const parsed = JSON.parse(text.slice(start)) as {
      code?: unknown;
      error?: unknown;
    };
    return {
      code: typeof parsed.code === 'string' ? parsed.code : undefined,
      error: typeof parsed.error === 'string' ? parsed.error : undefined,
    };
  } catch {
    // @ignore-catch — 非 JSON 输出回退原文
    return null;
  }
}

/** 默认 kit 执行器：execFile 参数数组，不经过 shell；错误从 stderr JSON 提取分类 */
export function defaultOfficeKitRunner(
  entry: OfficeKitCli,
  args: string[],
  timeoutMs: number = DEFAULT_OFFICE_CONVERT_TIMEOUT_MS
): Promise<OfficeKitRunResult> {
  return new Promise((resolve) => {
    execFile(
      entry.runtime,
      [entry.cliPath, ...args],
      {
        windowsHide: true,
        timeout: timeoutMs,
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const out = String(stdout ?? '').trim();
        const errText = String(stderr ?? '').trim();
        if (!err) {
          resolve({ ok: true, stdout: out, stderr: errText, code: 0 });
          return;
        }
        const nodeErr = err as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: string;
        };
        if (
          nodeErr.killed ||
          nodeErr.signal ||
          /timed out|ETIMEDOUT/i.test(nodeErr.message)
        ) {
          resolve({
            ok: false,
            stdout: out,
            stderr: errText,
            code: null,
            errorCode: 'timeout',
            errorMessage: 'LibreOffice Kit 执行超时',
          });
          return;
        }
        const parsed = parseKitErrorJson(errText) ?? parseKitErrorJson(out);
        const spawnCode = nodeErr.code === 'ENOENT' ? 'unavailable' : undefined;
        const errorCode = parsed?.code ?? spawnCode;
        resolve({
          ok: false,
          stdout: out,
          stderr: errText,
          code: typeof nodeErr.code === 'number' ? nodeErr.code : 1,
          ...(errorCode ? { errorCode } : {}),
          errorMessage: parsed?.error ?? (errText || nodeErr.message),
        });
      }
    );
  });
}

function unavailableError(inputPath: string): DocumentRenderError {
  return new DocumentRenderError(
    'RENDER_BACKEND_UNAVAILABLE',
    `未找到 LibreOffice Kit 引擎：${inputPath}`,
    {
      format: 'office',
      hint: '请安装 LibreOffice 或配置 LibreOffice Kit 后重试；也可改用 doc_inspect / file_read 读取文本。',
    }
  );
}

/** 将 kit 失败分类映射为统一的 DocumentRenderError（保持 fail-closed） */
function mapKitFailure(
  result: OfficeKitRunResult,
  inputPath: string
): DocumentRenderError {
  const code = result.errorCode ?? '';
  const message = result.errorMessage ?? (result.stderr || '未知错误');
  const lower = message.toLowerCase();
  const format = 'office';
  if (code === 'timeout' || /timed out|timeout/i.test(message)) {
    return new DocumentRenderError(
      'RENDER_TIMEOUT',
      `LibreOffice Kit 转换超时：${inputPath}`,
      {
        format,
        hint: '可减少页数或降低 dpi 后重试；也可改用 doc_inspect / file_read 读取文本。',
      }
    );
  }
  if (code === 'invalid-document' && /password|encrypted|密码/.test(lower)) {
    return new DocumentRenderError(
      'RENDER_ENCRYPTED',
      `文件受密码保护，无法处理：${inputPath}`,
      {
        format,
        hint: '请先解密文件后重试；也可改用文本通道。',
      }
    );
  }
  if (code === 'unavailable' || code === 'ENOENT') {
    return new DocumentRenderError(
      'RENDER_BACKEND_UNAVAILABLE',
      `LibreOffice Kit 不可用：${message}`,
      {
        format,
        hint: '请确认已安装匹配平台的 LibreOffice Kit 引擎、运行库（如 Windows VC++ v14）与系统字体（Linux WASM 需可用字体）；也可改用系统 LibreOffice 或 doc_inspect / file_read。',
      }
    );
  }
  if (code === 'input-too-large') {
    return new DocumentRenderError(
      'RENDER_INPUT_TOO_LARGE',
      `文件过大，LibreOffice Kit 拒绝处理：${inputPath}`,
      { format, hint: '请先拆分/压缩文件，或改用文本通道。' }
    );
  }
  if (code === 'output-too-large') {
    return new DocumentRenderError(
      'RENDER_OUTPUT_TOO_LARGE',
      `LibreOffice Kit 输出超过大小上限：${inputPath}`,
      { format, hint: '请减少页数或降低 dpi 后重试。' }
    );
  }
  if (code === 'unsupported-format') {
    return new DocumentRenderError(
      'RENDER_UNSUPPORTED_FORMAT',
      `LibreOffice Kit 不支持该格式：${inputPath}`,
      { format, hint: '请确认文件格式受支持，或改用 doc_inspect / file_read。' }
    );
  }
  if (code === 'invalid-document' || code === 'invalid-output') {
    return new DocumentRenderError(
      'RENDER_CORRUPT',
      `LibreOffice Kit 无法解析文档：${message}`,
      {
        format,
        hint: '请确认文件未损坏/未加密；也可改用 doc_inspect / file_read 读取文本通道。',
      }
    );
  }
  return new DocumentRenderError(
    'RENDER_FAILED',
    `LibreOffice Kit 处理失败：${message}`,
    {
      format,
      hint: '请确认文件未损坏/未加密且格式受支持；也可改用 doc_inspect / file_read 读取文本通道。',
    }
  );
}

function cleanupDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    logger.warn('office-kit:cleanup_failed', {
      dir,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function makeTempWorkDir(): string {
  const workDir = join(resolveTempDir(), 'office-kit', randomUUID());
  mkdirSync(workDir, { recursive: true });
  return workDir;
}

interface KitJsonResult {
  backend?: string;
  missingFonts?: unknown;
  outputPath?: string;
}

function parseKitJson(stdout: string, inputPath: string): KitJsonResult {
  const start = stdout.indexOf('{');
  if (start < 0) {
    throw new DocumentRenderError(
      'RENDER_FAILED',
      `LibreOffice Kit 返回非 JSON 结果：${inputPath}`,
      { format: 'office' }
    );
  }
  try {
    return JSON.parse(stdout.slice(start)) as KitJsonResult;
  } catch {
    // @ignore-catch — 解析失败按结构化 RENDER_FAILED 上报，不伪造成功
    throw new DocumentRenderError(
      'RENDER_FAILED',
      `LibreOffice Kit 返回无法解析的结果：${inputPath}`,
      { format: 'office' }
    );
  }
}

function missingFontsOf(parsed: KitJsonResult): string[] {
  return Array.isArray(parsed.missingFonts)
    ? parsed.missingFonts.filter((f): f is string => typeof f === 'string')
    : [];
}

async function runKit(
  args: string[],
  inputPath: string,
  options: KitOperationOptions
): Promise<{ stdout: string; entry: OfficeKitCli }> {
  const entry =
    options.entry === undefined ? resolveOfficeKitCli() : options.entry;
  if (!entry) throw unavailableError(inputPath);
  const runner = options.runner ?? defaultOfficeKitRunner;
  const result = await runner(
    entry,
    args,
    options.timeoutMs ?? DEFAULT_OFFICE_CONVERT_TIMEOUT_MS
  );
  if (!result.ok || result.code !== 0) {
    throw mapKitFailure(result, inputPath);
  }
  return { stdout: result.stdout, entry };
}

function timeoutArgs(timeoutMs: number): string[] {
  return ['--timeout-ms', String(Math.max(1, Math.round(timeoutMs)))];
}

/** kit `convert` 可写出的目标扩展名（与 capabilities conversions.outputs 对应） */
const KIT_CONVERT_OUTPUT_EXTS = new Set([
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'odt',
  'ods',
  'odp',
  'txt',
  'csv',
]);

async function kitConvertToOutput(
  inputPath: string,
  outputExt: string,
  options: KitOperationOptions
): Promise<KitConvertDocumentResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_OFFICE_CONVERT_TIMEOUT_MS;
  const workDir = makeTempWorkDir();
  const filePath = join(workDir, `converted.${outputExt}`);
  const cleanup = (): void => cleanupDir(workDir);
  try {
    const { stdout } = await runKit(
      [
        'convert',
        '--input',
        inputPath,
        '--output',
        filePath,
        ...timeoutArgs(timeoutMs),
      ],
      inputPath,
      options
    );
    if (!nonEmptyFile(filePath)) {
      throw new DocumentRenderError(
        'RENDER_FAILED',
        `LibreOffice Kit 未生成输出（${outputExt}）：${inputPath}`,
        { format: 'office' }
      );
    }
    const parsed = parseKitJson(stdout, inputPath);
    return {
      filePath,
      workDir,
      cleanup,
      missingFonts: missingFontsOf(parsed),
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/**
 * Office（docx/xlsx/pptx 及旧格式 doc/xls/ppt/odt/ods/odp 等）→ 指定格式（kit `convert`）。
 * 产物落受管 temp，`cleanup()` 删除整个工作目录。
 */
export async function kitConvertOfficeDocument(
  inputPath: string,
  outputExt: string,
  options: KitOperationOptions = {}
): Promise<KitConvertDocumentResult> {
  const normalized = outputExt.replace(/^\./, '').toLowerCase();
  if (!KIT_CONVERT_OUTPUT_EXTS.has(normalized)) {
    throw new DocumentRenderError(
      'RENDER_UNSUPPORTED_FORMAT',
      `LibreOffice Kit 不支持的目标格式：.${normalized}`,
      { format: 'office' }
    );
  }
  return kitConvertToOutput(inputPath, normalized, options);
}

/**
 * Office（docx/xlsx/pptx 等）→ PDF（kit `convert`）。
 * 产物落受管 temp，`cleanup()` 删除整个工作目录。
 */
export async function kitConvertToPdf(
  inputPath: string,
  options: KitOperationOptions = {}
): Promise<KitConvertToPdfResult> {
  const converted = await kitConvertToOutput(inputPath, 'pdf', options);
  return {
    pdfPath: converted.filePath,
    workDir: converted.workDir,
    cleanup: converted.cleanup,
    missingFonts: converted.missingFonts,
  };
}

/**
 * xlsx 公式重算（kit `recalculate`）：整本工作簿重算并刷新缓存值，保留公式。
 */
export async function kitRecalculateXlsx(
  inputPath: string,
  options: KitOperationOptions = {}
): Promise<KitRecalculateXlsxResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_OFFICE_CONVERT_TIMEOUT_MS;
  const workDir = makeTempWorkDir();
  const xlsxPath = join(workDir, 'recalculated.xlsx');
  const cleanup = (): void => cleanupDir(workDir);
  try {
    const { stdout } = await runKit(
      [
        'recalculate',
        '--input',
        inputPath,
        '--output',
        xlsxPath,
        ...timeoutArgs(timeoutMs),
      ],
      inputPath,
      options
    );
    if (!nonEmptyFile(xlsxPath)) {
      throw new DocumentRenderError(
        'RENDER_FAILED',
        `LibreOffice Kit 未生成重算后的 xlsx：${inputPath}`,
        { format: 'office' }
      );
    }
    const parsed = parseKitJson(stdout, inputPath);
    return {
      xlsxPath,
      workDir,
      cleanup,
      missingFonts: missingFontsOf(parsed),
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/**
 * Office/xlsx 直接渲染为 PNG（kit `render`），支持指定页或工作表/A1 区域。
 * `outputDir` 必须是尚不存在的目录；成功后图片由调用方负责（失败由调用方清理）。
 */
export async function kitRenderImages(
  inputPath: string,
  options: KitRenderOptions
): Promise<KitRenderImagesResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_OFFICE_CONVERT_TIMEOUT_MS;
  const args = [
    'render',
    '--input',
    inputPath,
    '--output-dir',
    options.outputDir,
  ];
  if (options.pages && options.pages.length > 0) {
    args.push('--pages', options.pages.join(','));
  }
  if (options.sheet !== undefined) args.push('--sheet', options.sheet);
  if (options.range !== undefined) args.push('--range', options.range);
  if (options.dpi !== undefined) args.push('--dpi', String(options.dpi));
  if (options.maxPages !== undefined) {
    args.push('--max-pages', String(options.maxPages));
  }
  args.push(...timeoutArgs(timeoutMs));

  const { stdout } = await runKit(args, inputPath, options);
  const parsed = parseKitJson(stdout, inputPath) as KitJsonResult & {
    pageCount?: unknown;
    images?: unknown;
  };
  const images = Array.isArray(parsed.images)
    ? (parsed.images as KitRenderedImage[]).filter(
        (img) => typeof img?.path === 'string'
      )
    : [];
  if (images.length === 0) {
    throw new DocumentRenderError(
      'RENDER_FAILED',
      `LibreOffice Kit 未生成渲染图：${inputPath}`,
      { format: 'office' }
    );
  }
  return {
    pageCount:
      typeof parsed.pageCount === 'number' ? parsed.pageCount : images.length,
    images,
    missingFonts: missingFontsOf(parsed),
  };
}
