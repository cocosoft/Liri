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
import {
  OFFICE_A14_DRAWING_NS,
  OOXML_MATH_NS,
  OOXML_MC_NS,
} from '@openliri/infra/media/doc/ooxmlNamespaces';
import { validateOoxmlBuffer } from '@openliri/infra/media/doc/officeOoxmlValidation';
import {
  assertOfficeCliJsonOk,
  runOfficeCLI,
  type OfficeCliRunResult,
} from '@openliri/office/doc/detection/OfficeCLIClient';
import {
  XLSX_NUMERIC_RE,
  createInlineMathTokenPrefix,
  extractInlineMath,
  latexToUnicode,
  mermaidToReadableLines,
  parseMarkdownBlocks,
  parsePptxSlides,
  parseSheetRows,
  splitDocxSegments,
  stripMarkdownInline,
  toOfficeTableData,
  type InlineMathFormula,
} from './docMarkdown';
import { buildZip } from './nativeOfficeGenerators';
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

/** officecli 在仅有 warnings（如未识别 LaTeX 片段）时可能返回非零退出码，但 JSON success=true。 */
function acceptOfficeCliResult(result: OfficeCliRunResult): void {
  if (result.ok) return;
  const stdout = result.stdout ?? '';
  if (stdout) {
    try {
      const parsed = JSON.parse(stdout) as { success?: unknown };
      if (parsed.success === true) {
        logger.warn('officecli 返回非零退出码但操作成功（含 warnings）', {
          error: result.error?.slice(0, 200),
        });
        return;
      }
    } catch {
      // @ignore-catch — 非 JSON 输出按失败处理
    }
  }
  throw new Error(result.error || 'officecli 调用失败');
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
      throw new Error(
        'officecli 生成的 docx 未渲染 Markdown 表格（回退原生生成）'
      );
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
    throw new Error(
      'officecli 生成的 pptx 未渲染 Markdown 表格（回退原生生成）'
    );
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

interface MathTokenInfo {
  omml?: string;
  fallbackText: string;
}

function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildTokenRegex(tokens: ReadonlyMap<string, MathTokenInfo>): RegExp {
  const keys = [...tokens.keys()]
    .sort((a, b) => b.length - a.length)
    .map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(${keys.join('|')})`, 'g');
}

/** 用临时 docx 批量生成每个公式的 OMML（`<m:oMath>`），供行内公式注入 docx/pptx。 */
async function generateOmmlMap(
  formulas: readonly string[],
  tempDir: string
): Promise<Map<string, string>> {
  const unique: string[] = [];
  for (const formula of formulas) {
    const trimmed = formula.trim();
    if (trimmed && !unique.includes(trimmed)) unique.push(trimmed);
  }
  const result = new Map<string, string>();
  if (unique.length === 0) return result;
  const ommlDocx = join(tempDir, 'inline-math-omml.docx');
  try {
    try {
      unlinkSync(ommlDocx);
    } catch {
      // @ignore-catch — 旧临时文件不存在可忽略
    }
    const created = await runOfficeCLI(['create', ommlDocx, '--json']);
    acceptOfficeCliResult(created);
    const commands = unique.map((formula) => ({
      command: 'add',
      parent: '/body',
      type: 'equation',
      props: { formula, mode: 'display' },
    }));
    const batchPath = join(tempDir, 'inline-math-omml.json');
    writeFileSync(batchPath, JSON.stringify(commands), 'utf-8');
    const batchResult = await runOfficeCLI([
      'batch',
      ommlDocx,
      '--input',
      batchPath,
      '--json',
    ]);
    acceptOfficeCliResult(batchResult);
    let successIndexes = unique.map((_, idx) => idx);
    try {
      const parsed = JSON.parse(batchResult.stdout ?? '{}') as {
        data?: { results?: Array<{ index?: number; success?: boolean }> };
      };
      const results = parsed.data?.results;
      if (Array.isArray(results) && results.length > 0) {
        successIndexes = [];
        results.forEach((item, idx) => {
          if (item.success !== false) {
            successIndexes.push(
              typeof item.index === 'number' ? item.index : idx
            );
          }
        });
        successIndexes.sort((a, b) => a - b);
      }
    } catch {
      // @ignore-catch — 无 results 字段时按全部成功处理
    }
    await runOfficeCLI(['save', ommlDocx, '--json']);
    await runOfficeCLI(['close', ommlDocx, '--json']);
    if (!existsSync(ommlDocx)) return result;
    const xml = ZipArchive.open(readFileSync(ommlDocx)).readText(
      'word/document.xml'
    );
    const matches = [...xml.matchAll(/<m:oMath>([\s\S]*?)<\/m:oMath>/g)];
    let eqIndex = 0;
    for (const uniqueIndex of successIndexes) {
      const formula = unique[uniqueIndex];
      const match = matches[eqIndex];
      eqIndex++;
      if (formula && match) {
        result.set(formula, `<m:oMath>${match[1]}</m:oMath>`);
      }
    }
  } catch (err) {
    logger.warn('officecli 生成 OMML 失败，公式降级为可读文本', {
      error: err instanceof Error ? err.message : String(err),
    });
    await runOfficeCLI(['close', ommlDocx, '--json']);
  }
  return result;
}

function injectDocxMathIntoXml(
  xml: string,
  tokens: ReadonlyMap<string, MathTokenInfo>
): string {
  if (tokens.size === 0) return xml;
  const regex = buildTokenRegex(tokens);
  let output = regex.test(xml)
    ? xml.replace(/<w:r(?:\s[^>]*)?>[\s\S]*?<\/w:r>/g, (run) => {
        regex.lastIndex = 0;
        if (!regex.test(run)) return run;
        const openMatch = run.match(/^<w:r(?:\s[^>]*)?>/);
        if (!openMatch) return run;
        const openTag = openMatch[0];
        const inner = run.slice(openTag.length, -'</w:r>'.length);
        const rPr =
          inner.match(
            /<w:rPr(?:\s[^>]*)?>[\s\S]*?<\/w:rPr>|<w:rPr\s*\/>/
          )?.[0] ?? '';
        const tMatch = inner.match(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/);
        if (!tMatch) return run;
        const text = tMatch[1]!;
        const remainder = inner.replace(rPr, '').replace(tMatch[0], '').trim();
        if (remainder.length > 0) {
          regex.lastIndex = 0;
          let replaced = '';
          let last = 0;
          let match: RegExpExecArray | null;
          while ((match = regex.exec(text)) !== null) {
            const info = tokens.get(match[0]);
            replaced +=
              text.slice(last, match.index) +
              (info ? escapeXmlText(info.fallbackText) : match[0]);
            last = match.index + match[0].length;
          }
          replaced += text.slice(last);
          return run.replace(text, replaced);
        }
        regex.lastIndex = 0;
        const parts = text.split(regex);
        let out = '';
        for (let idx = 0; idx < parts.length; idx++) {
          const seg = parts[idx]!;
          if (idx % 2 === 0) {
            if (seg.length > 0) {
              out += `${openTag}${rPr}<w:t xml:space="preserve">${seg}</w:t></w:r>`;
            }
          } else {
            const info = tokens.get(seg);
            if (!info) {
              out += `${openTag}${rPr}<w:t xml:space="preserve">${seg}</w:t></w:r>`;
            } else if (info.omml) {
              // 隐藏回退文本：Word 显示原生 OMML；mammoth 等纯文本预览器显示可读公式
              out += `${info.omml}<w:r><w:rPr><w:vanish/></w:rPr><w:t xml:space="preserve">${escapeXmlText(info.fallbackText)}</w:t></w:r>`;
            } else {
              out += `${openTag}${rPr}<w:t xml:space="preserve">${escapeXmlText(info.fallbackText)}</w:t></w:r>`;
            }
          }
        }
        return out;
      })
    : xml;
  // 极端情况下占位符跨 run 或被拆散：把残余占位符降级为可读文本，禁止泄露到产物
  for (const [token, info] of tokens) {
    if (output.includes(token)) {
      output = output.split(token).join(escapeXmlText(info.fallbackText));
    }
  }
  return output;
}

function injectPptxMathIntoXml(
  xml: string,
  tokens: ReadonlyMap<string, MathTokenInfo>
): string {
  if (tokens.size === 0) return xml;
  const regex = buildTokenRegex(tokens);
  const mathNs = OOXML_MATH_NS;
  const mcNs = OOXML_MC_NS;
  const a14Ns = OFFICE_A14_DRAWING_NS;
  let output = regex.test(xml)
    ? xml.replace(/<a:r(?:\s[^>]*)?>[\s\S]*?<\/a:r>/g, (run) => {
        regex.lastIndex = 0;
        if (!regex.test(run)) return run;
        const openMatch = run.match(/^<a:r(?:\s[^>]*)?>/);
        if (!openMatch) return run;
        const openTag = openMatch[0];
        const inner = run.slice(openTag.length, -'</a:r>'.length);
        const rPr =
          inner.match(
            /<a:rPr(?:\s[^>]*)?\/>|<a:rPr(?:\s[^>]*)?>[\s\S]*?<\/a:rPr>/
          )?.[0] ?? '';
        const tMatch = inner.match(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/);
        if (!tMatch) return run;
        const text = tMatch[1]!;
        const remainder = inner.replace(rPr, '').replace(tMatch[0], '').trim();
        const runFromEscaped = (escaped: string): string =>
          `${openTag}${rPr}<a:t xml:space="preserve">${escaped}</a:t></a:r>`;
        const runFromText = (plain: string): string =>
          runFromEscaped(escapeXmlText(plain));
        if (remainder.length > 0) {
          regex.lastIndex = 0;
          let replaced = '';
          let last = 0;
          let match: RegExpExecArray | null;
          while ((match = regex.exec(text)) !== null) {
            const info = tokens.get(match[0]);
            replaced +=
              text.slice(last, match.index) +
              (info ? escapeXmlText(info.fallbackText) : match[0]);
            last = match.index + match[0].length;
          }
          replaced += text.slice(last);
          return run.replace(text, replaced);
        }
        regex.lastIndex = 0;
        const parts = text.split(regex);
        let out = '';
        for (let idx = 0; idx < parts.length; idx++) {
          const seg = parts[idx]!;
          if (idx % 2 === 0) {
            if (seg.length > 0) out += runFromEscaped(seg);
          } else {
            const info = tokens.get(seg);
            if (!info) {
              out += runFromEscaped(seg);
            } else if (!info.omml) {
              out += runFromText(info.fallbackText);
            } else {
              const ommlWithNs = info.omml.replace(
                /^<m:oMath(?=[\s>])/,
                `<m:oMath xmlns:m="${mathNs}"`
              );
              out += `<mc:AlternateContent xmlns:mc="${mcNs}" xmlns:a14="${a14Ns}"><mc:Choice Requires="a14"><a14:m>${ommlWithNs}</a14:m></mc:Choice><mc:Fallback>${runFromText(info.fallbackText)}</mc:Fallback></mc:AlternateContent>`;
            }
          }
        }
        return out;
      })
    : xml;
  for (const [token, info] of tokens) {
    if (output.includes(token)) {
      output = output.split(token).join(escapeXmlText(info.fallbackText));
    }
  }
  return output;
}

/** 为块级公式追加隐藏的可读回退文本（Word 隐藏；纯文本/预览器可见，避免公式在预览中空白）。 */
function injectDocxDisplayMathFallbacks(
  xml: string,
  fallbacks: readonly string[]
): string {
  if (fallbacks.length === 0) return xml;
  let index = 0;
  const injected = xml.replace(/<\/m:oMathPara>/g, (match) => {
    const fallbackText = fallbacks[index++];
    if (!fallbackText) return match;
    return `${match}<w:r><w:rPr><w:vanish/></w:rPr><w:t xml:space="preserve">${escapeXmlText(fallbackText)}</w:t></w:r>`;
  });
  if (index < fallbacks.length) {
    logger.warn('officecli docx：块级公式回退文本数量多于文档内公式数量', {
      fallbacks: fallbacks.length,
      injected: index,
    });
  }
  return injected;
}

function buildMathTokenMap(
  formulas: readonly InlineMathFormula[],
  ommlMap: ReadonlyMap<string, string>
): Map<string, MathTokenInfo> {
  const tokens = new Map<string, MathTokenInfo>();
  for (const { token, formula } of formulas) {
    const trimmed = formula.trim();
    tokens.set(token, {
      omml: ommlMap.get(trimmed),
      fallbackText: latexToUnicode(trimmed) || trimmed,
    });
  }
  return tokens;
}

function rewriteZipEntries(
  filePath: string,
  transform: (name: string, text: string) => string | null
): void {
  const zip = ZipArchive.open(readFileSync(filePath));
  const entries = zip.names().map((name) => {
    const original = zip.read(name);
    if (!/\.xml$/i.test(name)) return { name, data: original };
    const text = original.toString('utf8');
    const updated = transform(name, text);
    return {
      name,
      data:
        updated === null || updated === text
          ? original
          : Buffer.from(updated, 'utf-8'),
    };
  });
  writeFileSync(filePath, buildZip(entries));
}

async function injectDocxMath(
  filePath: string,
  formulas: readonly InlineMathFormula[],
  displayFallbacks: readonly string[],
  tempDir: string
): Promise<void> {
  if (formulas.length === 0 && displayFallbacks.length === 0) return;
  const ommlMap =
    formulas.length > 0
      ? await generateOmmlMap(
          formulas.map((item) => item.formula),
          tempDir
        )
      : new Map<string, string>();
  const tokens = buildMathTokenMap(formulas, ommlMap);
  try {
    rewriteZipEntries(filePath, (name, text) => {
      if (name !== 'word/document.xml') return null;
      let updated = injectDocxMathIntoXml(text, tokens);
      updated = injectDocxDisplayMathFallbacks(updated, displayFallbacks);
      return updated;
    });
  } catch (err) {
    logger.warn('officecli docx：公式回退文本注入失败', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function injectPptxInlineMath(
  filePath: string,
  formulas: readonly InlineMathFormula[],
  tempDir: string
): Promise<void> {
  if (formulas.length === 0) return;
  const ommlMap = await generateOmmlMap(
    formulas.map((item) => item.formula),
    tempDir
  );
  const tokens = buildMathTokenMap(formulas, ommlMap);
  try {
    rewriteZipEntries(filePath, (name, text) => {
      return /^ppt\/slides\/slide\d+\.xml$/i.test(name)
        ? injectPptxMathIntoXml(text, tokens)
        : null;
    });
  } catch (err) {
    logger.warn('officecli pptx：行内公式注入失败，产物可能保留占位文本', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function toRelativePackageTarget(
  relsName: string,
  absoluteTarget: string
): string {
  const withoutLeading = absoluteTarget.replace(/^\/+/, '');
  const relsIndex = relsName.lastIndexOf('_rels/');
  const baseDir =
    relsIndex > 0 ? relsName.slice(0, relsIndex).replace(/\/$/, '') : '';
  if (!baseDir) return withoutLeading;
  const fromParts = baseDir.split('/').filter(Boolean);
  const toParts = withoutLeading.split('/').filter(Boolean);
  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length &&
    fromParts[common] === toParts[common]
  ) {
    common++;
  }
  const ups = Array.from({ length: fromParts.length - common }, () => '..');
  return [...ups, ...toParts.slice(common)].join('/');
}

/**
 * officecli 生成的 pptx 关系文件使用绝对 Target（/ppt/slides/...），
 * 客户端 pptx-viewer 会按相对路径拼接导致 `ppt//ppt/...` 找不到幻灯片。
 * 统一规范为相对目标（与 OOXML 常见形态一致），保证预览可解析。
 */
function normalizePptxRelationshipTargets(filePath: string): void {
  const zip = ZipArchive.open(readFileSync(filePath));
  let changed = false;
  const entries = zip.names().map((name) => {
    const original = zip.read(name);
    const isRels =
      name === '_rels/.rels' ||
      /^ppt\/(?:.*\/)?_rels\/[^/]+\.rels$/i.test(name);
    if (!isRels) return { name, data: original };
    const text = original.toString('utf8');
    const normalized = text.replace(
      /Target="(\/[^"]+)"/g,
      (_match, target: string) =>
        `Target="${toRelativePackageTarget(name, target)}"`
    );
    if (normalized === text) return { name, data: original };
    changed = true;
    return { name, data: Buffer.from(normalized, 'utf-8') };
  });
  if (changed) writeFileSync(filePath, buildZip(entries));
}

async function addPptxTextBox(
  filePath: string,
  slideNumber: number,
  props: Record<string, string>
): Promise<void> {
  try {
    const args = [
      'add',
      filePath,
      `/slide[${slideNumber}]`,
      '--type',
      'textbox',
    ];
    for (const [key, value] of Object.entries(props)) {
      args.push('--prop', `${key}=${value}`);
    }
    args.push('--json');
    const result = await runOfficeCLI(args);
    acceptOfficeCliResult(result);
  } catch (err) {
    logger.warn('officecli pptx：文本框写入失败', {
      slideNumber,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

interface DocxRichMathState {
  inlineFormulas: InlineMathFormula[];
  /** 块级公式的可读回退文本（按公式出现顺序，供预览器显示） */
  displayFallbacks: string[];
}

async function populateDocx(
  filePath: string,
  title: string,
  content: string,
  tempDir: string
): Promise<DocxRichMathState> {
  let segmentIndex = 0;
  const segments = splitDocxSegments(content);
  if (segments.length === 0) {
    segments.push({ type: 'text', text: `# ${title}` });
  }
  const tokenPrefix = createInlineMathTokenPrefix(content);
  const formulas: InlineMathFormula[] = [];
  const displayFallbacks: string[] = [];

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

  const addDiagram = async (source: string): Promise<void> => {
    const mmdPath = join(tempDir, `docx_diagram_${segmentIndex++}.mmd`);
    writeFileSync(mmdPath, source, 'utf-8');
    for (const render of ['auto', 'native'] as const) {
      try {
        const result = await runOfficeCLI([
          'add',
          filePath,
          '/',
          '--type',
          'diagram',
          '--prop',
          `src=${mmdPath}`,
          '--prop',
          `render=${render}`,
          '--json',
        ]);
        acceptOfficeCliResult(result);
        return;
      } catch (err) {
        logger.warn('officecli docx：mermaid 流程图渲染失败，尝试降级', {
          render,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    logger.warn('officecli docx：mermaid 无法渲染为图形，回退为代码块');
    await addMarkdown('```\n' + source + '\n```');
  };

  const addDisplayEquation = async (formula: string): Promise<boolean> => {
    try {
      const result = await runOfficeCLI([
        'add',
        filePath,
        '/body',
        '--type',
        'equation',
        '--prop',
        `formula=${formula}`,
        '--prop',
        'mode=display',
        '--json',
      ]);
      acceptOfficeCliResult(result);
      return true;
    } catch (err) {
      logger.warn('officecli docx：公式渲染失败，回退为可读文本', {
        formula,
        error: err instanceof Error ? err.message : String(err),
      });
      const readable = latexToUnicode(formula) || formula;
      await addMarkdown(`\n${readable}\n`);
      return false;
    }
  };

  for (const segment of segments) {
    if (segment.type === 'text') {
      if (!segment.text.trim()) continue;
      const extracted = extractInlineMath(
        segment.text,
        tokenPrefix,
        formulas.length
      );
      formulas.push(...extracted.formulas);
      await addMarkdown(extracted.text);
      continue;
    }
    if (segment.type === 'mermaid') {
      await addDiagram(segment.text);
      continue;
    }
    if (segment.type === 'math') {
      const added = await addDisplayEquation(segment.text);
      if (added) {
        displayFallbacks.push(latexToUnicode(segment.text) || segment.text);
      }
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
  return { inlineFormulas: formulas, displayFallbacks };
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

interface PptxAdvancedCommand {
  slideNumber: number;
  kind: 'diagram' | 'equation' | 'code';
  props: Record<string, string>;
  fallbackText: string;
}

async function populatePptx(
  filePath: string,
  content: string,
  tempDir: string
): Promise<InlineMathFormula[]> {
  const slides = parsePptxSlides(content);
  const tokenPrefix = createInlineMathTokenPrefix(content);
  const formulas: InlineMathFormula[] = [];
  const tokenizeText = (text: string): string => {
    const extracted = extractInlineMath(text, tokenPrefix, formulas.length);
    formulas.push(...extracted.formulas);
    return stripMarkdownInline(extracted.text);
  };

  const commands: Array<{
    command: string;
    parent: string;
    type: string;
    props: Record<string, string>;
  }> = [];
  const advanced: PptxAdvancedCommand[] = [];

  slides.forEach((slide, index) => {
    const slideNumber = index + 1;
    const props: Record<string, string> = {
      title: tokenizeText(slide.title || `第 ${slideNumber} 页`),
    };
    const lines = slide.lines.map((line) => tokenizeText(line));
    if (lines.length > 0) props.text = lines.join('\n');
    commands.push({
      command: 'add',
      parent: '/',
      type: 'slide',
      props,
    });

    let visualIndex = 0;
    const nextY = (): string => `${4 + visualIndex * 8}cm`;
    for (const table of slide.tables) {
      const cells = table.map((row) => row.map((cell) => tokenizeText(cell)));
      commands.push({
        command: 'add',
        parent: `/slide[${slideNumber}]`,
        type: 'table',
        props: {
          data: toOfficeTableData(cells),
          x: '1.5cm',
          y: nextY(),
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
          y: nextY(),
          width: '18cm',
          height: '9cm',
        },
      });
      visualIndex++;
    }
    for (const block of slide.codeBlocks) {
      const codeText = block.text.replace(/\r/g, '').replace(/\t/g, '    ');
      const lineCount = Math.max(1, codeText.split('\n').length);
      advanced.push({
        slideNumber,
        kind: 'code',
        props: {
          text: codeText,
          font: 'Consolas',
          size: '12',
          x: '1.5cm',
          y: nextY(),
          width: '28cm',
          height: `${Math.min(8, Math.max(1.5, lineCount * 0.6))}cm`,
        },
        fallbackText: codeText,
      });
      visualIndex++;
    }
    for (const diagram of slide.diagrams) {
      const mmdPath = join(
        tempDir,
        `pptx-diagram-${slideNumber}-${advanced.length}.mmd`
      );
      writeFileSync(mmdPath, diagram, 'utf-8');
      advanced.push({
        slideNumber,
        kind: 'diagram',
        props: {
          src: mmdPath,
          x: '2cm',
          y: nextY(),
          width: '28cm',
        },
        fallbackText: mermaidToReadableLines(diagram).join('\n') || diagram,
      });
      visualIndex++;
    }
    for (const equation of slide.equations) {
      advanced.push({
        slideNumber,
        kind: 'equation',
        props: {
          formula: equation,
          x: '2cm',
          y: nextY(),
          width: '28cm',
          height: '4cm',
        },
        fallbackText: latexToUnicode(equation) || equation,
      });
      visualIndex++;
    }
  });

  if (commands.length > 0) {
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

  for (const item of advanced) {
    if (item.kind === 'code') {
      await addPptxTextBox(filePath, item.slideNumber, item.props);
      continue;
    }
    if (item.kind === 'diagram') {
      let rendered = false;
      for (const render of ['auto', 'native'] as const) {
        try {
          const result = await runOfficeCLI([
            'add',
            filePath,
            `/slide[${item.slideNumber}]`,
            '--type',
            'diagram',
            '--prop',
            `src=${item.props.src}`,
            '--prop',
            `render=${render}`,
            '--prop',
            `x=${item.props.x}`,
            '--prop',
            `y=${item.props.y}`,
            '--prop',
            `width=${item.props.width}`,
            '--json',
          ]);
          acceptOfficeCliResult(result);
          rendered = true;
          break;
        } catch (err) {
          logger.warn('officecli pptx：mermaid 流程图渲染失败，尝试降级', {
            render,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (!rendered) {
        logger.warn('officecli pptx：mermaid 无法渲染为图形，回退为可读文本');
        await addPptxTextBox(filePath, item.slideNumber, {
          text: item.fallbackText,
          x: item.props.x ?? '2cm',
          y: item.props.y ?? '4cm',
          width: '28cm',
          height: '6cm',
          size: '18',
        });
      }
      continue;
    }
    try {
      const result = await runOfficeCLI([
        'add',
        filePath,
        `/slide[${item.slideNumber}]`,
        '--type',
        'equation',
        '--prop',
        `formula=${item.props.formula}`,
        '--prop',
        `x=${item.props.x}`,
        '--prop',
        `y=${item.props.y}`,
        '--prop',
        `width=${item.props.width}`,
        '--prop',
        `height=${item.props.height}`,
        '--json',
      ]);
      acceptOfficeCliResult(result);
    } catch (err) {
      logger.warn('officecli pptx：公式渲染失败，回退为可读文本', {
        error: err instanceof Error ? err.message : String(err),
      });
      await addPptxTextBox(filePath, item.slideNumber, {
        text: item.fallbackText,
        x: item.props.x ?? '2cm',
        y: item.props.y ?? '4cm',
        width: '28cm',
        height: '4cm',
        size: '20',
      });
    }
  }
  return formulas;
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
    let inlineFormulas: InlineMathFormula[] = [];
    let displayFallbacks: string[] = [];
    if (type === 'docx') {
      const state = await populateDocx(filePath, title, content, tempDir);
      inlineFormulas = state.inlineFormulas;
      displayFallbacks = state.displayFallbacks;
    } else if (type === 'xlsx') {
      await populateXlsx(filePath, content, tempDir);
    } else {
      inlineFormulas = await populatePptx(filePath, content, tempDir);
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

    if (type === 'docx') {
      await injectDocxMath(filePath, inlineFormulas, displayFallbacks, tempDir);
    } else if (type === 'pptx') {
      await injectPptxInlineMath(filePath, inlineFormulas, tempDir);
      normalizePptxRelationshipTargets(filePath);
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
