/**
 * Office → PDF 导出 & xlsx 公式重算（2026-12-19，Phase 1 T1-4 / T1-5）。
 *
 * 引擎顺序（2026-12-20 K3）：LibreOffice Kit 优先 → 系统 LibreOffice headless（`officeRenderAdapter`）回退：
 * - 不拼接 shell 字符串，统一参数数组（可注入 runner/kitRunner 供单测）；
 * - 临时工作目录在受管 temp 内，结束清理；
 * - 缺失引擎如实抛 `RENDER_BACKEND_UNAVAILABLE`（不回退成假成功）；
 * - 导出 PDF 校验 `%PDF-` 签名；公式重算校验公式数量/保留情况，失败不落盘；
 * - 旧格式 `.doc/.xls/.ppt` 及 `.odt/.ods/.odp` 由引擎直接转换（Kit 优先，缺失时回退 soffice）。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as XLSX from 'xlsx';
import { resolveOutputDir, resolveTempDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import {
  DEFAULT_OFFICE_CONVERT_TIMEOUT_MS,
  WORD_COM_DEFAULT_TIMEOUT_MS,
} from '../../constants/mediaLimits';
import {
  defaultOfficeConvertRunner,
  convertOfficeToPdf,
  resolveSofficePath,
  type OfficeConvertRunner,
} from './officeRenderAdapter';
import {
  kitConvertOfficeDocument,
  kitConvertToPdf,
  kitRecalculateXlsx,
  resolveOfficeKitCli,
  type OfficeKitCli,
  type OfficeKitRunner,
} from './officeKitAdapter';
import { DEFAULT_DOCUMENT_RENDER_DPI, renderDocument } from './renderService';
import { DocumentRenderError } from './renderErrors';
import {
  PdfPageOperationError,
  slicePdfPagesBuffer,
} from './pdfPageOperations';
import {
  convertWordToPdfWithCom,
  isWordComSupportedFormat,
  type WordComRunner,
} from './officeWordComAdapter';

const logger = getLogger('media:doc:office-export');

const OFFICE_FORMATS = new Set([
  '.docx',
  '.xlsx',
  '.pptx',
  '.doc',
  '.xls',
  '.ppt',
  '.odt',
  '.ods',
  '.odp',
]);
const OFFICE_EXPORT_PDF_MAGIC = Buffer.from('%PDF-');
/** 公式重算可接受的输入：Kit 与 soffice 均可重算旧 xls / OpenDocument 表格 */
const RECALC_INPUT_FORMATS = new Set(['.xlsx', '.xls', '.ods']);

export interface OfficeExportOptions {
  sofficePath?: string;
  timeoutMs?: number;
  runner?: OfficeConvertRunner;
  /** LibreOffice Kit 入口（可选；缺省自动解析；`null` 禁用 Kit） */
  kit?: OfficeKitCli | null;
  /** 测试注入：替代真实 kit CLI 执行 */
  kitRunner?: OfficeKitRunner;
  /** 测试注入：替代 Windows Microsoft Word COM 导出（Word 文档回退） */
  wordComRunner?: WordComRunner;
}

export interface OfficeExportResult {
  filePath: string;
  size: number;
  /** LibreOffice Kit 报告缺失的字体家族（仅 Kit 引擎提供时返回） */
  missingFonts?: string[];
}

function resolveDestinationPath(
  inputPath: string,
  outputPath: string | undefined,
  ext: string
): string {
  const baseName = basename(inputPath, extname(inputPath));
  if (!outputPath) {
    return join(resolveOutputDir(), `${baseName}${ext}`);
  }
  if (
    outputPath.endsWith('/') ||
    outputPath.endsWith('\\') ||
    (existsSync(outputPath) && statSync(outputPath).isDirectory())
  ) {
    return join(outputPath, `${baseName}${ext}`);
  }
  return outputPath;
}

function requireSofficePath(options: OfficeExportOptions): string {
  const sofficePath = options.sofficePath ?? resolveSofficePath() ?? '';
  if (!sofficePath || !existsSync(sofficePath)) {
    throw new DocumentRenderError(
      'RENDER_BACKEND_UNAVAILABLE',
      `未找到 LibreOffice（soffice）或 LibreOffice Kit${sofficePath ? `：${sofficePath}` : ''}`,
      {
        format: 'office',
        hint: '请安装 LibreOffice 或配置 LibreOffice Kit 后重试；也可先导出为 docx/xlsx/pptx 再处理。',
      }
    );
  }
  return sofficePath;
}

/** Kit 优先：自动解析，但显式注入 soffice/runner 时保持旧路径（单测/运维覆盖语义） */
function resolveExportKit(options: OfficeExportOptions): OfficeKitCli | null {
  if (options.kit !== undefined) return options.kit;
  if (
    options.sofficePath !== undefined ||
    options.runner !== undefined ||
    options.wordComRunner !== undefined
  ) {
    return null;
  }
  return resolveOfficeKitCli();
}

function isBackendUnavailable(err: unknown): boolean {
  return (
    err instanceof DocumentRenderError &&
    err.code === 'RENDER_BACKEND_UNAVAILABLE'
  );
}

interface PdfSource {
  pdfPath: string;
  cleanup: () => void;
  missingFonts?: string[];
  engine: 'kit' | 'soffice' | 'word-com';
}

/** 生成待导出的 PDF：LibreOffice Kit → 系统 soffice → Windows Microsoft Word COM（仅 docx/doc） */
async function produceExportPdfSource(
  inputPath: string,
  options: OfficeExportOptions
): Promise<PdfSource> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_OFFICE_CONVERT_TIMEOUT_MS;
  const kit = resolveExportKit(options);
  if (kit) {
    try {
      const converted = await kitConvertToPdf(inputPath, {
        entry: kit,
        runner: options.kitRunner,
        timeoutMs,
      });
      return {
        pdfPath: converted.pdfPath,
        cleanup: converted.cleanup,
        missingFonts: converted.missingFonts,
        engine: 'kit',
      };
    } catch (err) {
      if (!isBackendUnavailable(err)) throw err;
      logger.warn('LibreOffice Kit 不可用，回退系统 soffice 导出 PDF', {
        inputPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const sofficePath = options.sofficePath ?? resolveSofficePath() ?? '';
  if (sofficePath && existsSync(sofficePath)) {
    const converted = await convertOfficeToPdf(inputPath, {
      sofficePath,
      timeoutMs,
      runner: options.runner,
    });
    return {
      pdfPath: converted.pdfPath,
      cleanup: converted.cleanup,
      engine: 'soffice',
    };
  }
  // 生产路径（未注入测试替身）且未安装 LibreOffice/Kit：Windows 且为 docx/doc 时回退 Word COM
  const wordComAllowed =
    options.wordComRunner !== undefined ||
    (process.platform === 'win32' &&
      options.sofficePath === undefined &&
      options.runner === undefined &&
      options.kit === undefined &&
      options.kitRunner === undefined);
  if (wordComAllowed && isWordComSupportedFormat(inputPath)) {
    const converted = await convertWordToPdfWithCom(inputPath, {
      timeoutMs: options.timeoutMs ?? WORD_COM_DEFAULT_TIMEOUT_MS,
      ...(options.wordComRunner ? { runner: options.wordComRunner } : {}),
    });
    logger.info('LibreOffice 不可用，回退 Microsoft Word COM 导出 PDF', {
      inputPath,
    });
    return {
      pdfPath: converted.pdfPath,
      cleanup: converted.cleanup,
      engine: 'word-com',
    };
  }
  requireSofficePath(options);
  // requireSofficePath 通过即表示路径存在，正常不会走到这里
  throw new DocumentRenderError(
    'RENDER_BACKEND_UNAVAILABLE',
    `未找到 LibreOffice（soffice）或 LibreOffice Kit：${inputPath}`,
    {
      format: 'office',
      hint: '请安装 LibreOffice 或配置 LibreOffice Kit 后重试；也可先导出为 docx/xlsx/pptx 再处理。',
    }
  );
}

function mapExecError(
  err: unknown,
  action: string,
  inputPath: string
): DocumentRenderError {
  if (err instanceof DocumentRenderError) return err;
  const code = (err as { code?: string })?.code;
  const message = err instanceof Error ? err.message : String(err);
  if (code === 'ETIMEDOUT' || /timed out|timeout/i.test(message)) {
    return new DocumentRenderError(
      'RENDER_TIMEOUT',
      `LibreOffice ${action}超时：${inputPath}`,
      {
        format: 'office',
        hint: '可关闭其他 Office 进程或稍后重试。',
      }
    );
  }
  if (code === 'ENOENT') {
    return new DocumentRenderError(
      'RENDER_BACKEND_UNAVAILABLE',
      `未找到 LibreOffice（soffice）：${inputPath}`,
      {
        format: 'office',
        hint: '请安装 LibreOffice 后重试。',
      }
    );
  }
  return new DocumentRenderError(
    'RENDER_FAILED',
    `LibreOffice ${action}失败：${message}`,
    {
      format: 'office',
      hint: '请确认文件未损坏/未加密且格式受支持。',
    }
  );
}

/**
 * Office（docx/xlsx/pptx）→ PDF 导出。
 * 产物校验 `%PDF-` 签名；未指定 outputPath 时落到全局输出目录同名 `.pdf`。
 */
export async function exportOfficeToPdf(
  inputPath: string,
  outputPath?: string,
  options: OfficeExportOptions = {}
): Promise<OfficeExportResult> {
  if (!existsSync(inputPath)) {
    throw new DocumentRenderError(
      'RENDER_FAILED',
      `待导出文件不存在：${inputPath}`,
      { format: 'office' }
    );
  }
  const ext = extname(inputPath).toLowerCase();
  if (!OFFICE_FORMATS.has(ext)) {
    throw new DocumentRenderError(
      'RENDER_FAILED',
      `仅支持 Office 文档（docx/xlsx/pptx 及旧格式 doc/xls/ppt/odt/ods/odp）导出 PDF，收到：${ext || '(无扩展名)'}`,
      { format: 'office' }
    );
  }

  const destPath = resolveDestinationPath(inputPath, outputPath, '.pdf');
  mkdirSync(dirname(destPath), { recursive: true });

  const source = await produceExportPdfSource(inputPath, options);
  try {
    const header = readFileSync(source.pdfPath).subarray(0, 5);
    if (!header.equals(OFFICE_EXPORT_PDF_MAGIC)) {
      throw new DocumentRenderError(
        'RENDER_FAILED',
        `LibreOffice 输出不是有效 PDF：${inputPath}`,
        { format: 'office', hint: '请确认文件未损坏后重试。' }
      );
    }
    copyFileSync(source.pdfPath, destPath);
    const size = statSync(destPath).size;
    const missingFonts = source.missingFonts ?? [];
    logger.info('Office → PDF 导出完成', {
      inputPath,
      destPath,
      size,
      engine: source.engine,
    });
    return {
      filePath: destPath,
      size,
      ...(missingFonts.length > 0 ? { missingFonts } : {}),
    };
  } finally {
    source.cleanup();
  }
}

interface FormulaStats {
  formulaCount: number;
  cachedCount: number;
  formulaKeys: Map<string, string>;
}

function inspectWorkbookFormulas(buffer: Buffer): FormulaStats {
  const wb = XLSX.read(buffer, {
    type: 'buffer',
    cellFormula: true,
    cellNF: true,
    cellDates: true,
  });
  let formulaCount = 0;
  let cachedCount = 0;
  const formulaKeys = new Map<string, string>();
  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName] as
      | Record<string, { f?: string; v?: unknown } | undefined>
      | undefined;
    const ref = (ws as { '!ref'?: string } | undefined)?.['!ref'];
    if (!ws || !ref) continue;
    const range = XLSX.utils.decode_range(ref);
    for (let r = range.s.r; r <= range.e.r; r++) {
      for (let c = range.s.c; c <= range.e.c; c++) {
        const addr = XLSX.utils.encode_cell({ r, c });
        const cell = ws[addr];
        if (!cell || typeof cell.f !== 'string' || cell.f.length === 0) {
          continue;
        }
        formulaCount++;
        formulaKeys.set(`${sheetName}!${addr}`, cell.f);
        if (cell.v !== undefined && cell.v !== null && cell.v !== '') {
          cachedCount++;
        }
      }
    }
  }
  return { formulaCount, cachedCount, formulaKeys };
}

export interface RecalcResult extends OfficeExportResult {
  formulaCount: number;
  preservedFormulas: number;
  cachedCount: number;
}

interface RecalcSource {
  xlsxPath: string;
  cleanup: () => void;
  missingFonts?: string[];
  engine: 'kit' | 'soffice';
}

async function produceSofficeRecalcSource(
  inputPath: string,
  options: OfficeExportOptions
): Promise<RecalcSource> {
  const sofficePath = requireSofficePath(options);
  const workDir = mkdtempSync(join(tmpdir(), 'liri-office-recalc-'));
  const outDir = join(workDir, 'out');
  const profileDir = join(workDir, 'profile');
  mkdirSync(outDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });
  const cleanup = (): void => {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不覆盖导出/重算结果
    }
  };
  try {
    const args = [
      '--headless',
      '--norestore',
      '--nologo',
      '--nolockcheck',
      `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
      '--convert-to',
      'xlsx',
      '--outdir',
      outDir,
      inputPath,
    ];
    const runner = options.runner ?? defaultOfficeConvertRunner;
    let execResult: Awaited<ReturnType<OfficeConvertRunner>>;
    try {
      execResult = await runner(
        sofficePath,
        args,
        options.timeoutMs ?? DEFAULT_OFFICE_CONVERT_TIMEOUT_MS
      );
    } catch (err) {
      throw mapExecError(err, '公式重算', inputPath);
    }
    if (execResult.code !== 0) {
      throw new DocumentRenderError(
        'RENDER_FAILED',
        `LibreOffice 公式重算失败：${execResult.stderr || `退出码 ${String(execResult.code)}`}`,
        { format: 'office', hint: '请确认工作簿未损坏/未加密。' }
      );
    }

    const expectedName = `${basename(inputPath, extname(inputPath))}.xlsx`;
    const producedPath = join(outDir, expectedName);
    if (!existsSync(producedPath) || statSync(producedPath).size === 0) {
      throw new DocumentRenderError(
        'RENDER_FAILED',
        `LibreOffice 未生成重算后的 xlsx：${inputPath}`,
        { format: 'office' }
      );
    }
    return {
      xlsxPath: producedPath,
      cleanup,
      engine: 'soffice',
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/** 生成待校验的重算后 xlsx：优先 LibreOffice Kit，不可用时回退系统 soffice */
async function produceRecalcSource(
  inputPath: string,
  options: OfficeExportOptions
): Promise<RecalcSource> {
  const kit = resolveExportKit(options);
  if (kit) {
    try {
      const recalculated = await kitRecalculateXlsx(inputPath, {
        entry: kit,
        runner: options.kitRunner,
        timeoutMs: options.timeoutMs ?? DEFAULT_OFFICE_CONVERT_TIMEOUT_MS,
      });
      return {
        xlsxPath: recalculated.xlsxPath,
        cleanup: recalculated.cleanup,
        missingFonts: recalculated.missingFonts,
        engine: 'kit',
      };
    } catch (err) {
      if (!isBackendUnavailable(err)) throw err;
      logger.warn('LibreOffice Kit 不可用，回退系统 soffice 重算', {
        inputPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return produceSofficeRecalcSource(inputPath, options);
}

/**
 * xlsx 公式重算（LibreOffice Kit 优先，回退 LibreOffice headless 另存后校验公式仍保留、缓存值存在）。
 * - 未指定 outputPath 时另存到全局输出目录同名 `.xlsx`；
 * - 公式数量减少/公式被替换为常量 ⇒ 失败且不覆盖目标文件。
 */
export async function recalculateXlsxFormulas(
  inputPath: string,
  outputPath?: string,
  options: OfficeExportOptions = {}
): Promise<RecalcResult> {
  if (!existsSync(inputPath)) {
    throw new DocumentRenderError(
      'RENDER_FAILED',
      `待重算工作簿不存在：${inputPath}`,
      { format: 'office' }
    );
  }
  if (!RECALC_INPUT_FORMATS.has(extname(inputPath).toLowerCase())) {
    throw new DocumentRenderError(
      'RENDER_FAILED',
      `公式重算仅支持 .xlsx/.xls/.ods，收到：${inputPath}`,
      { format: 'office' }
    );
  }

  const destPath = resolveDestinationPath(inputPath, outputPath, '.xlsx');
  mkdirSync(dirname(destPath), { recursive: true });
  const before = inspectWorkbookFormulas(readFileSync(inputPath));
  const source = await produceRecalcSource(inputPath, options);

  try {
    const after = inspectWorkbookFormulas(readFileSync(source.xlsxPath));
    if (after.formulaCount < before.formulaCount) {
      throw new DocumentRenderError(
        'RENDER_FAILED',
        `公式重算后公式丢失（重算前 ${before.formulaCount}，重算后 ${after.formulaCount}）`,
        {
          format: 'office',
          hint: '重算结果不可信，未覆盖目标文件；请检查工作簿或手工在 Excel 中重算。',
        }
      );
    }
    for (const [key, formula] of before.formulaKeys) {
      if (after.formulaKeys.get(key) !== formula) {
        throw new DocumentRenderError(
          'RENDER_FAILED',
          `公式重算后公式内容变化：${key}`,
          {
            format: 'office',
            hint: '重算结果不可信，未覆盖目标文件。',
          }
        );
      }
    }

    copyFileSync(source.xlsxPath, destPath);
    const size = statSync(destPath).size;
    const missingFonts = source.missingFonts ?? [];
    logger.info('xlsx 公式重算完成', {
      inputPath,
      destPath,
      formulaCount: after.formulaCount,
      cachedCount: after.cachedCount,
      engine: source.engine,
    });
    return {
      filePath: destPath,
      size,
      formulaCount: after.formulaCount,
      preservedFormulas: after.formulaCount,
      cachedCount: after.cachedCount,
      ...(missingFonts.length > 0 ? { missingFonts } : {}),
    };
  } finally {
    source.cleanup();
  }
}

// ==================== 统一导出 / 打印能力（Phase 0+1） ====================

export type OfficeExportFormat =
  | 'pdf'
  | 'png'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'csv'
  | 'txt';

export interface ExportOfficeDocumentOptions extends OfficeExportOptions {
  /** 导出 PNG 的页码（1-based，默认 1） */
  page?: number;
  /** 导出 PNG 的分辨率（默认 144） */
  dpi?: number;
  /** xlsx → csv 或 xlsx/png 指定工作表 */
  sheet?: string;
  /** xlsx/png 指定 A1 区域（与 sheet 同时使用） */
  range?: string;
  /**
   * 仅 PDF 导出/打印：页范围（如 "1-3" / "1,4,7-9" / "all"）。
   * 指定后仅输出所选页；切片为矢量页复制（文字可选中，见 pdfPageOperations）。
   */
  pages?: string;
}

export interface OfficeDocumentExportResult {
  format: OfficeExportFormat;
  fileName: string;
  contentType: string;
  content: Buffer;
  bytes: number;
  pageCount?: number;
  missingFonts?: string[];
}

const EXPORT_FORMATS = new Set<OfficeExportFormat>([
  'pdf',
  'png',
  'docx',
  'xlsx',
  'pptx',
  'csv',
  'txt',
]);

const EXPORT_CONTENT_TYPES: Record<OfficeExportFormat, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
};

/** 各可编辑目标格式允许的源扩展名 */
const EXPORT_SOURCE_EXTS: Partial<
  Record<Exclude<OfficeExportFormat, 'pdf' | 'png'>, Set<string>>
> = {
  docx: new Set(['.docx', '.doc', '.odt']),
  xlsx: new Set(['.xlsx', '.xls', '.ods']),
  pptx: new Set(['.pptx', '.ppt', '.odp']),
  txt: new Set(['.docx', '.doc', '.odt', '.pptx', '.ppt', '.odp', '.txt']),
  csv: new Set(['.xlsx', '.csv']),
};

interface ConvertedSource {
  filePath: string;
  cleanup: () => void;
  missingFonts?: string[];
}

/** 通用格式转换：LibreOffice Kit 优先 → 系统 soffice headless 回退（参数数组，不经 shell） */
async function produceConvertedSource(
  inputPath: string,
  targetExt: string,
  options: OfficeExportOptions
): Promise<ConvertedSource> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_OFFICE_CONVERT_TIMEOUT_MS;
  const kit = resolveExportKit(options);
  if (kit) {
    try {
      const converted = await kitConvertOfficeDocument(inputPath, targetExt, {
        entry: kit,
        runner: options.kitRunner,
        timeoutMs,
      });
      return {
        filePath: converted.filePath,
        cleanup: converted.cleanup,
        missingFonts: converted.missingFonts,
      };
    } catch (err) {
      if (!isBackendUnavailable(err)) throw err;
      logger.warn('LibreOffice Kit 不可用，回退系统 soffice 转换', {
        inputPath,
        targetExt,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const sofficePath = options.sofficePath ?? resolveSofficePath() ?? '';
  if (!sofficePath || !existsSync(sofficePath)) {
    requireSofficePath(options);
  }
  const workDir = mkdtempSync(join(tmpdir(), 'liri-office-convert-'));
  const outDir = join(workDir, 'out');
  const profileDir = join(workDir, 'profile');
  mkdirSync(outDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });
  const cleanup = (): void => {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不覆盖转换结果
    }
  };
  try {
    const convertSpec =
      targetExt === 'txt' ? 'txt:Text (encoded):UTF8' : targetExt;
    const args = [
      '--headless',
      '--norestore',
      '--nologo',
      '--nolockcheck',
      `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
      '--convert-to',
      convertSpec,
      '--outdir',
      outDir,
      inputPath,
    ];
    const runner = options.runner ?? defaultOfficeConvertRunner;
    let execResult: Awaited<ReturnType<OfficeConvertRunner>>;
    try {
      execResult = await runner(sofficePath, args, timeoutMs);
    } catch (err) {
      throw mapExecError(err, '格式转换', inputPath);
    }
    if (execResult.code !== 0) {
      throw new DocumentRenderError(
        'RENDER_FAILED',
        `LibreOffice 格式转换失败：${execResult.stderr || `退出码 ${String(execResult.code)}`}`,
        {
          format: 'office',
          hint: '请确认文件未损坏/未加密且格式受支持。',
        }
      );
    }
    const expectedPath = join(
      outDir,
      `${basename(inputPath, extname(inputPath))}.${targetExt}`
    );
    if (!existsSync(expectedPath) || statSync(expectedPath).size === 0) {
      throw new DocumentRenderError(
        'RENDER_FAILED',
        `LibreOffice 未生成转换结果：${inputPath}`,
        { format: 'office' }
      );
    }
    return { filePath: expectedPath, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

function exportWorkbookSheetAsCsv(
  inputPath: string,
  sheetName?: string
): Buffer {
  const workbook = XLSX.read(readFileSync(inputPath), {
    type: 'buffer',
    cellDates: true,
  });
  const names = workbook.SheetNames;
  if (names.length === 0) {
    throw new DocumentRenderError(
      'RENDER_FAILED',
      `工作簿不包含任何工作表：${inputPath}`,
      { format: 'xlsx' }
    );
  }
  let target = sheetName?.trim();
  if (!target) {
    if (names.length > 1) {
      throw new DocumentRenderError(
        'RENDER_INVALID_ARGUMENT',
        '工作簿包含多个工作表，导出 CSV 需指定 sheet',
        { format: 'xlsx', hint: `可选工作表：${names.join('、')}` }
      );
    }
    target = names[0]!;
  }
  if (!names.includes(target)) {
    throw new DocumentRenderError(
      'RENDER_INVALID_ARGUMENT',
      `未找到工作表：${target}`,
      { format: 'xlsx', hint: `可选工作表：${names.join('、')}` }
    );
  }
  return Buffer.from(XLSX.utils.sheet_to_csv(workbook.Sheets[target]!), 'utf8');
}

function isSliceAllPages(spec: string | undefined): boolean {
  const raw = spec?.trim().toLowerCase() ?? '';
  return raw === '' || raw === 'all' || raw === '*';
}

/**
 * 按页范围切片 PDF：基于 pdf-lib 复制原页对象（矢量、文字可选中）。
 * 仅包含所选页；加密/损坏/越界映射为 DocumentRenderError，不产出假成功。
 */
async function slicePdfByPageRange(
  pdfPath: string,
  pagesSpec: string
): Promise<{ content: Buffer; pageCount: number }> {
  try {
    const sliced = await slicePdfPagesBuffer(readFileSync(pdfPath), pagesSpec);
    return { content: sliced.buffer, pageCount: sliced.pageCount };
  } catch (err) {
    if (err instanceof PdfPageOperationError) {
      if (err.code === 'ENCRYPTED') {
        throw new DocumentRenderError(
          'RENDER_ENCRYPTED',
          `PDF 已加密，无法按页切片：${pdfPath}`,
          { format: 'pdf', hint: '请先解除密码保护后重试。' }
        );
      }
      if (err.code === 'PAGE_RANGE_INVALID') {
        throw new DocumentRenderError(
          'RENDER_PAGE_RANGE_INVALID',
          err.message,
          {
            format: 'pdf',
            hint: '支持 "1-3" / "1,4,7-9" / "3-" / "all"。',
          }
        );
      }
      if (err.code === 'INVALID_ARGUMENT') {
        throw new DocumentRenderError('RENDER_INVALID_ARGUMENT', err.message, {
          format: 'pdf',
        });
      }
      throw new DocumentRenderError('RENDER_CORRUPT', err.message, {
        format: 'pdf',
        hint: '请确认 PDF 文件未损坏后重试。',
      });
    }
    throw err;
  }
}

/**
 * 统一 Office 导出入口（打印/预览/导出共用）。
 * - pdf：Office → PDF（Kit → soffice → Word COM）；PDF 输入原样返回；
 * - png：复用 renderService.renderDocument 渲染指定页；
 * - docx/xlsx/pptx/txt：同格式原样返回，其余经引擎转换；
 * - csv：xlsx 按 sheet 导出（多表必须指定），无需外部引擎。
 * 能力不可用/参数非法/转换失败均抛出 DocumentRenderError（调用方映射为结构化错误码）。
 */
export async function exportOfficeDocument(
  inputPath: string,
  formatInput: string = 'pdf',
  options: ExportOfficeDocumentOptions = {}
): Promise<OfficeDocumentExportResult> {
  const format = formatInput.trim().toLowerCase() as OfficeExportFormat;
  if (!EXPORT_FORMATS.has(format)) {
    throw new DocumentRenderError(
      'RENDER_UNSUPPORTED_FORMAT',
      `不支持的导出格式：${formatInput}（支持 pdf/png/docx/xlsx/pptx/csv/txt）`,
      { hint: '请传 pdf、png、docx、xlsx、pptx、csv 或 txt。' }
    );
  }
  if (!existsSync(inputPath)) {
    throw new DocumentRenderError(
      'RENDER_FILE_NOT_FOUND',
      `待导出文件不存在：${inputPath}`
    );
  }
  const ext = extname(inputPath).toLowerCase();
  const baseName = basename(inputPath, extname(inputPath));
  const fileName = `${baseName}.${format}`;
  const contentType = EXPORT_CONTENT_TYPES[format];

  if (format === 'pdf') {
    const pagesSpec = options.pages?.trim();
    if (ext === '.pdf') {
      if (isSliceAllPages(pagesSpec)) {
        const content = readFileSync(inputPath);
        return {
          format,
          fileName,
          contentType,
          content,
          bytes: content.length,
        };
      }
      const sliced = await slicePdfByPageRange(inputPath, pagesSpec!);
      return {
        format,
        fileName,
        contentType,
        content: sliced.content,
        bytes: sliced.content.length,
        pageCount: sliced.pageCount,
      };
    }
    if (!OFFICE_FORMATS.has(ext)) {
      throw new DocumentRenderError(
        'RENDER_UNSUPPORTED_FORMAT',
        `不支持导出 PDF 的源格式：${ext || '(无扩展名)'}`,
        { format: 'office', hint: '仅支持 Office 文档与 PDF 输入。' }
      );
    }
    const source = await produceExportPdfSource(inputPath, options);
    try {
      const content = readFileSync(source.pdfPath);
      if (!content.subarray(0, 5).equals(OFFICE_EXPORT_PDF_MAGIC)) {
        throw new DocumentRenderError(
          'RENDER_FAILED',
          `LibreOffice 输出不是有效 PDF：${inputPath}`,
          { format: 'office', hint: '请确认文件未损坏后重试。' }
        );
      }
      const missingFonts = source.missingFonts ?? [];
      if (!isSliceAllPages(pagesSpec)) {
        const sliced = await slicePdfByPageRange(source.pdfPath, pagesSpec!);
        return {
          format,
          fileName,
          contentType,
          content: sliced.content,
          bytes: sliced.content.length,
          pageCount: sliced.pageCount,
          ...(missingFonts.length > 0 ? { missingFonts } : {}),
        };
      }
      return {
        format,
        fileName,
        contentType,
        content,
        bytes: content.length,
        ...(missingFonts.length > 0 ? { missingFonts } : {}),
      };
    } finally {
      source.cleanup();
    }
  }

  if (format === 'png') {
    const page = options.page ?? 1;
    if (!Number.isInteger(page) || page < 1) {
      throw new DocumentRenderError(
        'RENDER_INVALID_ARGUMENT',
        `page 必须为正整数（收到 ${String(options.page)}）`
      );
    }
    const rendered = await renderDocument(inputPath, {
      pageRange: String(page),
      dpi: options.dpi ?? DEFAULT_DOCUMENT_RENDER_DPI,
      format: 'png',
      ...(options.sheet ? { sheet: options.sheet } : {}),
      ...(options.range ? { range: options.range } : {}),
      ...(options.sofficePath !== undefined
        ? { sofficePath: options.sofficePath }
        : {}),
      ...(options.runner ? { runner: options.runner } : {}),
      ...(options.kit !== undefined ? { kit: options.kit } : {}),
      ...(options.kitRunner ? { kitRunner: options.kitRunner } : {}),
      ...(options.wordComRunner
        ? { wordComRunner: options.wordComRunner }
        : {}),
      ...(options.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
    });
    const firstPage = rendered.pages[0];
    if (!firstPage) {
      throw new DocumentRenderError(
        'RENDER_FAILED',
        `未渲染出页面：${inputPath}（页码 ${page}）`,
        { format: 'office' }
      );
    }
    const content = readFileSync(firstPage.imagePath);
    const missingFonts = rendered.missingFonts ?? [];
    return {
      format,
      fileName,
      contentType,
      content,
      bytes: content.length,
      pageCount: rendered.totalPages,
      ...(missingFonts.length > 0 ? { missingFonts } : {}),
    };
  }

  if (format === 'csv') {
    if (ext === '.csv') {
      const content = readFileSync(inputPath);
      return { format, fileName, contentType, content, bytes: content.length };
    }
    if (ext !== '.xlsx') {
      throw new DocumentRenderError(
        'RENDER_UNSUPPORTED_FORMAT',
        `导出 CSV 仅支持 .xlsx / .csv 输入，收到：${ext || '(无扩展名)'}`,
        {
          format: 'office',
          hint: '请先用 file_convert 将旧格式表格转为 xlsx。',
        }
      );
    }
    const content = exportWorkbookSheetAsCsv(inputPath, options.sheet);
    return { format, fileName, contentType, content, bytes: content.length };
  }

  const allowedSources = EXPORT_SOURCE_EXTS[format];
  if (!allowedSources || !allowedSources.has(ext)) {
    throw new DocumentRenderError(
      'RENDER_UNSUPPORTED_FORMAT',
      `当前格式不支持导出 ${format}：${ext || '(无扩展名)'}`,
      {
        format: 'office',
        hint: `支持来源：${Array.from(allowedSources ?? []).join('/')}`,
      }
    );
  }
  if (ext === `.${format}`) {
    const content = readFileSync(inputPath);
    return { format, fileName, contentType, content, bytes: content.length };
  }
  const source = await produceConvertedSource(inputPath, format, options);
  try {
    const content = readFileSync(source.filePath);
    const missingFonts = source.missingFonts ?? [];
    return {
      format,
      fileName,
      contentType,
      content,
      bytes: content.length,
      ...(missingFonts.length > 0 ? { missingFonts } : {}),
    };
  } finally {
    source.cleanup();
  }
}
