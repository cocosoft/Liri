import { DEFAULT_LOCALE, TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * DocGenerateTool — 文档生成工具
 * 利用 officecli (create + add + save) 生成 Office 文件到 output 目录
 * 管线：用户数据 → Handlebars 渲染 → officecli 分格式填充 → .docx/.xlsx/.pptx
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  statSync,
  writeFileSync,
} from 'fs';
import { join, resolve } from 'path';
import { validateOoxmlBuffer } from '@openliri/infra/media/doc/officeOoxmlValidation';
import { buildDocumentVisualCheckHint } from '@openliri/infra/media/doc/visualCheckHint';
import { renderGeneratedDocumentVisualCheck } from '@openliri/infra/media/doc/documentVisualCheck';
import type { ToolResultImage } from '@openliri/infra/utils/toolContract/ToolResult';

import { BaseTool } from '@openliri/tool-base';
import type {
  ToolResult,
  ToolUseContext,
  ToolParam,
} from '@openliri/infra/utils/toolContract/Tool';

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import {
  resolveLanguage,
  type LangKey,
} from '@openliri/infra/system/i18n/languageProfiles';
import { createWithOfficeCLI, isOfficeCLIAvailable } from './officeCliDocument';
import { readFileAsMarkdown } from './officeContentSource';
import {
  createNativeDocx,
  createNativeXlsx,
  createNativePptx,
  createNativeHtml,
  countPptxSlides,
} from './nativeOfficeGenerators';
import {
  sanitizeOfficeFileName as sanitizeFileName,
  GLOBAL_OUTPUT_RECEIPT_NOTE,
} from './officeFileNaming';

export { createWithOfficeCLI, isOfficeCLIAvailable };
export {
  createNativeDocx,
  createNativeXlsx,
  createNativePptx,
  createNativeHtml,
  countPptxSlideEntries,
  countPptxSlides,
} from './nativeOfficeGenerators';

const logger = getLogger('tools:DocGenerateTool');

/** 支持的文档类型（html 为原生生成，不依赖 officecli） */
const VALID_TYPES = ['docx', 'xlsx', 'pptx', 'html'] as const;
type DocType = (typeof VALID_TYPES)[number];

/** 生成产物的 OOXML 结构校验结果（对齐 dsh 的生成后校验闭环） */
export interface GeneratedOoxmlCheck {
  valid: boolean;
  blocking: string[];
  advisory: string[];
}

/**
 * 校验已生成的 OOXML 文件结构（docx/xlsx/pptx）。
 * blocking 表示文件结构损坏/无法打开；advisory 仅提示、不影响交付。
 */
export function validateGeneratedOoxmlFile(
  filePath: string,
  format: 'docx' | 'xlsx' | 'pptx'
): GeneratedOoxmlCheck {
  const result = validateOoxmlBuffer(readFileSync(filePath), { format });
  const formatIssue = (issue: {
    code: string;
    message: string;
    part?: string;
  }) => `${issue.code}${issue.part ? `@${issue.part}` : ''}：${issue.message}`;
  return {
    valid: result.valid,
    blocking: result.issues
      .filter((issue) => issue.severity === 'blocking')
      .map(formatIssue),
    advisory: result.issues
      .filter((issue) => issue.severity === 'advisory')
      .map(formatIssue),
  };
}

/** 工具输入参数 */
interface DocGenerateInput {
  title: string;
  content?: string;
  /** 本地文件路径：内容从该文件读取（content 为空时生效）。避免模型复述长内容（0 输出 token、不截断） */
  content_file?: string;
  type?: DocType;
  template?: string;
  /** 文档语言（如 zh-CN / en-US），未传则按 通用设置→系统→内容 解析 */
  language?: string;
  /** 全局字体名称（原生 docx 生成时写入 styles，如 微软雅黑/宋体） */
  fontName?: string;
  /** 正文字号（pt，仅原生 docx 生成生效，默认 10.5） */
  fontSize?: number;
  /** 生成后自动渲染第 1 页并附图（仅 docx/xlsx/pptx；默认 false） */
  visual_check?: boolean;
  /** 生成后自动导出 PDF（仅 docx/xlsx/pptx；默认 false；缺引擎时如实说明未执行） */
  export_pdf?: boolean;
}

/** 工具输出 */
interface DocGenerateOutput {
  fileName: string;
  filePath: string;
  type: DocType;
  size: number;
  /** `export_pdf=true` 且导出成功时的 PDF 绝对路径（阶段 3） */
  pdfPath?: string;
  /** `export_pdf=true` 但未导出时的原因（如缺少 LibreOffice/Word COM 引擎） */
  pdfSkippedReason?: string;
}

/** 测试注入依赖（默认走真实实现） */
export interface DocGenerateToolDeps {
  exportPdf?: (
    filePath: string
  ) => Promise<{ content: Buffer; bytes: number; missingFonts?: string[] }>;
}

/**
 * U-03（2026-10-19）：`doc_generate` 的**模型可见出参结构**（JSON Schema），
 * 与 `DocGenerateOutput` 逐字段对齐（失败分支无 `data` 载荷）。
 */
const DOC_GENERATE_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    fileName: { type: 'string', description: '生成的文件名（含扩展名）' },
    filePath: { type: 'string', description: '文件的完整路径' },
    type: {
      type: 'string',
      enum: [...VALID_TYPES],
      description: '文档格式：docx / xlsx / pptx / html',
    },
    size: { type: 'number', description: '文件大小（字节）' },
    pdfPath: {
      type: 'string',
      description: '导出 PDF 的路径（export_pdf=true 且导出成功时存在）',
    },
    pdfSkippedReason: {
      type: 'string',
      description:
        'export_pdf=true 但未导出 PDF 时的原因（如缺少 LibreOffice/Word COM 引擎）',
    },
  },
  required: ['fileName', 'filePath', 'type', 'size'],
};

/**
 * officecli 生成 + 空壳校验 + 失败回退原生（2026-12-08）。
 *
 * `cliFailureFallback=true` 表示「officecli 可用但生成失败/空壳」——
 * 与「officecli 未安装」区分，用于给出不同的提示文案。
 */
export async function generateOfficeDocument(
  title: string,
  content: string,
  type: 'docx' | 'xlsx' | 'pptx',
  outputDir: string,
  cliAvailable: boolean,
  opts: { language: LangKey; fontName?: string; fontSize?: number }
): Promise<{
  result: { fileName: string; filePath: string };
  cliFailureFallback: boolean;
}> {
  const buildNative = (): { fileName: string; filePath: string } => {
    if (type === 'docx') {
      return createNativeDocx(title, content, outputDir, {
        fontName: opts.fontName,
        fontSize: opts.fontSize,
        language: opts.language,
      });
    }
    if (type === 'xlsx') {
      return createNativeXlsx(title, content, outputDir, {
        language: opts.language,
      });
    }
    return createNativePptx(title, content, outputDir, {
      language: opts.language,
    });
  };

  if (!cliAvailable) {
    logger.info(`DocGenerateTool: officecli 不可用，使用原生 ${type} 生成`, {
      lang: opts.language,
    });
    return { result: buildNative(), cliFailureFallback: false };
  }

  try {
    const result = await createWithOfficeCLI(title, content, type, outputDir);
    // 空壳防线（2026-12-08）：pptx 容器存在但零幻灯片 ⇒ 视为失败并回退原生生成。
    // 真机实证：officecli 全部 add 失败仍 save 成功，产出 8.9KB 无 slide 的 pptx。
    if (type === 'pptx' && countPptxSlides(result.filePath) === 0) {
      throw new Error('officecli 生成的 pptx 不含任何幻灯片（空壳）');
    }
    return { result, cliFailureFallback: false };
  } catch (err) {
    logger.warn('DocGenerateTool: officecli 生成失败或产物为空，回退原生生成', {
      type,
      error: err instanceof Error ? err.message : String(err),
    });
    return { result: buildNative(), cliFailureFallback: true };
  }
}

/**
 * 回退方案：生成 Markdown 文件（officecli 不可用时）
 */
function createFallbackMarkdown(
  title: string,
  content: string,
  type: DocType,
  outputDir: string
): { fileName: string; filePath: string } {
  const safeName = sanitizeFileName(title);

  if (!existsSync(outputDir)) {
    mkdirSync(outputDir, { recursive: true });
  }

  const extMap: Record<DocType, string> = {
    docx: '.doc.md',
    xlsx: '.xls.md',
    pptx: '.ppt.md',
    html: '.html.md',
  };
  const ext = extMap[type] || '.md';
  const fileName = `${safeName}${ext}`;
  const filePath = join(outputDir, fileName);

  const header = `<!-- officecli 不可用，此文件为降级 Markdown 格式。安装 officecli 后可生成 .${type} 文件。-->\n\n`;
  writeFileSync(filePath, header + content, 'utf-8');

  logger.info('文档已通过 Markdown 回退方案生成（officecli 不可用）', {
    fileName,
    type,
  });

  return { fileName, filePath };
}

export class DocGenerateTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.doc_generate;

  /** 条件必填（2026-11-23）：content 与 content_file 至少给一个（二者皆空 ⇒ 空文档） */
  override requiredAnyOf = [['content'], ['content_file']] as const;

  constructor(private readonly deps: DocGenerateToolDeps = {}) {
    super();
    logger.info('DocGenerateTool 已实例化（将在 AI 工具列表中可见）');
  }

  /** 即使 officecli 不可用也启用（有原生回退方案） */
  override isEnabled(): boolean {
    return true;
  }

  description =
    '创建并填充 Office 文档（.docx/.xlsx/.pptx）或 HTML 页面（.html）。' +
    '当用户要求"创建文档"、"生成周报"、"写一份会议纪要"、"导出为 docx"、"导出为 html"时必须调用此工具。' +
    '传入 Markdown 格式的内容（标题 # ## ###、列表 -、段落、表格 |），自动生成格式化的文档。' +
    '内容已存在于本地文件时（如用户给的 html/md/txt 文档），必须优先传 content_file 路径而非复述长内容，' +
    '工具直接从文件读取，避免长内容截断与巨量 token 消耗。' +
    'type 参数默认 docx；template 可为内置模板（weekly-report / meeting-minutes / tech-design / prd）或已安装的远程模板名。' +
    '注意：产物落在**全局输出目录**（~/.pyapp/output/），不属于任何项目、不会登记到「成果」面板；' +
    '若该文档须归入某项目的交付物，请改用 write_project_file 写入该项目 output/。';

  /** U-03（2026-10-19）：模型可见出参结构（fileName/filePath/type/size） */
  override outputJsonSchema = DOC_GENERATE_OUTPUT_JSON_SCHEMA;

  params: ToolParam[] = [
    {
      name: 'title',
      type: 'string',
      description: '文档标题，同时用作文件名',
      required: true,
    },
    {
      name: 'content',
      type: 'string',
      description:
        '文档正文内容，支持 Markdown 格式（标题、列表、粗体、表格等）。与 content_file 二选一',
      required: false,
    },
    {
      name: 'content_file',
      type: 'string',
      description:
        '本地文件路径（html/md/txt 等），内容从该文件读取。适用于内容已存在于磁盘的场景，' +
        '避免模型复述长内容导致截断与 token 浪费。与 content 二选一',
      required: false,
    },
    {
      name: 'type',
      type: 'string',
      enum: ['docx', 'xlsx', 'pptx', 'html'],
      description:
        '文档类型：docx（Word文档）、xlsx（Excel表格）、pptx（演示文稿）、html（网页）。默认 docx',
      required: false,
      default: 'docx',
    },
    {
      name: 'language',
      type: 'string',
      description:
        '文档语言（BCP-47，如 zh-CN / en-US / ja-JP）。未传时依次按 通用设置语言 → 系统语言 → 内容检测 自动解析；用于选择默认字体、lang 标记与 PDF 字体',
      required: false,
    },
    {
      name: 'template',
      type: 'string',
      enum: ['weekly-report', 'meeting-minutes', 'tech-design', 'prd'],
      description:
        '模板名称（可选）：内置 weekly-report 周报 / meeting-minutes 会议纪要 / tech-design 技术设计 / prd 产品需求文档，或已安装的远程模板名',
      required: false,
    },
    {
      name: 'fontName',
      type: 'string',
      description:
        '全局字体名称（仅 officecli 不可用时的原生 docx 生成生效），如 微软雅黑/宋体/黑体。默认内置中文字体「宋体」',
      required: false,
      default: '宋体',
    },
    {
      name: 'fontSize',
      type: 'number',
      description:
        '正文字号（pt，仅 officecli 不可用时的原生 docx 生成生效），范围 8~72，默认 10.5',
      required: false,
      default: 10.5,
    },
    {
      name: 'visual_check',
      type: 'boolean',
      description:
        '生成后是否自动渲染第 1 页并把页面图附到工具结果，便于直接检查版式（默认 false；仅 docx/xlsx/pptx 生效；需要本机 LibreOffice Kit/soffice/Word COM，缺少引擎时如实说明不伪造图）',
      required: false,
      default: false,
    },
    {
      name: 'export_pdf',
      type: 'boolean',
      description:
        '生成后是否自动导出 PDF（默认 false；仅 docx/xlsx/pptx 生效；复用统一导出能力，缺少 LibreOffice/Word COM 等引擎时如实说明未执行，不伪造）',
      required: false,
      default: false,
    },
  ];

  async execute(
    input: Record<string, unknown>,
    context: ToolUseContext
  ): Promise<ToolResult> {
    logger.info('========================================', {});
    logger.info('DocGenerateTool.execute() 被 AI 调用！', {
      inputKeys: Object.keys(input),
    });
    logger.info('========================================', {});

    try {
      const params = input as unknown as DocGenerateInput;

      // 参数校验
      if (!params.title || typeof params.title !== 'string') {
        logger.warn('DocGenerateTool: 参数 title 无效', {
          title: params.title,
        });
        return {
          success: false,
          failureKind: 'tool_error',
          error: '参数 title 是必需的，且必须为字符串',
        };
      }

      // content 与 content_file 至少提供一个
      const hasContent =
        typeof params.content === 'string' && params.content.trim().length > 0;
      const hasContentFile =
        typeof params.content_file === 'string' &&
        params.content_file.trim().length > 0;
      if (!hasContent && !hasContentFile) {
        logger.warn('DocGenerateTool: 参数 content/content_file 均缺失');
        return {
          success: false,
          failureKind: 'tool_error',
          error:
            '参数 content 或 content_file 必须提供一个（content 为 Markdown 正文，content_file 为本地文件路径）',
        };
      }

      // content_file 路径：从磁盘读取内容（0 输出 token、不占上下文、不截断）。
      // html/md/txt/docx 等经 ConverterEngine 统一转为 Markdown 后走既有生成管线。
      let contentFromFile: string | null = null;
      if (!hasContent && hasContentFile) {
        const sourcePath = resolve(params.content_file as string);
        if (!existsSync(sourcePath)) {
          logger.warn('DocGenerateTool: content_file 不存在', { sourcePath });
          return {
            success: false,
            failureKind: 'not_found',
            error: `content_file 指定的文件不存在: ${sourcePath}`,
          };
        }
        try {
          contentFromFile = await readFileAsMarkdown(sourcePath);
          logger.info('DocGenerateTool: content_file 读取成功', {
            sourcePath,
            length: contentFromFile.length,
          });
        } catch (error) {
          logger.warn('DocGenerateTool: content_file 读取失败', {
            sourcePath,
            error: String(error),
          });
          return {
            success: false,
            failureKind: 'tool_error',
            error: `content_file 读取失败: ${sourcePath}（${error instanceof Error ? error.message : String(error)}）`,
          };
        }
      }

      const docType: DocType =
        params.type && VALID_TYPES.includes(params.type as DocType)
          ? (params.type as DocType)
          : 'docx';

      // 渲染模板（如果指定了模板）
      let finalContent = contentFromFile ?? params.content ?? '';
      let finalTitle = params.title;

      if (params.template) {
        try {
          const { TemplateEngine } =
            await import('@openliri/office/doc/template/TemplateEngine');
          const engine = new TemplateEngine();
          const rendered = engine.render(params.template, {
            title: params.title,
            // 使用已解析后的正文（content_file 场景也已在上面读入），模板不再忽略文件内容
            content: finalContent,
            date: new Date().toLocaleDateString(DEFAULT_LOCALE),
            author: 'Liri AI',
          });
          finalContent = rendered;
          // 使用模板名作为标题后缀
          const templateDisplay =
            engine.getTemplate(params.template)?.displayName || params.template;
          finalTitle = `${params.title} - ${templateDisplay}`;
        } catch (err) {
          logger.warn('模板渲染失败', {
            template: params.template,
            error: String(err),
          });
          return {
            success: false,
            failureKind: 'tool_error',
            error: `模板渲染失败：${String(err)}`,
          };
        }
      }

      // 获取输出目录
      const { resolveOutputDir } = await import('@openliri/infra/environment');
      const outputDir = resolveOutputDir();

      const officecliAvailable = await isOfficeCLIAvailable();
      logger.info('DocGenerateTool: 输出目录', {
        outputDir,
        exists: existsSync(outputDir),
        title: finalTitle,
        type: docType,
        contentLength: finalContent.length,
        officecliAvailable,
      });

      let result: { fileName: string; filePath: string };
      /** officecli 路径失败/空壳后回退原生生成（用于提示文案，区别于「未安装」） */
      let cliFailureFallback = false;

      // 多语言解析：工具参数 language → 通用设置 → 系统语言 → 内容检测（收敛到表内 key）
      const lang = resolveLanguage(
        typeof params.language === 'string' ? params.language : undefined,
        finalContent
      );
      const fontNameOpt =
        typeof params.fontName === 'string' ? params.fontName : undefined;
      const fontSizeOpt =
        typeof params.fontSize === 'number' ? params.fontSize : undefined;

      // 检测 officecli 可用性，选择生成路径（复用上方探测结果，避免二次 spawn）
      const cliAvailable = officecliAvailable;
      if (docType === 'html') {
        // html 不依赖 officecli，始终走原生生成
        logger.info('DocGenerateTool: 使用原生 html 生成', { lang });
        result = createNativeHtml(finalTitle, finalContent, outputDir, {
          language: lang,
        });
      } else if (
        docType === 'docx' ||
        docType === 'xlsx' ||
        docType === 'pptx'
      ) {
        if (cliAvailable) logger.info('DocGenerateTool: 使用 officecli 路径');
        const generated = await generateOfficeDocument(
          finalTitle,
          finalContent,
          docType,
          outputDir,
          cliAvailable,
          { language: lang, fontName: fontNameOpt, fontSize: fontSizeOpt }
        );
        result = generated.result;
        cliFailureFallback = generated.cliFailureFallback;
      } else {
        // 理论不可达（type 仅 docx/xlsx/pptx/html），保留 Markdown 降级兜底
        logger.info('DocGenerateTool: officecli 不可用，使用 Markdown 回退');
        result = createFallbackMarkdown(
          finalTitle,
          finalContent,
          docType,
          outputDir
        );
      }

      // 验证文件确实已生成
      if (!existsSync(result.filePath)) {
        logger.error('DocGenerateTool: 文件未生成！', {
          expectedPath: result.filePath,
          expectedName: result.fileName,
        });
        return {
          success: false,
          failureKind: 'tool_error',
          error: `文件未能成功生成：${result.fileName}`,
        };
      }

      // 获取文件大小
      const size = statSync(result.filePath).size;

      // 生成后 OOXML 结构校验（docx/xlsx/pptx）：
      // blocking ⇒ 阻止交付并清理损坏文件；advisory ⇒ 在结果中如实提示
      let ooxmlAdvisoryNote = '';
      if (docType !== 'html') {
        const check = validateGeneratedOoxmlFile(result.filePath, docType);
        if (!check.valid) {
          logger.error('DocGenerateTool: 产物结构校验失败', {
            filePath: result.filePath,
            format: docType,
            blocking: check.blocking,
          });
          try {
            unlinkSync(result.filePath);
          } catch {
            // @ignore-catch — 清理失败不掩盖结构校验的主错误
          }
          return {
            success: false,
            failureKind: 'tool_error',
            error: `生成的 ${docType} 结构校验失败（${result.fileName}）：${check.blocking.join('; ')}`,
          };
        }
        if (check.advisory.length > 0) {
          ooxmlAdvisoryNote = `\n\n⚠️ 结构校验提示（不影响打开）：${check.advisory
            .slice(0, 5)
            .join('; ')}${check.advisory.length > 5 ? ' …' : ''}`;
        }
      }

      // 空壳终检（2026-12-08）：无论走哪条路径，pptx 必须真的含幻灯片。
      // 0 张幻灯片 ⇒ 返回失败并清理空壳，禁止「看起来成功」的交付。
      if (docType === 'pptx') {
        const slideCount = countPptxSlides(result.filePath);
        if (slideCount === 0) {
          logger.error('DocGenerateTool: pptx 产物为空壳（0 张幻灯片）', {
            filePath: result.filePath,
            size,
          });
          try {
            unlinkSync(result.filePath);
          } catch {
            /* 清理失败不掩盖主错误 */
          }
          return {
            success: false,
            failureKind: 'tool_error',
            error: `pptx 生成失败：产物不含任何幻灯片（${result.fileName}）。请安装 officecli 或检查内容格式。`,
          };
        }
        logger.info('DocGenerateTool: pptx 幻灯片校验通过', { slideCount });
      }

      logger.info('DocGenerateTool: 文档生成成功！', {
        fileName: result.fileName,
        filePath: result.filePath,
        type: docType,
        sizeKB: (size / 1024).toFixed(1),
      });

      const data: DocGenerateOutput = {
        fileName: result.fileName,
        filePath: result.filePath,
        type: docType,
        size,
      };

      // officecli 不可用时的提示信息（docx/xlsx/pptx 均走内置原生生成；html 无此提示）
      const cliNote =
        docType === 'html'
          ? ''
          : cliFailureFallback
            ? '\n\n⚠️ officecli 生成失败或产物为空，已改用内置原生生成器。若格式不完整，请检查 officecli 安装与版本。'
            : cliAvailable
              ? ''
              : '\n\n⚠️ officecli 未安装，已使用内置原生生成器生成 .docx/.xlsx/.pptx。安装 officecli 可获得更丰富的格式支持。';
      let visualCheckImages: ToolResultImage[] = [];
      let visualCheckNote =
        docType === 'html' ? '' : buildDocumentVisualCheckHint(result.filePath);
      if (docType !== 'html' && params.visual_check === true) {
        const check = await renderGeneratedDocumentVisualCheck(
          result.filePath,
          { sessionId: context.sessionId }
        );
        visualCheckImages = check.images;
        visualCheckNote = check.note;
      }

      // 阶段 3（2026-12-25）：可选自动导出 PDF（同一导出能力层；缺引擎如实说明未执行）
      let pdfPath: string | undefined;
      let pdfSkippedReason: string | undefined;
      let pdfNote = '';
      if (params.export_pdf === true) {
        if (docType === 'html') {
          pdfSkippedReason = 'html 格式不支持自动导出 PDF';
          pdfNote = `\n\nPDF 导出未执行：${pdfSkippedReason}`;
        } else {
          try {
            const exporter =
              this.deps.exportPdf ??
              (async (inputPath: string) => {
                const { exportOfficeDocument } = await import(
                  '@openliri/infra/media/doc/officeExportService'
                );
                return exportOfficeDocument(inputPath, 'pdf');
              });
            const exported = await exporter(result.filePath);
            const pdfDest = join(
              outputDir,
              `${result.fileName.replace(/\.[^.]+$/, '')}.pdf`
            );
            writeFileSync(pdfDest, exported.content);
            pdfPath = pdfDest;
            pdfNote = `\n\nPDF 已导出：${pdfDest}（${(exported.bytes / 1024).toFixed(1)} KB）`;
          } catch (pdfError) {
            pdfSkippedReason =
              pdfError instanceof Error ? pdfError.message : String(pdfError);
            pdfNote = `\n\nPDF 导出未执行：${pdfSkippedReason}`;
            logger.warn('DocGenerateTool: PDF 导出未执行', {
              filePath: result.filePath,
              error: pdfSkippedReason,
            });
          }
        }
      }

      const finalData: DocGenerateOutput = {
        ...data,
        ...(pdfPath ? { pdfPath } : {}),
        ...(pdfSkippedReason ? { pdfSkippedReason } : {}),
      };

      return {
        success: true,
        data: finalData,
        output: `文档已生成：${result.fileName}（${(size / 1024).toFixed(1)} KB，格式：${docType}）${cliNote}${ooxmlAdvisoryNote}${pdfNote}${visualCheckNote}\n\n${GLOBAL_OUTPUT_RECEIPT_NOTE}`,
        ...(visualCheckImages.length > 0 ? { images: visualCheckImages } : {}),
      };
    } catch (error) {
      await handleError(error, {
        module: 'tools:docGenerate',
        action: '文档生成失败',
      });
      return {
        success: false,
        failureKind: 'tool_error',
        error: `文档生成失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}

/**
 * 创建 DocGenerateTool 实例
 */
export function createDocGenerateTool(
  deps: DocGenerateToolDeps = {}
): DocGenerateTool {
  return new DocGenerateTool(deps);
}
