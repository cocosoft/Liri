/**
 * OOXML 结构校验内核（2026-12-19，Phase 1 T1-2；对齐 dsh `check_office.py`）。
 *
 * 只读校验 docx/xlsx/pptx：
 * - ZIP：可解析、无重复成员、CRC 一致、条目可解压；
 * - [Content_Types].xml：主部件声明与期望一致、Override 指向 part 存在；
 * - 所有 .rels：内部 Target 可解析且目标 part 存在（External 跳过）；
 * - 结构计数：docx 段落/表格/图片；xlsx 工作表/单元格/公式；pptx 幻灯片/备注；
 * - 文本断言：`contains` 在全部 XML 文本（去标签/反转义）中查找。
 *
 * 返回结构化结果而非抛异常（非法 zip/损坏条目也转为 issue），供工具/技能直接消费。
 */
import { ZipArchive, computeZipCrc32 } from './zipArchive';
import { classifyZipEntries } from './formatDetect';

export type OoxmlValidationFormat = 'docx' | 'xlsx' | 'pptx';

export interface OoxmlValidationIssue {
  code: string;
  severity: 'blocking' | 'advisory';
  message: string;
  part?: string;
}

export interface OoxmlValidationStats {
  zipEntries: number;
  xmlParts: number;
  paragraphs?: number;
  tables?: number;
  images?: number;
  sheets?: number;
  cells?: number;
  formulas?: number;
  slides?: number;
  notes?: number;
}

export interface OoxmlValidationResult {
  valid: boolean;
  format: OoxmlValidationFormat | 'unrecognized';
  issues: OoxmlValidationIssue[];
  stats: OoxmlValidationStats;
}

export interface ValidateOoxmlOptions {
  /** 显式指定格式；未传则由 zip 条目判定 */
  format?: OoxmlValidationFormat;
  /** 文本断言（在全部 XML 去标签文本中查找，缺失即 error） */
  contains?: readonly string[];
}

const MAIN_PART_BY_FORMAT: Record<OoxmlValidationFormat, string> = {
  docx: 'word/document.xml',
  xlsx: 'xl/workbook.xml',
  pptx: 'ppt/presentation.xml',
};

const MAIN_CONTENT_TYPE_BY_FORMAT: Record<OoxmlValidationFormat, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml',
};

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_:][\w:.-]*)\s*=\s*"([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(tag)) !== null) {
    attrs[match[1]!] = decodeXmlEntities(match[2]!);
  }
  return attrs;
}

function collectTags(xml: string, tagName: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  // 容忍命名空间前缀（如 officecli xlsx 的 <x:sheet>）
  const re = new RegExp(`<(?:[A-Za-z_][\\w.-]*:)?${tagName}\\b[^>]*>`, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    out.push(parseAttributes(match[0]));
  }
  return out;
}

function countMatches(text: string, pattern: RegExp): number {
  return (text.match(pattern) ?? []).length;
}

function normalizePartPath(raw: string): string {
  const parts: string[] = [];
  for (const segment of raw.replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') parts.pop();
    else parts.push(segment);
  }
  return parts.join('/');
}

function resolveRelsTarget(relsName: string, rawTarget: string): string | null {
  const target = rawTarget.trim();
  if (!target) return null;
  // 外部 URI（http/https/mailto 等）跳过；内部 part 为相对/根路径
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
  if (target.startsWith('/')) return normalizePartPath(target.slice(1));
  const match = relsName.match(/^(.*?)_rels\/[^/]+\.rels$/);
  const sourceDir = match?.[1] ?? '';
  let decoded = target;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    // @ignore-catch — 非法百分号编码按原样参与路径解析
  }
  return normalizePartPath(`${sourceDir}${decoded}`);
}

function stripXmlTags(xml: string): string {
  return decodeXmlEntities(xml.replace(/<[^>]*>/g, ' '));
}

function sortedSlideParts(names: readonly string[]): string[] {
  const slideRe = /^ppt\/slides\/slide(\d+)\.xml$/i;
  return names
    .map((name) => ({ name, m: slideRe.exec(name) }))
    .filter(
      (item): item is { name: string; m: RegExpExecArray } => item.m !== null
    )
    .sort((a, b) => Number(a.m[1]) - Number(b.m[1]))
    .map((item) => item.name);
}

/**
 * 校验 OOXML buffer 结构。永不抛异常（zip 非法也返回 `valid:false` + issues）。
 */
export function validateOoxmlBuffer(
  buffer: Buffer,
  options: ValidateOoxmlOptions = {}
): OoxmlValidationResult {
  const issues: OoxmlValidationIssue[] = [];
  const stats: OoxmlValidationStats = { zipEntries: 0, xmlParts: 0 };
  const addIssue = (
    code: string,
    message: string,
    part?: string,
    severity: 'blocking' | 'advisory' = 'blocking'
  ): void => {
    issues.push({ code, severity, message, part });
  };

  let zip: ZipArchive;
  try {
    zip = ZipArchive.open(buffer);
  } catch (err) {
    addIssue(
      'ZIP_INVALID',
      `不是有效的 ZIP/OOXML 容器：${err instanceof Error ? err.message : String(err)}`
    );
    return {
      valid: false,
      format: options.format ?? 'unrecognized',
      issues,
      stats,
    };
  }

  const allEntries = zip.allEntries();
  const names = zip.names();
  const nameSet = new Set(names);
  const nonDirEntries = allEntries.filter((e) => !e.name.endsWith('/'));
  stats.zipEntries = nonDirEntries.length;

  // 重复成员（原 ZipArchive Map 覆盖，这里通过全量中央目录检查）
  const nameCounts = new Map<string, number>();
  for (const entry of nonDirEntries) {
    if (entry.name.endsWith('/')) continue;
    nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
  }
  for (const [name, count] of nameCounts) {
    if (count > 1) {
      addIssue(
        'ZIP_DUPLICATE_ENTRY',
        `zip 存在重复成员 ${name}（${count} 次）`,
        name
      );
    }
  }

  // CRC + 解压可读性；同时缓存 XML 文本供后续检查/断言
  const xmlTexts = new Map<string, string>();
  for (const entry of nonDirEntries) {
    if (entry.name.endsWith('/')) continue;
    try {
      const data = zip.readEntry(entry);
      const actualCrc = computeZipCrc32(data);
      if (actualCrc !== entry.crc32) {
        addIssue(
          'ZIP_CRC_MISMATCH',
          `zip 条目 CRC 不一致：期望 ${entry.crc32.toString(16)}，实际 ${actualCrc.toString(16)}`,
          entry.name
        );
      }
      if (entry.name.endsWith('.xml') || entry.name.endsWith('.rels')) {
        xmlTexts.set(entry.name, data.toString('utf8'));
      }
    } catch (err) {
      addIssue(
        'ZIP_ENTRY_READ_ERROR',
        `zip 条目无法读取/解压：${err instanceof Error ? err.message : String(err)}`,
        entry.name
      );
    }
  }
  stats.xmlParts = [...xmlTexts.keys()].filter((n) =>
    n.endsWith('.xml')
  ).length;

  // 格式判定
  const detectedFormat = options.format ?? classifyZipEntries(names).format;
  const format =
    detectedFormat === 'docx' ||
    detectedFormat === 'xlsx' ||
    detectedFormat === 'pptx'
      ? detectedFormat
      : 'unrecognized';
  if (format === 'unrecognized' && !options.format) {
    addIssue('FORMAT_UNRECOGNIZED', 'zip 条目无法识别为 docx/xlsx/pptx');
  }

  // [Content_Types].xml
  const ctXml = xmlTexts.get('[Content_Types].xml');
  const overrideTypes = new Map<string, string>();
  if (!ctXml) {
    addIssue(
      'CONTENT_TYPES_MISSING',
      '缺少 [Content_Types].xml',
      '[Content_Types].xml'
    );
  } else {
    for (const attrs of collectTags(ctXml, 'Override')) {
      const partName = attrs.PartName;
      const contentType = attrs.ContentType;
      if (!partName || !contentType) continue;
      const normalized = normalizePartPath(partName.replace(/^\/+/, ''));
      overrideTypes.set(normalized, contentType);
      if (!nameSet.has(normalized)) {
        addIssue(
          'CONTENT_TYPE_PART_MISSING',
          `[Content_Types].xml 声明的 part 不存在：/${normalized}`,
          '[Content_Types].xml'
        );
      }
    }
    if (format !== 'unrecognized') {
      const mainPart = MAIN_PART_BY_FORMAT[format];
      const expected = MAIN_CONTENT_TYPE_BY_FORMAT[format];
      const declared =
        overrideTypes.get(mainPart) ??
        (() => {
          const ext = mainPart.split('.').pop() ?? '';
          const defaultTag = collectTags(ctXml, 'Default').find(
            (attrs) => attrs.Extension?.toLowerCase() === ext.toLowerCase()
          );
          return defaultTag?.ContentType;
        })();
      if (!declared) {
        addIssue(
          'MAIN_CONTENT_TYPE_MISSING',
          `[Content_Types].xml 未声明主部件 ${mainPart} 的内容类型`,
          '[Content_Types].xml'
        );
      } else if (declared !== expected) {
        addIssue(
          'MAIN_CONTENT_TYPE_MISMATCH',
          `主部件 ${mainPart} 内容类型不匹配：期望 ${expected}，实际 ${declared}`,
          '[Content_Types].xml'
        );
      }
    }
  }

  // .rels 内部 Target 存在性 + 重复 Id
  for (const [name, xml] of xmlTexts) {
    if (!name.endsWith('.rels')) continue;
    const rels = collectTags(xml, 'Relationship');
    const ids = new Set<string>();
    for (const attrs of rels) {
      const id = attrs.Id;
      if (id) {
        if (ids.has(id)) {
          addIssue(
            'RELS_DUPLICATE_ID',
            `关系 Id 重复：${id}`,
            name,
            'advisory'
          );
        }
        ids.add(id);
      }
      if (attrs.TargetMode?.toLowerCase() === 'external') continue;
      const target = attrs.Target;
      if (!target) continue;
      const resolved = resolveRelsTarget(name, target);
      if (!resolved) continue;
      if (!nameSet.has(resolved) && !nameSet.has(`${resolved}/`)) {
        addIssue(
          'RELS_TARGET_MISSING',
          `关系目标不存在：${target}（解析为 /${resolved}）`,
          name
        );
      }
    }
  }

  // 各格式结构统计与必要结构检查
  if (format === 'docx') {
    const mainPart = MAIN_PART_BY_FORMAT.docx;
    const xml = xmlTexts.get(mainPart);
    if (!xml) {
      addIssue('MAIN_PART_MISSING', `缺少主部件 ${mainPart}`, mainPart);
    } else {
      if (!/<(?:\w+:)?body\b/.test(xml)) {
        addIssue('DOCX_BODY_MISSING', 'docx 缺少 <w:body> 结构', mainPart);
      }
      stats.paragraphs = countMatches(xml, /<w:p\b/g);
      stats.tables = countMatches(xml, /<w:tbl\b/g);
      stats.images = countMatches(xml, /<w:drawing\b/g);
    }
  } else if (format === 'xlsx') {
    const mainPart = MAIN_PART_BY_FORMAT.xlsx;
    const xml = xmlTexts.get(mainPart);
    if (!xml) {
      addIssue('MAIN_PART_MISSING', `缺少主部件 ${mainPart}`, mainPart);
    } else {
      const sheets = collectTags(xml, 'sheet');
      stats.sheets = sheets.length;
      if (sheets.length === 0) {
        addIssue('XLSX_NO_SHEETS', 'xlsx 工作簿没有任何工作表', mainPart);
      }
    }
    let cells = 0;
    let formulas = 0;
    for (const [name, sheetXml] of xmlTexts) {
      if (!/^xl\/worksheets\/sheet\d+\.xml$/i.test(name)) continue;
      cells += countMatches(sheetXml, /<(?:x:)?c\b/g);
      formulas += countMatches(sheetXml, /<(?:x:)?f\b/g);
    }
    stats.cells = cells;
    stats.formulas = formulas;
  } else if (format === 'pptx') {
    const mainPart = MAIN_PART_BY_FORMAT.pptx;
    if (!nameSet.has(mainPart)) {
      addIssue('MAIN_PART_MISSING', `缺少主部件 ${mainPart}`, mainPart);
    }
    const slides = sortedSlideParts(names);
    stats.slides = slides.length;
    stats.notes = names.filter((name) =>
      /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(name)
    ).length;
    if (slides.length === 0) {
      addIssue('PPTX_NO_SLIDES', 'pptx 没有任何幻灯片');
    }
  }

  // 文本断言（XML 去标签 + 反转义；覆盖 split runs / sharedStrings 等）
  if (options.contains && options.contains.length > 0) {
    const allText = [...xmlTexts.values()]
      .map((xml) => stripXmlTags(xml))
      .join('\n');
    for (const fragment of options.contains) {
      if (!allText.includes(fragment)) {
        addIssue('CONTAINS_MISSING', `文本断言未命中：${fragment}`);
      }
    }
  }

  return {
    valid: !issues.some((issue) => issue.severity === 'blocking'),
    format,
    issues,
    stats,
  };
}
