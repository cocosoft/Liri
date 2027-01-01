import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
import * as fs from 'fs';
import * as path from 'path';
import { tmpdir } from 'os';
import { BaseTool } from '@openliri/tool-base';
import { ToolTag } from '@openliri/infra/utils/toolContract/Tool';
import { AppError } from '@openliri/infra/error/types';
import { ErrorCodes } from '@openliri/infra/error/ErrorCodes';
import type {
  ToolParam,
  ToolUseContext,
  ToolCallProgress,
  ToolResult,
} from '@openliri/infra/utils/toolContract';
import { createToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import { GLOBAL_OUTPUT_RECEIPT_NOTE } from './officeFileNaming';
import { PDF_OFFICE_FIDELITY_NOTE, convertPdfToOffice } from './pdfToOffice';
import { readFileAsMarkdown } from './officeContentSource';
import {
  generateOfficeDocument,
  isOfficeCLIAvailable,
} from './DocGenerateTool';
import { DocumentReadError } from '@openliri/infra/media/doc/documentReadService';
import { DocumentRenderError } from '@openliri/infra/media/doc/renderErrors';
import { resolveLanguage } from '@openliri/infra/system/i18n/languageProfiles';
import {
  truncateToolResult,
  MAX_TOOL_RESULT_CHARS,
} from '@openliri/infra/utils/toolResultTruncator';
import { z } from 'zod';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:FileConvertTool:FileConvertTool');

/**
 * 整形 `file_convert`（target_format=md）的返回：分段取回 + 源头截断 + 面向模型的取回指引。
 *
 * 2026-09-24 修复（台账 N-54 缺口 G-A/G-B）：此前 md 结果一旦超过工具结果上限即被
 * "头尾截断"，而 `newMessages` 只说"转换完成"、入参里也没有 offset/limit ⇒
 * 模型虽能从正文中间的标记看到截断，却**无法取回中段**，只能自建外部脚本
 * （python/pdfplumber）绕行（实机会话已验证）。
 * 现与 `file_read` 的 offset/limit **行语义对齐**（CS01：复用既有语义，不新造分页协议）。
 *
 * 分段模式**按上限收敛到整行**（不是"先切后截"）：真实 PDF 各页长度差异极大（实测 64 页
 * 用例中按平均行长推算的 limit 仍让 11 段里的 4 段超限），让模型猜一个安全 limit 只会白跑
 * 一轮；这里直接返回"装得下的整行 + 下一段起点"，模型无需猜数。
 */
export function shapeMarkdownResult(
  fullMarkdown: string,
  filePath: string,
  offset?: number,
  limit?: number
): { markdown: string; message: string } {
  const lines = fullMarkdown.split('\n');
  const totalLines = lines.length;

  if (fullMarkdown.trim().length === 0) {
    return {
      markdown: '',
      message:
        `未从 ${filePath} 提取到任何文本（可能是空文档、扫描件或纯图片）。` +
        '请不要重复调用 file_convert；PDF 请改用 media_pdf_extract(mode="vision", allowCloudUpload=true)（需审批）' +
        '或 document_render 渲染页面后识别。',
    };
  }

  if (offset !== undefined || limit !== undefined) {
    const startIdx = Math.max(0, (offset ?? 1) - 1);
    const requested = limit ?? totalLines;
    let endIdx = startIdx;
    let chars = 0;
    while (endIdx < totalLines && endIdx - startIdx < requested) {
      const add = lines[endIdx].length + (endIdx > startIdx ? 1 : 0);
      if (chars + add > MAX_TOOL_RESULT_CHARS) break;
      chars += add;
      endIdx++;
    }
    // 单行本身即超上限：至少返回该行（由 truncateToolResult 截断），否则原地空转
    if (endIdx === startIdx && startIdx < totalLines) endIdx = startIdx + 1;

    const raw = lines.slice(startIdx, endIdx).join('\n');
    const markdown = truncateToolResult(raw);
    const startLine = startIdx + 1;
    const range =
      startIdx >= totalLines
        ? `，offset=${startLine} 超出范围（全文共 ${totalLines} 行，本次无内容返回）`
        : `，当前返回第 ${startLine}-${endIdx} 行` +
          (markdown !== raw ? '（单行超过上限，已截断）' : '') +
          (endIdx < totalLines
            ? `，可继续用 offset=${endIdx + 1} 读取后续段落`
            : '');
    return {
      markdown,
      message: `转换完成: ${filePath} → Markdown（共 ${totalLines} 行）${range}`,
    };
  }

  const markdown = truncateToolResult(fullMarkdown);
  if (markdown === fullMarkdown) {
    return {
      markdown,
      message: `转换完成: ${filePath} → Markdown（共 ${totalLines} 行）`,
    };
  }

  return {
    markdown,
    message:
      `转换完成: ${filePath} → Markdown（共 ${totalLines} 行 / ${fullMarkdown.length} 字符）` +
      `——内容过长，已截断（仅保留头尾，中段丢弃）。` +
      `如需完整正文，请用 offset/limit 分段读取（如 offset=1），` +
      `工具会按上限自动返回整行并给出下一段起点。`,
  };
}

export class FileConvertTool extends BaseTool {
  override readonly name = TOOL_NAME_CONSTANTS.file_convert;

  /**
   * 出参契约（P1-3 A 档，2026-09-28）。
   *
   * 本工具出口的 `data` **恒为字符串**（成功分支传 Markdown / 提示文本，失败分支传错误说明 ——
   * 见各处 `createToolResult(<string>, …)`）⇒ 契约表达"**返回必须是字符串**"。
   * **刻意不断言非空**：空产物（如空文件的转换结果）合法。
   */
  outputSchema = z.string();

  /**
   * U-03（2026-10-20）：模型可见出参结构 —— 本工具 `data` **恒为字符串**（见上方 `outputSchema`
   * 与各处 `createToolResult(<string>, …)`），故用标量 `{ type: 'string' }` 表达
   * （`ToolSchema.output_schema` 已支持标量）。
   */
  override outputJsonSchema = {
    type: 'string',
    description:
      'md 模式：Markdown 正文（超长时已截断，可用 offset/limit 续取）；docx/pdf/xlsx 模式：转换/重算回执；失败：错误说明',
  };
  override readonly description =
    'Convert file to Markdown format, convert locally to .docx/.pdf/.pptx, convert PDF to Office (.docx/.xlsx/.pptx), or recalculate .xlsx formulas (no LLM involved). ' +
    'For local file conversion requests (e.g. html/md → Word, Office → PDF, xlsx formula recalculation), prefer this over doc_generate ' +
    'to avoid reciting long content through the model.' +
    '注意：产物落在全局输出目录（~/.pyapp/output/），不属于任何项目、不会登记到「成果」面板；' +
    '若该文件须归入某项目的交付物，请改用 write_project_file 写入该项目 output/。';

  override tags = [ToolTag.FILE];

  override readonly params: ToolParam[] = [
    {
      name: 'file_path',
      type: 'string',
      description: 'Path to the file to convert',
      required: true,
    },
    {
      name: 'format',
      type: 'string',
      description: 'Source format (optional, auto-detected if omitted)',
      required: false,
    },
    {
      name: 'target_format',
      type: 'string',
      enum: ['md', 'docx', 'pdf', 'xlsx', 'pptx'],
      description:
        'Target format: md (default, returns Markdown text); docx (converts locally to .docx file in output dir, no model tokens; PDF input reconstructs paragraphs/tables from the PDF text layer); pdf (Office docx/xlsx/pptx and legacy doc/xls/ppt/odt/ods/odp → PDF via LibreOffice Kit (preferred) or local LibreOffice, and Markdown/html/txt → rendered PDF with tables/flowcharts/formulas/code, saved to output dir); xlsx (.xlsx/.xls/.ods input: recalculate formulas via LibreOffice Kit (preferred) or local LibreOffice and save .xlsx to output dir; PDF input: extract each page into a worksheet with tables preserved as real cells); pptx (converts locally to .pptx; PDF input creates slides from PDF pages/tables)',
      required: false,
      default: 'md',
    },
    {
      name: 'offset',
      type: 'number',
      description:
        'Start line number (1-based) for segmented Markdown output; only applies when target_format=md. Use it to retrieve the middle/rest of a result that was reported as truncated.',
      required: false,
    },
    {
      name: 'limit',
      type: 'number',
      description:
        'Maximum number of lines to return for segmented Markdown output; only applies when target_format=md.',
      required: false,
    },
  ];
  override readonly aliases = ['convert', 'md'];
  override readonly searchHint =
    'Convert a file to Markdown/docx/pdf/pptx, convert PDF to Office, or recalculate xlsx formulas';

  override async execute(
    input: Record<string, unknown>,
    _context: ToolUseContext,
    onProgress?: ToolCallProgress<any>
  ): Promise<ToolResult<unknown>> {
    try {
      const filePath = path.resolve(input.file_path as string);

      if (!fs.existsSync(filePath)) {
        return createToolResult('', {
          failureKind: 'not_found',
          success: false,
          error: `文件不存在: ${filePath}`,
          output: `文件不存在: ${filePath}`,
          newMessages: [{ role: 'system', content: `文件不存在: ${filePath}` }],
        });
      }

      if (onProgress) {
        onProgress({
          toolUseID: 'file-convert-tool',
          data: {
            type: 'file_convert',
            filePath,
            isRunning: true,
            isComplete: false,
          },
        });
      }

      const targetFormat = (input.target_format as string) || 'md';
      const ext = path.extname(filePath).toLowerCase();

      // Office → PDF 导出（不经过 Markdown 重排，保留原版式）
      if (targetFormat === 'pdf') {
        const { exportOfficeToPdf } =
          await import('@openliri/infra/media/doc/officeExportService');
        // Markdown 源文件：先按富 Markdown 生成 docx（表格/流程图/公式/代码），再导出 PDF
        if (['.md', '.markdown', '.txt', '.html', '.htm'].includes(ext)) {
          const markdown = await readFileAsMarkdown(filePath);
          const tempDir = fs.mkdtempSync(
            path.join(tmpdir(), 'liri-fileconvert-')
          );
          try {
            const baseName = path.basename(filePath, path.extname(filePath));
            const outputDir = (
              await import('@openliri/infra/environment')
            ).resolveOutputDir();
            const cliAvailable = await isOfficeCLIAvailable();
            const language = resolveLanguage(undefined, markdown);
            const { result: docx } = await generateOfficeDocument(
              `${baseName}-md2pdf`,
              markdown,
              'docx',
              tempDir,
              cliAvailable,
              { language }
            );
            const pdfPath = path.join(outputDir, `${baseName}.pdf`);
            const exported = await exportOfficeToPdf(docx.filePath, pdfPath);
            if (onProgress) {
              onProgress({
                toolUseID: 'file-convert-tool',
                data: {
                  type: 'file_convert',
                  filePath,
                  targetFormat: 'pdf',
                  outputPath: exported.filePath,
                  isRunning: false,
                  isComplete: true,
                },
              });
            }
            const outMsg = `转换完成: ${filePath} → ${exported.filePath}（${(exported.size / 1024).toFixed(1)} KB）\n\n${GLOBAL_OUTPUT_RECEIPT_NOTE}`;
            logger.info('FileConvertTool: Markdown → PDF 成功', {
              filePath,
              outputPath: exported.filePath,
              size: exported.size,
            });
            return createToolResult(outMsg, {
              success: true,
              output: outMsg,
              newMessages: [{ role: 'system', content: outMsg }],
            });
          } finally {
            try {
              fs.rmSync(tempDir, { recursive: true, force: true });
            } catch {
              // @ignore-catch — 临时目录清理失败不掩盖主流程
            }
          }
        }
        const exported = await exportOfficeToPdf(filePath);
        if (onProgress) {
          onProgress({
            toolUseID: 'file-convert-tool',
            data: {
              type: 'file_convert',
              filePath,
              targetFormat: 'pdf',
              outputPath: exported.filePath,
              isRunning: false,
              isComplete: true,
            },
          });
        }
        const outMsg = `转换完成: ${filePath} → ${exported.filePath}（${(exported.size / 1024).toFixed(1)} KB）\n\n${GLOBAL_OUTPUT_RECEIPT_NOTE}`;
        logger.info('FileConvertTool: 本地导出 PDF 成功', {
          filePath,
          outputPath: exported.filePath,
          size: exported.size,
        });
        return createToolResult(outMsg, {
          success: true,
          output: outMsg,
          newMessages: [{ role: 'system', content: outMsg }],
        });
      }

      // PDF → 可编辑工作簿：每页一个工作表，表格按真实单元格重建
      if (targetFormat === 'xlsx') {
        if (ext === '.pdf') {
          return await this.convertPdfInput(filePath, 'xlsx', onProgress);
        }
        const { recalculateXlsxFormulas } =
          await import('@openliri/infra/media/doc/officeExportService');
        const recalculated = await recalculateXlsxFormulas(filePath);
        if (onProgress) {
          onProgress({
            toolUseID: 'file-convert-tool',
            data: {
              type: 'file_convert',
              filePath,
              targetFormat: 'xlsx',
              outputPath: recalculated.filePath,
              isRunning: false,
              isComplete: true,
            },
          });
        }
        const outMsg =
          `公式重算完成: ${filePath} → ${recalculated.filePath}` +
          `（公式 ${recalculated.preservedFormulas}/${recalculated.formulaCount}，缓存值 ${recalculated.cachedCount}，${(recalculated.size / 1024).toFixed(1)} KB）` +
          `\n\n${GLOBAL_OUTPUT_RECEIPT_NOTE}`;
        logger.info('FileConvertTool: xlsx 公式重算成功', {
          filePath,
          outputPath: recalculated.filePath,
          formulaCount: recalculated.formulaCount,
          cachedCount: recalculated.cachedCount,
        });
        return createToolResult(outMsg, {
          success: true,
          output: outMsg,
          newMessages: [{ role: 'system', content: outMsg }],
        });
      }

      // PDF → docx：按 PDF 文本层结构（段落/表格/页序）重建，避免表格退化成纯文本行
      if (targetFormat === 'docx' && ext === '.pdf') {
        return await this.convertPdfInput(filePath, 'docx', onProgress);
      }
      // pptx：PDF 走结构化分页；其他来源沿用 Markdown → 幻灯片
      if (targetFormat === 'pptx') {
        if (ext === '.pdf') {
          return await this.convertPdfInput(filePath, 'pptx', onProgress);
        }
        return await this.convertMarkdownToPptx(filePath, onProgress);
      }

      // 统一入口：文档格式走 infra 文档读取服务（与 doc_inspect / file_read 同源）；
      // 非文档格式（epub/zip 等）继续走 ConverterEngine。
      const result = { markdown: await readFileAsMarkdown(filePath) };

      if (targetFormat === 'docx') {
        const fullMarkdown = result.markdown;
        const outputDir = (
          await import('@openliri/infra/environment')
        ).resolveOutputDir();
        const baseName = path.basename(filePath, path.extname(filePath));
        const cliAvailable = await isOfficeCLIAvailable();
        const language = resolveLanguage(undefined, fullMarkdown);
        const { result: gen } = await generateOfficeDocument(
          baseName,
          fullMarkdown,
          'docx',
          outputDir,
          cliAvailable,
          { language }
        );

        if (onProgress) {
          onProgress({
            toolUseID: 'file-convert-tool',
            data: {
              type: 'file_convert',
              filePath,
              targetFormat: 'docx',
              outputPath: gen.filePath,
              isRunning: false,
              isComplete: true,
            },
          });
        }

        const outMsg = `转换完成: ${filePath} → ${gen.filePath}\n\n${GLOBAL_OUTPUT_RECEIPT_NOTE}`;
        logger.info('FileConvertTool: 本地转换 docx 成功', {
          filePath,
          outputPath: gen.filePath,
          size: fs.statSync(gen.filePath).size,
        });
        return createToolResult(outMsg, {
          success: true,
          output: outMsg,
          newMessages: [{ role: 'system', content: outMsg }],
        });
      }

      const offset = input.offset as number | undefined;
      const limit = input.limit as number | undefined;

      if (onProgress) {
        onProgress({
          toolUseID: 'file-convert-tool',
          data: {
            type: 'file_convert',
            filePath,
            isRunning: false,
            isComplete: true,
          },
        });
      }

      // 源头截断 + 分段取回：docx 等大文件转换结果可达 800KB+，直接进上下文/持久化
      // 会推高内存峰值触发 GC 停摆（事件循环阻塞 70s → 任务中断）。
      // 整形（截断 / 分段 / 取回指引）见 shapeMarkdownResult。
      const { markdown, message } = shapeMarkdownResult(
        result.markdown,
        filePath,
        offset,
        limit
      );

      // 2026-12-18（T-03 / D-08）：取回指引必须进入模型可见载荷（data），
      // 不能只写在 `newMessages`（chat 侧模型消息只读 `data`/`error`）。
      const payload =
        markdown.length > 0
          ? `${markdown}\n\n———\n[file_convert] ${message}`
          : message;

      return createToolResult(payload, {
        success: true,
        output: payload,
        newMessages: [{ role: 'system', content: message }],
      });
    } catch (error) {
      const isUnsupported =
        (error instanceof AppError &&
          error.code === String(ErrorCodes.UNSUPPORTED_FORMAT.code)) ||
        (error instanceof DocumentReadError &&
          (error.code === 'DOC_UNSUPPORTED_FORMAT' ||
            error.code === 'DOC_MISSING_DEPENDENCY'));
      const prefix = isUnsupported ? '格式不支持' : '转换失败';
      const msg = error instanceof Error ? error.message : String(error);
      const renderError = error instanceof DocumentRenderError ? error : null;
      const hint =
        renderError?.hint ??
        (error instanceof DocumentReadError
          ? isUnsupported
            ? `当前无法转换该文件（${msg}）。请如实告知用户；不要改用脚本自行解析该格式。`
            : `${msg}。请按提示处理后再试。`
          : undefined);
      const failureKind =
        renderError?.code === 'RENDER_BACKEND_UNAVAILABLE'
          ? 'env_unavailable'
          : 'tool_error';

      return createToolResult(msg, {
        failureKind,
        success: false,
        error: msg,
        output: msg,
        ...(hint || renderError
          ? {
              metadata: {
                ...(hint ? { hint } : {}),
                ...(renderError ? { errorCode: renderError.code } : {}),
              },
            }
          : {}),
        newMessages: [{ role: 'system', content: `${prefix}: ${msg}` }],
      });
    }
  }

  private async convertPdfInput(
    filePath: string,
    target: 'docx' | 'xlsx' | 'pptx',
    onProgress?: ToolCallProgress<any>
  ): Promise<ToolResult<unknown>> {
    const converted = await convertPdfToOffice(filePath, target);
    if (onProgress) {
      onProgress({
        toolUseID: 'file-convert-tool',
        data: {
          type: 'file_convert',
          filePath,
          targetFormat: target,
          outputPath: converted.filePath,
          isRunning: false,
          isComplete: true,
        },
      });
    }
    const outMsg =
      `转换完成: ${filePath} → ${converted.filePath}` +
      `（${converted.pageCount} 页，${converted.tableCount} 个表格，${(converted.size / 1024).toFixed(1)} KB；${PDF_OFFICE_FIDELITY_NOTE}）` +
      `\n\n${GLOBAL_OUTPUT_RECEIPT_NOTE}`;
    logger.info(`FileConvertTool: PDF → ${target} 成功`, {
      filePath,
      outputPath: converted.filePath,
      pageCount: converted.pageCount,
      tableCount: converted.tableCount,
      size: converted.size,
    });
    return createToolResult(outMsg, {
      success: true,
      output: outMsg,
      newMessages: [{ role: 'system', content: outMsg }],
    });
  }

  private async convertMarkdownToPptx(
    filePath: string,
    onProgress?: ToolCallProgress<any>
  ): Promise<ToolResult<unknown>> {
    const fullMarkdown = await readFileAsMarkdown(filePath);
    const outputDir = (
      await import('@openliri/infra/environment')
    ).resolveOutputDir();
    const baseName = path.basename(filePath, path.extname(filePath));
    const cliAvailable = await isOfficeCLIAvailable();
    const language = resolveLanguage(undefined, fullMarkdown);
    const { result: gen } = await generateOfficeDocument(
      baseName,
      fullMarkdown,
      'pptx',
      outputDir,
      cliAvailable,
      { language }
    );
    if (onProgress) {
      onProgress({
        toolUseID: 'file-convert-tool',
        data: {
          type: 'file_convert',
          filePath,
          targetFormat: 'pptx',
          outputPath: gen.filePath,
          isRunning: false,
          isComplete: true,
        },
      });
    }
    const outMsg = `转换完成: ${filePath} → ${gen.filePath}\n\n${GLOBAL_OUTPUT_RECEIPT_NOTE}`;
    logger.info('FileConvertTool: 本地转换 pptx 成功', {
      filePath,
      outputPath: gen.filePath,
      size: fs.statSync(gen.filePath).size,
    });
    return createToolResult(outMsg, {
      success: true,
      output: outMsg,
      newMessages: [{ role: 'system', content: outMsg }],
    });
  }

  /**
   * 混合工具风险分档（2026-12-21，真机审批问题）：此前 `TOOL_EFFECTS.file_convert` 为 `none`
   * 而 `isReadOnly({target_format:'pdf'}) === false` ⇒ 派生为 `undeclared` ⇒ 每次导出 PDF
   * 都弹审批卡。现按目标格式显式声明：md 只读；docx/pdf/xlsx/pptx 写全局输出目录（本地写）。
   */
  override riskClassFor(input: Record<string, unknown>): 'read' | 'write' {
    const target = (input?.target_format as string) || 'md';
    return ['docx', 'pdf', 'xlsx', 'pptx'].includes(target) ? 'write' : 'read';
  }

  override isReadOnly(input?: Record<string, unknown>): boolean {
    // md 模式只读返回文本；docx/pdf/xlsx/pptx 模式写入 output 目录（AI 产出区），按非只读标记
    return !['docx', 'pdf', 'xlsx', 'pptx'].includes(
      (input?.target_format as string) || 'md'
    );
  }

  override isConcurrencySafe(): boolean {
    return true;
  }

  override userFacingName(input?: Partial<Record<string, unknown>>): string {
    const filePath = (input?.file_path as string) || '';
    return filePath ? `Convert: ${filePath}` : this.name;
  }
}
