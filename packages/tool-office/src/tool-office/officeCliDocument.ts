/**
 * 通过 officecli 创建/填充 Office 文档（按格式使用不同的命令模型）。
 *
 * 2026-12-19 Phase 0（OFF-04/05/15）：
 * - docx：`add / --type markdown --prop src=<md>` 展开标题/列表/表格/行内格式；图片逐张
 *   `add picture` 嵌入（避免 markdown 图片退化为纯文本）；
 * - xlsx：按 A1 地址逐单元格 `add cell`（数字/公式/空单元格列位/表头加粗）；
 * - pptx：按页 `add slide` + 表格/图片元素，不再套用 docx 的 `/body` 命令；
 * - 统一原生二进制（OfficeCLI client）、检查 save/close 与空壳结构。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { validateOoxmlBuffer } from '@openliri/infra/media/doc/officeOoxmlValidation';
import {
  assertOfficeCliJsonOk,
  runOfficeCLI,
  type OfficeCliRunResult,
} from '@openliri/office/doc/detection/OfficeCLIClient';
import {
  XLSX_NUMERIC_RE,
  parseMarkdownBlocks,
  parsePptxSlides,
  parseSheetRows,
  splitDocxImageSegments,
  stripMarkdownInline,
  toOfficeTableData,
} from './docMarkdown';
import { sanitizeOfficeFileName } from './officeFileNaming';

export { isOfficeCLIAvailable } from '@openliri/office/doc/detection/OfficeCLIClient';

const logger = getLogger('tools:officeCliDocument');

export type OfficeDocType = 'docx' | 'xlsx' | 'pptx';

function columnName(index: number): string {
  let name = '';
  let n = index;
  while (n >= 0) {
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26) - 1;
  }
  return name;
}

function extractAddedPath(stdout: string | undefined): string | null {
  if (!stdout) return null;
  try {
    const parsed = JSON.parse(stdout) as { data?: unknown };
    const text = typeof parsed.data === 'string' ? parsed.data : '';
    const match = text.match(/at (\/[^\s]+)/);
    return match?.[1] ?? null;
  } catch {
    // @ignore-catch — 纯文本输出时用正则提取路径
    const match = stdout.match(/at (\/[^\s]+)/);
    return match?.[1] ?? null;
  }
}

function assertBatchResultsOk(result: OfficeCliRunResult): void {
  const parsed = assertOfficeCliJsonOk(result);
  const results = (
    parsed as {
      data?: { results?: Array<{ success?: boolean; output?: string }> };
    }
  )?.data?.results;
  if (!Array.isArray(results)) return;
  const failed = results.find((item) => item.success === false);
  if (failed) {
    throw new Error(
      `officecli batch 存在失败项：${failed.output ?? '未知原因'}`
    );
  }
}

function validateGeneratedOfficeFile(
  type: OfficeDocType,
  filePath: string,
  content: string
): void {
  if (!existsSync(filePath) || statSync(filePath).size === 0) {
    throw new Error(`officecli 未生成有效文件：${filePath}`);
  }
  const zip = ZipArchive.open(readFileSync(filePath));
  const names = zip.names();
  if (type === 'docx') {
    if (!names.includes('word/document.xml')) {
      throw new Error('生成的 docx 缺少 word/document.xml（空壳）');
    }
    const xml = zip.readText('word/document.xml');
    if (!/<(?:\w+:)?body\b/.test(xml)) {
      throw new Error('生成的 docx 正文结构无效（空壳）');
    }
    // 2026-12-21：源 Markdown 含 GFM 表格时，officecli 必须产出真实 <w:tbl>；
    // 若其 markdown 导入器退化为纯文本（如旧版行为），抛错触发原生回退（原生支持表格）。
    if (
      parseMarkdownBlocks(content).some((block) => block.type === 'table') &&
      !/<w:tbl[\s>]/.test(xml)
    ) {
      throw new Error('officecli 生成的 docx 未渲染 Markdown 表格（回退原生生成）');
    }
    return;
  }
  if (type === 'xlsx') {
    if (!names.includes('xl/workbook.xml')) {
      throw new Error('生成的 xlsx 缺少 xl/workbook.xml（空壳）');
    }
    const sheet = names.find((name) =>
      /^xl\/worksheets\/sheet\d+\.xml$/i.test(name)
    );
    if (!sheet) throw new Error('生成的 xlsx 缺少工作表（空壳）');
    if (content.trim() && !/<(?:\w+:)?c\b/.test(zip.readText(sheet))) {
      throw new Error('生成的 xlsx 未写入任何单元格（空壳）');
    }
    return;
  }
  const slideNames = names.filter((name) =>
    /^ppt\/slides\/slide\d+\.xml$/i.test(name)
  );
  const slideCount = slideNames.length;
  if (slideCount === 0) {
    throw new Error('生成的 pptx 不含任何幻灯片（空壳）');
  }
  // 2026-12-21：源含 Markdown 表格但生成结果没有任何 <a:tbl> ⇒ 抛错回退原生生成
  if (
    parsePptxSlides(content).some((slide) => slide.tables.length > 0) &&
    !slideNames.some((name) => /<a:tbl[\s>]/.test(zip.readText(name)))
  ) {
    throw new Error('officecli 生成的 pptx 未渲染 Markdown 表格（回退原生生成）');
  }

  // 强结构校验（CRC / 重复成员 / Content_Types / rels 目标 / 主部件）
  const validation = validateOoxmlBuffer(readFileSync(filePath), {
    format: type,
  });
  if (!validation.valid) {
    throw new Error(
      `生成的 ${type} 结构校验失败：${validation.issues
        .filter((issue) => issue.severity === 'blocking')
        .map((issue) => `${issue.code}（${issue.message}）`)
        .join('; ')}`
    );
  }
}

async function populateDocx(
  filePath: string,
  title: string,
  content: string,
  tempDir: string
): Promise<void> {
  let segmentIndex = 0;
  const segments = splitDocxImageSegments(content);
  if (segments.length === 0) {
    segments.push({ type: 'text', text: `# ${title}` });
  }

  const addMarkdown = async (text: string): Promise<void> => {
    const mdPath = join(tempDir, `docx_${segmentIndex++}.md`);
    writeFileSync(mdPath, text, 'utf-8');
    const result = await runOfficeCLI([
      'add',
      filePath,
      '/',
      '--type',
      'markdown',
      '--prop',
      `src=${mdPath}`,
      '--json',
    ]);
    assertOfficeCliJsonOk(result);
  };

  const addParagraph = async (text: string): Promise<void> => {
    const result = await runOfficeCLI([
      'add',
      filePath,
      '/body',
      '--type',
      'paragraph',
      '--prop',
      `text=${text}`,
      '--json',
    ]);
    assertOfficeCliJsonOk(result);
  };

  for (const segment of segments) {
    if (segment.type === 'text') {
      if (segment.text.trim()) await addMarkdown(segment.text);
      continue;
    }
    const { image } = segment;
    if (!existsSync(image.src)) {
      logger.warn('officecli docx：图片不存在，写入占位文字', {
        src: image.src,
      });
      await addParagraph(`[图片无法嵌入：${image.alt || image.src}]`);
      continue;
    }
    const paragraphResult = await runOfficeCLI([
      'add',
      filePath,
      '/body',
      '--type',
      'paragraph',
      '--prop',
      'text=',
      '--json',
    ]);
    assertOfficeCliJsonOk(paragraphResult);
    const parentPath = extractAddedPath(paragraphResult.stdout);
    if (!parentPath) {
      throw new Error('officecli 未能返回图片段落路径');
    }
    try {
      const pictureResult = await runOfficeCLI([
        'add',
        filePath,
        parentPath,
        '--type',
        'picture',
        '--prop',
        `src=${image.src}`,
        '--prop',
        `alt=${image.alt}`,
        '--prop',
        'width=15cm',
        '--json',
      ]);
      assertOfficeCliJsonOk(pictureResult);
    } catch (err) {
      logger.warn('officecli docx：图片嵌入失败，写入占位文字', {
        src: image.src,
        error: err instanceof Error ? err.message : String(err),
      });
      await addParagraph(`[图片无法嵌入：${image.alt || image.src}]`);
    }
  }
}

async function populateXlsx(
  filePath: string,
  content: string,
  tempDir: string
): Promise<void> {
  const rows = parseSheetRows(content);
  const commands: Array<{
    command: string;
    parent: string;
    type: string;
    props: Record<string, string>;
  }> = [];

  rows.forEach((row, rowIndex) => {
    row.cells.forEach((rawCell, colIndex) => {
      const cell = stripMarkdownInline(rawCell).trim();
      if (cell === '') return;
      const props: Record<string, string> = {};
      if (cell.startsWith('=') && cell.length > 1) {
        props.formula = cell.slice(1);
      } else if (XLSX_NUMERIC_RE.test(cell)) {
        props.value = cell;
        props.type = 'number';
      } else {
        props.value = cell;
        props.type = 'string';
      }
      if (row.bold) props.bold = 'true';
      commands.push({
        command: 'add',
        parent: `/Sheet1/${columnName(colIndex)}${rowIndex + 1}`,
        type: 'cell',
        props,
      });
    });
  });

  if (commands.length === 0) return;
  const batchPath = join(tempDir, 'xlsx-batch.json');
  writeFileSync(batchPath, JSON.stringify(commands), 'utf-8');
  const result = await runOfficeCLI([
    'batch',
    filePath,
    '--input',
    batchPath,
    '--json',
  ]);
  assertBatchResultsOk(result);
}

async function populatePptx(
  filePath: string,
  content: string,
  tempDir: string
): Promise<void> {
  const slides = parsePptxSlides(content);
  const commands: Array<{
    command: string;
    parent: string;
    type: string;
    props: Record<string, string>;
  }> = [];

  slides.forEach((slide, index) => {
    const slideNumber = index + 1;
    const props: Record<string, string> = {
      title: slide.title || `第 ${slideNumber} 页`,
    };
    if (slide.lines.length > 0) props.text = slide.lines.join('\n');
    commands.push({
      command: 'add',
      parent: '/',
      type: 'slide',
      props,
    });

    let visualIndex = 0;
    for (const table of slide.tables) {
      commands.push({
        command: 'add',
        parent: `/slide[${slideNumber}]`,
        type: 'table',
        props: {
          data: toOfficeTableData(table),
          x: '1.5cm',
          y: `${4 + visualIndex * 8}cm`,
          width: '22cm',
        },
      });
      visualIndex++;
    }
    for (const image of slide.images) {
      commands.push({
        command: 'add',
        parent: `/slide[${slideNumber}]`,
        type: 'picture',
        props: {
          src: image.src,
          alt: image.alt,
          x: '2cm',
          y: `${4 + visualIndex * 8}cm`,
          width: '18cm',
          height: '9cm',
        },
      });
      visualIndex++;
    }
  });

  const batchPath = join(tempDir, 'pptx-batch.json');
  writeFileSync(batchPath, JSON.stringify(commands), 'utf-8');
  const result = await runOfficeCLI([
    'batch',
    filePath,
    '--input',
    batchPath,
    '--json',
  ]);
  assertBatchResultsOk(result);
}

/**
 * 用 officecli 生成 Office 文档（不负责原生回退；调用方负责失败时 fallback）。
 * 导出供 file_convert / doc_generate 共用。
 */
export async function createWithOfficeCLI(
  title: string,
  content: string,
  type: OfficeDocType,
  outputDir: string
): Promise<{ fileName: string; filePath: string }> {
  const safeName = sanitizeOfficeFileName(title);
  const fileName = `${safeName}.${type}`;
  const filePath = join(outputDir, fileName);
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });
  try {
    unlinkSync(filePath);
  } catch {
    // @ignore-catch — 旧产物不存在可忽略（随后 create 会创建新文件）
  }

  logger.info('DocGenerateTool: 步骤1 - 创建空白文档', { filePath });
  const createResult = await runOfficeCLI(['create', filePath, '--json']);
  assertOfficeCliJsonOk(createResult);

  const tempDir = mkdtempSync(join(tmpdir(), 'liri-officecli-'));
  try {
    if (type === 'docx') {
      await populateDocx(filePath, title, content, tempDir);
    } else if (type === 'xlsx') {
      await populateXlsx(filePath, content, tempDir);
    } else {
      await populatePptx(filePath, content, tempDir);
    }

    logger.info('DocGenerateTool: 步骤4 - 保存并关闭');
    const saveResult = await runOfficeCLI(['save', filePath, '--json']);
    assertOfficeCliJsonOk(saveResult);
    const closeResult = await runOfficeCLI(['close', filePath, '--json']);
    if (!closeResult.ok) {
      logger.warn('officecli close 失败（文件已保存）', {
        error: closeResult.error,
      });
    }

    validateGeneratedOfficeFile(type, filePath, content);
    logger.info('DocGenerateTool: 文件创建完成', {
      filePath,
      size: statSync(filePath).size,
    });
    return { fileName, filePath };
  } catch (err) {
    await runOfficeCLI(['close', filePath, '--json']);
    throw err;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
