/**
 * Office → PDF 导出 & xlsx 公式重算（2026-12-19，Phase 1 T1-4 / T1-5）。
 *
 * 复用既有 LibreOffice headless 适配器（`officeRenderAdapter`）：
 * - 不拼接 shell 字符串，统一 `execFile` 参数数组（可注入 runner 供单测）；
 * - 临时 profile/输出目录在受管 temp 内，结束清理；
 * - 缺失 LibreOffice 如实抛 `RENDER_BACKEND_UNAVAILABLE`；
 * - 导出 PDF 校验 `%PDF-` 签名；公式重算校验公式数量/保留情况，失败不落盘。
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
import { DEFAULT_OFFICE_CONVERT_TIMEOUT_MS } from '../../constants/mediaLimits';
import {
  defaultOfficeConvertRunner,
  convertOfficeToPdf,
  resolveSofficePath,
  type OfficeConvertRunner,
} from './officeRenderAdapter';
import { DocumentRenderError } from './renderErrors';

const logger = getLogger('media:doc:office-export');

const OFFICE_FORMATS = new Set(['.docx', '.xlsx', '.pptx']);
const OFFICE_EXPORT_PDF_MAGIC = Buffer.from('%PDF-');

export interface OfficeExportOptions {
  sofficePath?: string;
  timeoutMs?: number;
  runner?: OfficeConvertRunner;
}

export interface OfficeExportResult {
  filePath: string;
  size: number;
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
      `未找到 LibreOffice（soffice）${sofficePath ? `：${sofficePath}` : ''}`,
      {
        format: 'office',
        hint: '请安装 LibreOffice 后重试；也可先导出为 docx/xlsx/pptx 再处理。',
      }
    );
  }
  return sofficePath;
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
      `仅支持 Office 文档（docx/xlsx/pptx）导出 PDF，收到：${ext || '(无扩展名)'}`,
      { format: 'office' }
    );
  }

  const sofficePath = requireSofficePath(options);
  const destPath = resolveDestinationPath(inputPath, outputPath, '.pdf');
  mkdirSync(dirname(destPath), { recursive: true });

  const converted = await convertOfficeToPdf(inputPath, {
    sofficePath,
    timeoutMs: options.timeoutMs ?? DEFAULT_OFFICE_CONVERT_TIMEOUT_MS,
    runner: options.runner,
  });
  try {
    const header = readFileSync(converted.pdfPath).subarray(0, 5);
    if (!header.equals(OFFICE_EXPORT_PDF_MAGIC)) {
      throw new DocumentRenderError(
        'RENDER_FAILED',
        `LibreOffice 输出不是有效 PDF：${inputPath}`,
        { format: 'office', hint: '请确认文件未损坏后重试。' }
      );
    }
    copyFileSync(converted.pdfPath, destPath);
    const size = statSync(destPath).size;
    logger.info('Office → PDF 导出完成', {
      inputPath,
      destPath,
      size,
    });
    return { filePath: destPath, size };
  } finally {
    converted.cleanup();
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

/**
 * xlsx 公式重算（LibreOffice headless 另存后校验公式仍保留、缓存值存在）。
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
  if (extname(inputPath).toLowerCase() !== '.xlsx') {
    throw new DocumentRenderError(
      'RENDER_FAILED',
      `公式重算仅支持 .xlsx，收到：${inputPath}`,
      { format: 'office' }
    );
  }

  const sofficePath = requireSofficePath(options);
  const destPath = resolveDestinationPath(inputPath, outputPath, '.xlsx');
  mkdirSync(dirname(destPath), { recursive: true });

  const before = inspectWorkbookFormulas(readFileSync(inputPath));
  const workDir = mkdtempSync(join(tmpdir(), 'liri-office-recalc-'));
  const outDir = join(workDir, 'out');
  const profileDir = join(workDir, 'profile');
  mkdirSync(outDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });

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

    const after = inspectWorkbookFormulas(readFileSync(producedPath));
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

    copyFileSync(producedPath, destPath);
    const size = statSync(destPath).size;
    logger.info('xlsx 公式重算完成', {
      inputPath,
      destPath,
      formulaCount: after.formulaCount,
      cachedCount: after.cachedCount,
    });
    return {
      filePath: destPath,
      size,
      formulaCount: after.formulaCount,
      preservedFormulas: after.formulaCount,
      cachedCount: after.cachedCount,
    };
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不覆盖导出/重算结果
    }
  }
}
