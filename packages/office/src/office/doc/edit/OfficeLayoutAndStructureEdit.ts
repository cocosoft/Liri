/**
 * Office 文档结构与版式常用编辑（原生 OOXML，2026-12-25）：
 * - docx：page_setup（纸张/方向/页边距，修改所有 w:sectPr）
 * - xlsx：add_sheet / rename_sheet / delete_sheet
 * - pptx：slide_delete / slide_reorder
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  getXmlAttr,
  mutateZipEntries,
  rewriteZipEntries,
  setXmlAttr,
  xmlEscape,
} from './ooxmlXml';

export type OfficeStructureEditOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

// ─── 通用小工具 ───────────────────────────────────────────────

function readNumericProp(
  props: Record<string, unknown>,
  key: string
): { ok: true; value: number | undefined } | { ok: false; reason: string } {
  const raw = props[key];
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return { ok: true, value: raw };
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed)) return { ok: true, value: parsed };
  }
  return { ok: false, reason: `${key} 必须是数值` };
}

function relationshipIdOf(tag: string): string | undefined {
  const match = /\s(?:[A-Za-z0-9_]+:)?id\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(
    tag
  );
  return match ? (match[1] ?? match[2] ?? '') : undefined;
}

function findTagByAttr(
  xml: string,
  tagName: string,
  attrName: string,
  attrValue: string
): { start: number; end: number; full: string } | null {
  const re = new RegExp(
    `<${tagName}\\b[^>]*\\/>|<${tagName}\\b[^>]*>[\\s\\S]*?<\\/${tagName}>`,
    'g'
  );
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml))) {
    const full = match[0];
    const openTag = /^<[^>]+>/.exec(full)?.[0] ?? full;
    if (getXmlAttr(openTag, attrName) === attrValue) {
      return { start: match.index, end: match.index + full.length, full };
    }
  }
  return null;
}

function removeXmlRange(
  xml: string,
  range: { start: number; end: number }
): string {
  return xml.slice(0, range.start) + xml.slice(range.end);
}

// ─── docx page_setup ─────────────────────────────────────────

const PAPER_SIZES_TWIPS: Record<string, { width: number; height: number }> = {
  a3: { width: 16838, height: 23811 },
  a4: { width: 11906, height: 16838 },
  a5: { width: 8391, height: 11906 },
  letter: { width: 12240, height: 15840 },
  legal: { width: 12240, height: 20160 },
};

const TWIPS_PER_CM = 1440 / 2.54;

interface DocxPageSetupOptions {
  paperSize?: { width: number; height: number };
  paperLabel?: string;
  orientation?: 'portrait' | 'landscape';
  margins?: {
    top?: number;
    bottom?: number;
    left?: number;
    right?: number;
  };
}

function rewriteDocxSectPr(
  sectPrXml: string,
  options: DocxPageSetupOptions
): string {
  const selfClosing = /^<w:sectPr\b[^>]*\/>$/.test(sectPrXml);
  let openTag: string;
  let inner: string;
  let closeTag = '</w:sectPr>';
  if (selfClosing) {
    openTag = sectPrXml.replace(/\/\s*>$/, '>');
    inner = '';
  } else {
    openTag = /^<w:sectPr\b[^>]*>/.exec(sectPrXml)?.[0] ?? '<w:sectPr>';
    const closeStart = sectPrXml.lastIndexOf('</w:sectPr>');
    inner = sectPrXml.slice(openTag.length, closeStart);
  }

  const existingPgSzMatch = /<w:pgSz\b[^>]*?\/?>/.exec(inner);
  const existingPgSzTag = existingPgSzMatch?.[0];
  const existingW = existingPgSzTag
    ? Number(getXmlAttr(existingPgSzTag, 'w:w'))
    : NaN;
  const existingH = existingPgSzTag
    ? Number(getXmlAttr(existingPgSzTag, 'w:h'))
    : NaN;
  const existingOrient = existingPgSzTag
    ? getXmlAttr(existingPgSzTag, 'w:orient')
    : undefined;
  const hasExistingSize =
    Number.isFinite(existingW) &&
    Number.isFinite(existingH) &&
    existingW > 0 &&
    existingH > 0;
  const base =
    options.paperSize ??
    (hasExistingSize
      ? { width: existingW, height: existingH }
      : PAPER_SIZES_TWIPS.a4!);
  let landscape: boolean;
  if (options.orientation) {
    landscape = options.orientation === 'landscape';
  } else if (existingOrient) {
    landscape = existingOrient.toLowerCase() === 'landscape';
  } else if (options.paperSize) {
    landscape = hasExistingSize ? existingW > existingH : false;
  } else {
    landscape = base.width > base.height;
  }
  const longSide = Math.max(base.width, base.height);
  const shortSide = Math.min(base.width, base.height);
  const width = landscape ? longSide : shortSide;
  const height = landscape ? shortSide : longSide;
  const newPgSz = `<w:pgSz w:w="${width}" w:h="${height}"${
    landscape ? ' w:orient="landscape"' : ''
  }/>`;
  if (existingPgSzTag) {
    inner = inner.replace(existingPgSzTag, newPgSz);
  } else {
    inner = newPgSz + inner;
  }

  if (options.margins) {
    const existingPgMarMatch = /<w:pgMar\b[^>]*?\/?>/.exec(inner);
    const existingPgMarTag = existingPgMarMatch?.[0] ?? '';
    const readTwip = (name: string, fallback: number): number => {
      const raw = existingPgMarTag
        ? getXmlAttr(existingPgMarTag, `w:${name}`)
        : undefined;
      const parsed = raw !== undefined ? Number(raw) : NaN;
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
    };
    const toTwips = (value: number | undefined, fallback: number): number =>
      value !== undefined ? Math.round(value * TWIPS_PER_CM) : fallback;
    const top = toTwips(options.margins.top, readTwip('top', 1440));
    const right = toTwips(options.margins.right, readTwip('right', 1440));
    const bottom = toTwips(options.margins.bottom, readTwip('bottom', 1440));
    const left = toTwips(options.margins.left, readTwip('left', 1440));
    const header = readTwip('header', 720);
    const footer = readTwip('footer', 720);
    const gutter = readTwip('gutter', 0);
    const newPgMar =
      `<w:pgMar w:top="${top}" w:right="${right}" w:bottom="${bottom}" ` +
      `w:left="${left}" w:header="${header}" w:footer="${footer}" w:gutter="${gutter}"/>`;
    if (existingPgMarTag) {
      inner = inner.replace(existingPgMarTag, newPgMar);
    } else {
      const pgSzEnd = inner.indexOf(newPgSz) + newPgSz.length;
      inner = inner.slice(0, pgSzEnd) + newPgMar + inner.slice(pgSzEnd);
    }
  }
  return openTag + inner + closeTag;
}

export function applyDocxPageSetup(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeStructureEditOutcome {
  try {
    let paperSize: { width: number; height: number } | undefined;
    let paperLabel: string | undefined;
    if (props.paper_size !== undefined) {
      if (typeof props.paper_size !== 'string') {
        return { ok: false, reason: 'paper_size 必须是字符串' };
      }
      const key = props.paper_size.trim().toLowerCase();
      const found = PAPER_SIZES_TWIPS[key];
      if (!found) {
        return {
          ok: false,
          reason: `paper_size 非法：${String(props.paper_size)}（支持 A3/A4/A5/Letter/Legal）`,
        };
      }
      paperSize = found;
      paperLabel = key;
    }
    let orientation: 'portrait' | 'landscape' | undefined;
    if (props.orientation !== undefined) {
      if (typeof props.orientation !== 'string') {
        return {
          ok: false,
          reason: 'orientation 必须是 portrait 或 landscape',
        };
      }
      const normalized = props.orientation.trim().toLowerCase();
      if (normalized !== 'portrait' && normalized !== 'landscape') {
        return {
          ok: false,
          reason: `orientation 非法：${String(props.orientation)}（支持 portrait/landscape）`,
        };
      }
      orientation = normalized;
    }
    const margins: DocxPageSetupOptions['margins'] = {};
    let hasMargin = false;
    for (const key of [
      'margin_top',
      'margin_bottom',
      'margin_left',
      'margin_right',
    ] as const) {
      const parsed = readNumericProp(props, key);
      if (!parsed.ok) return { ok: false, reason: parsed.reason };
      if (parsed.value !== undefined) {
        if (parsed.value < 0) {
          return { ok: false, reason: `${key} 不能为负数` };
        }
        hasMargin = true;
        if (key === 'margin_top') margins.top = parsed.value;
        if (key === 'margin_bottom') margins.bottom = parsed.value;
        if (key === 'margin_left') margins.left = parsed.value;
        if (key === 'margin_right') margins.right = parsed.value;
      }
    }
    if (!paperSize && !orientation && !hasMargin) {
      return {
        ok: false,
        reason:
          'page_setup 至少需要提供 paper_size / orientation / margin_top|bottom|left|right 之一',
      };
    }
    const zip = ZipArchive.open(buffer);
    if (!zip.names().includes('word/document.xml')) {
      return { ok: false, reason: 'docx 缺少 word/document.xml' };
    }
    const docXml = zip.readText('word/document.xml');
    const sectRe = /<w:sectPr\b[^>]*\/>|<w:sectPr\b[^>]*>[\s\S]*?<\/w:sectPr>/g;
    let count = 0;
    const nextXml = docXml.replace(sectRe, (sectPr) => {
      count += 1;
      return rewriteDocxSectPr(sectPr, {
        paperSize,
        paperLabel,
        orientation,
        margins: hasMargin ? margins : undefined,
      });
    });
    if (count === 0) {
      return { ok: false, reason: 'docx 缺少 w:sectPr 页面设置节点' };
    }
    const out = rewriteZipEntries(
      buffer,
      new Map([['word/document.xml', Buffer.from(nextXml, 'utf8')]])
    );
    const changes: string[] = [];
    if (paperSize) changes.push(`纸张 ${paperLabel!.toUpperCase()}`);
    if (orientation)
      changes.push(orientation === 'landscape' ? '横向' : '纵向');
    if (hasMargin) changes.push('页边距');
    return {
      ok: true,
      buffer: out,
      summary: `docx 页面设置已更新：${changes.join(' / ')}（${count} 节，原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `docx 页面设置失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ─── xlsx 工作表管理 ──────────────────────────────────────────

interface XlsxSheetEntry {
  start: number;
  end: number;
  full: string;
  name: string;
  rid: string;
  sheetId: string;
}

function listWorkbookSheets(workbookXml: string): XlsxSheetEntry[] {
  const entries: XlsxSheetEntry[] = [];
  const re = /<sheet\b[^>]*\/>|<sheet\b[^>]*>[\s\S]*?<\/sheet>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(workbookXml))) {
    const full = match[0];
    const openTag = /^<[^>]+>/.exec(full)?.[0] ?? full;
    entries.push({
      start: match.index,
      end: match.index + full.length,
      full,
      name: getXmlAttr(openTag, 'name') ?? '',
      rid: relationshipIdOf(openTag) ?? '',
      sheetId: getXmlAttr(openTag, 'sheetId') ?? '',
    });
  }
  return entries;
}

function validateSheetName(
  raw: unknown
): { ok: true; name: string } | { ok: false; reason: string } {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, reason: '工作表名称不能为空' };
  }
  const name = raw.trim();
  if (name.length > 31) {
    return { ok: false, reason: '工作表名称不能超过 31 个字符' };
  }
  if (/[\\/?*[\]:]/.test(name)) {
    return {
      ok: false,
      reason: `工作表名称不能包含 \\ / ? * [ ] : 等字符：${name}`,
    };
  }
  return { ok: true, name };
}

const XLSX_WORKSHEET_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml';
const XLSX_WORKSHEET_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet';

export type XlsxWorksheetResolution =
  | { ok: true; sheetName: string; partPath: string }
  | { ok: false; reason: string };

/** 解析 xlsx 目标工作表对应的 worksheet part 路径（缺省第一张）。 */
export function resolveXlsxWorksheetPath(
  zip: ZipArchive,
  sheetName?: string
): XlsxWorksheetResolution {
  const names = zip.names();
  if (!names.includes('xl/workbook.xml')) {
    return { ok: false, reason: 'xlsx 缺少条目：xl/workbook.xml' };
  }
  if (!names.includes('xl/_rels/workbook.xml.rels')) {
    return { ok: false, reason: 'xlsx 缺少条目：xl/_rels/workbook.xml.rels' };
  }
  const workbookXml = zip.readText('xl/workbook.xml');
  const sheets = listWorkbookSheets(workbookXml);
  if (sheets.length === 0) {
    return { ok: false, reason: 'xlsx 工作簿不包含任何工作表' };
  }
  let target: XlsxSheetEntry | undefined;
  if (sheetName !== undefined && sheetName !== '') {
    target = sheets.find((sheet) => sheet.name === sheetName);
    if (!target) return { ok: false, reason: `找不到工作表：${sheetName}` };
  } else {
    target = sheets[0];
  }
  if (!target?.rid) {
    return { ok: false, reason: '目标工作表缺少关系 id' };
  }
  const relsXml = zip.readText('xl/_rels/workbook.xml.rels');
  const relRange = findTagByAttr(relsXml, 'Relationship', 'Id', target.rid);
  if (!relRange) {
    return { ok: false, reason: `缺少工作表关系：${target.rid}` };
  }
  const openTag = /^<[^>]+>/.exec(relRange.full)?.[0] ?? relRange.full;
  const relTarget = getXmlAttr(openTag, 'Target') ?? '';
  if (!relTarget) {
    return { ok: false, reason: `工作表关系缺少 Target：${target.rid}` };
  }
  const partPath = relTarget.startsWith('/')
    ? relTarget.slice(1)
    : relTarget.startsWith('xl/')
      ? relTarget
      : `xl/${relTarget.replace(/^\.\//, '')}`;
  if (!/^xl\/worksheets\/[^/]+\.xml$/.test(partPath)) {
    return { ok: false, reason: `无法解析工作表路径：${relTarget}` };
  }
  if (!names.includes(partPath)) {
    return { ok: false, reason: `xlsx 缺少工作表条目：${partPath}` };
  }
  return { ok: true, sheetName: target.name, partPath };
}

function insertBeforeLastClose(
  xml: string,
  closeTag: string,
  insertion: string
): string {
  const index = xml.lastIndexOf(closeTag);
  if (index < 0) {
    throw new Error(`缺少 ${closeTag} 结束标签`);
  }
  return xml.slice(0, index) + insertion + xml.slice(index);
}

function maxNumericSuffix(values: readonly string[], prefix: string): number {
  let max = 0;
  for (const value of values) {
    const match = new RegExp(`^${prefix}(\\d+)$`).exec(value);
    if (!match) continue;
    const num = Number(match[1]);
    if (Number.isFinite(num) && num > max) max = num;
  }
  return max;
}

export function addXlsxSheet(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeStructureEditOutcome {
  try {
    const nameResult = validateSheetName(props.name);
    if (!nameResult.ok) return nameResult;
    const sheetName = nameResult.name;
    const zip = ZipArchive.open(buffer);
    const names = zip.names();
    for (const required of [
      'xl/workbook.xml',
      'xl/_rels/workbook.xml.rels',
      '[Content_Types].xml',
    ]) {
      if (!names.includes(required)) {
        return { ok: false, reason: `xlsx 缺少条目：${required}` };
      }
    }
    const workbookXml = zip.readText('xl/workbook.xml');
    const sheets = listWorkbookSheets(workbookXml);
    if (
      sheets.some(
        (sheet) => sheet.name.toLowerCase() === sheetName.toLowerCase()
      )
    ) {
      return { ok: false, reason: `工作表已存在：${sheetName}` };
    }
    const worksheetNumbers = names
      .map((name) => /^xl\/worksheets\/sheet(\d+)\.xml$/.exec(name)?.[1])
      .filter((value): value is string => Boolean(value));
    let nextSheetNum = maxNumericSuffix(worksheetNumbers, '') + 1;
    while (names.includes(`xl/worksheets/sheet${nextSheetNum}.xml`)) {
      nextSheetNum += 1;
    }
    const relsXml = zip.readText('xl/_rels/workbook.xml.rels');
    const relIds: string[] = [];
    const relRe = /<Relationship\b[^>]*\/?>/g;
    let relMatch: RegExpExecArray | null;
    while ((relMatch = relRe.exec(relsXml))) {
      const id = getXmlAttr(relMatch[0], 'Id');
      if (id) relIds.push(id);
    }
    let nextRidNum = maxNumericSuffix(relIds, 'rId') + 1;
    let newRid = `rId${nextRidNum}`;
    while (relIds.includes(newRid)) {
      nextRidNum += 1;
      newRid = `rId${nextRidNum}`;
    }
    const maxSheetId = sheets.reduce((max, sheet) => {
      const num = Number(sheet.sheetId);
      return Number.isFinite(num) && num > max ? num : max;
    }, 0);
    const newSheetId = maxSheetId + 1;
    const sheetPartPath = `xl/worksheets/sheet${nextSheetNum}.xml`;
    const sheetTag = `<sheet name="${xmlEscape(sheetName)}" sheetId="${newSheetId}" r:id="${newRid}"/>`;
    const newWorkbook = insertBeforeLastClose(
      workbookXml,
      '</sheets>',
      sheetTag
    );
    const newRels = insertBeforeLastClose(
      relsXml,
      '</Relationships>',
      `<Relationship Id="${newRid}" Type="${XLSX_WORKSHEET_REL_TYPE}" Target="worksheets/sheet${nextSheetNum}.xml"/>`
    );
    const contentTypes = zip.readText('[Content_Types].xml');
    const newContentTypes = insertBeforeLastClose(
      contentTypes,
      '</Types>',
      `<Override PartName="/${sheetPartPath}" ContentType="${XLSX_WORKSHEET_CONTENT_TYPE}"/>`
    );
    const worksheetXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>';
    const out = mutateZipEntries(buffer, {
      replacements: new Map([
        ['xl/workbook.xml', Buffer.from(newWorkbook, 'utf8')],
        ['xl/_rels/workbook.xml.rels', Buffer.from(newRels, 'utf8')],
        ['[Content_Types].xml', Buffer.from(newContentTypes, 'utf8')],
      ]),
      additions: new Map([[sheetPartPath, Buffer.from(worksheetXml, 'utf8')]]),
    });
    return {
      ok: true,
      buffer: out,
      summary: `已新增工作表「${sheetName}」（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `新增工作表失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function renameXlsxSheet(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeStructureEditOutcome {
  try {
    if (typeof props.old_name !== 'string' || props.old_name.trim() === '') {
      return {
        ok: false,
        reason: 'rename_sheet 需要 props.old_name（原工作表名）',
      };
    }
    const newNameResult = validateSheetName(props.new_name);
    if (!newNameResult.ok) return newNameResult;
    const oldName = props.old_name.trim();
    const newName = newNameResult.name;
    const zip = ZipArchive.open(buffer);
    if (!zip.names().includes('xl/workbook.xml')) {
      return { ok: false, reason: 'xlsx 缺少条目：xl/workbook.xml' };
    }
    const workbookXml = zip.readText('xl/workbook.xml');
    const sheets = listWorkbookSheets(workbookXml);
    const target = sheets.find((sheet) => sheet.name === oldName);
    if (!target) {
      return { ok: false, reason: `找不到工作表：${oldName}` };
    }
    if (target.name === newName) {
      return {
        ok: true,
        buffer,
        summary: `工作表名称未变化：${newName}（原生回退）`,
      };
    }
    if (
      sheets.some(
        (sheet) =>
          sheet.name.toLowerCase() === newName.toLowerCase() &&
          sheet.name !== oldName
      )
    ) {
      return { ok: false, reason: `工作表名称已存在：${newName}` };
    }
    const openTag = /^<[^>]+>/.exec(target.full)?.[0] ?? target.full;
    const renamedTag =
      setXmlAttr(openTag, 'name', newName) + target.full.slice(openTag.length);
    const newWorkbook =
      workbookXml.slice(0, target.start) +
      renamedTag +
      workbookXml.slice(target.end);
    const out = rewriteZipEntries(
      buffer,
      new Map([['xl/workbook.xml', Buffer.from(newWorkbook, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `工作表「${oldName}」已重命名为「${newName}」（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `重命名工作表失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function deleteXlsxSheet(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeStructureEditOutcome {
  try {
    if (typeof props.name !== 'string' || props.name.trim() === '') {
      return { ok: false, reason: 'delete_sheet 需要 props.name（工作表名）' };
    }
    const sheetName = props.name.trim();
    const zip = ZipArchive.open(buffer);
    const names = zip.names();
    for (const required of [
      'xl/workbook.xml',
      'xl/_rels/workbook.xml.rels',
      '[Content_Types].xml',
    ]) {
      if (!names.includes(required)) {
        return { ok: false, reason: `xlsx 缺少条目：${required}` };
      }
    }
    const workbookXml = zip.readText('xl/workbook.xml');
    const sheets = listWorkbookSheets(workbookXml);
    const targetIndex = sheets.findIndex((sheet) => sheet.name === sheetName);
    if (targetIndex < 0) {
      return { ok: false, reason: `找不到工作表：${sheetName}` };
    }
    if (sheets.length <= 1) {
      return { ok: false, reason: '不能删除最后一张工作表' };
    }
    const target = sheets[targetIndex]!;
    if (!target.rid) {
      return { ok: false, reason: `工作表「${sheetName}」缺少关系 id` };
    }
    const relsXml = zip.readText('xl/_rels/workbook.xml.rels');
    const relRange = findTagByAttr(relsXml, 'Relationship', 'Id', target.rid);
    if (!relRange) {
      return {
        ok: false,
        reason: `workbook.xml.rels 缺少工作表关系：${target.rid}`,
      };
    }
    const relOpenTag = /^<[^>]+>/.exec(relRange.full)?.[0] ?? relRange.full;
    const relTarget = getXmlAttr(relOpenTag, 'Target') ?? '';
    if (!relTarget) {
      return { ok: false, reason: `工作表关系缺少 Target：${target.rid}` };
    }
    const partPath = relTarget.startsWith('/')
      ? relTarget.slice(1)
      : relTarget.startsWith('xl/')
        ? relTarget
        : `xl/${relTarget.replace(/^\.\//, '')}`;
    if (!/^xl\/worksheets\/[^/]+\.xml$/.test(partPath)) {
      return { ok: false, reason: `无法解析工作表路径：${relTarget}` };
    }
    const newRels = removeXmlRange(relsXml, relRange);
    let newWorkbook = removeXmlRange(workbookXml, target);
    const remainingCount = sheets.length - 1;
    newWorkbook = newWorkbook.replace(/<workbookView\b[^>]*\/?>/g, (tag) => {
      const activeRaw = getXmlAttr(tag, 'activeTab');
      if (activeRaw === undefined) return tag;
      let active = Number(activeRaw);
      if (!Number.isFinite(active) || active < 0) active = 0;
      if (active > targetIndex) active -= 1;
      if (active >= remainingCount) active = Math.max(0, remainingCount - 1);
      return setXmlAttr(tag, 'activeTab', String(active));
    });
    let contentTypes = zip.readText('[Content_Types].xml');
    const overrideRe =
      /<Override\b[^>]*\/>|<Override\b[^>]*>[\s\S]*?<\/Override>/g;
    contentTypes = contentTypes.replace(overrideRe, (tag) => {
      const openTag = /^<[^>]+>/.exec(tag)?.[0] ?? tag;
      const partName = getXmlAttr(openTag, 'PartName');
      if (partName === `/${partPath}`) return '';
      if (partName === '/xl/calcChain.xml') return '';
      return tag;
    });
    const relFileMatch = partPath.match(/^xl\/worksheets\/([^/]+\.xml)$/);
    const sheetRelsPath = relFileMatch
      ? `xl/worksheets/_rels/${relFileMatch[1]}.rels`
      : null;
    const removals = new Set<string>([partPath]);
    if (sheetRelsPath && names.includes(sheetRelsPath)) {
      removals.add(sheetRelsPath);
    }
    if (names.includes('xl/calcChain.xml')) {
      removals.add('xl/calcChain.xml');
      const calcChainRel = findTagByAttr(
        newRels,
        'Relationship',
        'Type',
        'http://schemas.openxmlformats.org/officeDocument/2006/relationships/calcChain'
      );
      const newRelsWithoutCalc = calcChainRel
        ? removeXmlRange(newRels, calcChainRel)
        : newRels;
      removals.clear();
      removals.add(partPath);
      if (sheetRelsPath && names.includes(sheetRelsPath)) {
        removals.add(sheetRelsPath);
      }
      removals.add('xl/calcChain.xml');
      const out = mutateZipEntries(buffer, {
        replacements: new Map([
          ['xl/workbook.xml', Buffer.from(newWorkbook, 'utf8')],
          [
            'xl/_rels/workbook.xml.rels',
            Buffer.from(newRelsWithoutCalc, 'utf8'),
          ],
          ['[Content_Types].xml', Buffer.from(contentTypes, 'utf8')],
        ]),
        removals,
      });
      return {
        ok: true,
        buffer: out,
        summary: `已删除工作表「${sheetName}」（原生回退）`,
      };
    }
    const out = mutateZipEntries(buffer, {
      replacements: new Map([
        ['xl/workbook.xml', Buffer.from(newWorkbook, 'utf8')],
        ['xl/_rels/workbook.xml.rels', Buffer.from(newRels, 'utf8')],
        ['[Content_Types].xml', Buffer.from(contentTypes, 'utf8')],
      ]),
      removals,
    });
    return {
      ok: true,
      buffer: out,
      summary: `已删除工作表「${sheetName}」（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `删除工作表失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ─── pptx 幻灯片管理 ──────────────────────────────────────────

export interface PptxSlideIdEntry {
  start: number;
  end: number;
  full: string;
  rid: string;
}

export function parsePptxSlideList(presentationXml: string): {
  innerStart: number;
  innerEnd: number;
  entries: PptxSlideIdEntry[];
} | null {
  const listOpen = /<p:sldIdLst\b[^>]*>/.exec(presentationXml);
  if (!listOpen) return null;
  const innerStart = listOpen.index + listOpen[0].length;
  const listClose = presentationXml.indexOf('</p:sldIdLst>', innerStart);
  if (listClose < 0) return null;
  const entries: PptxSlideIdEntry[] = [];
  const re = /<p:sldId\b[^>]*\/>|<p:sldId\b[^>]*>[\s\S]*?<\/p:sldId>/g;
  re.lastIndex = innerStart;
  let match: RegExpExecArray | null;
  while ((match = re.exec(presentationXml))) {
    if (match.index >= listClose) break;
    const openTag = /^<[^>]+>/.exec(match[0])?.[0] ?? match[0];
    entries.push({
      start: match.index,
      end: match.index + match[0].length,
      full: match[0],
      rid: getXmlAttr(openTag, 'r:id') ?? relationshipIdOf(openTag) ?? '',
    });
  }
  return { innerStart, innerEnd: listClose, entries };
}

export function deletePptxSlide(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeStructureEditOutcome {
  try {
    const indexRaw = props.index;
    const index =
      typeof indexRaw === 'number'
        ? indexRaw
        : typeof indexRaw === 'string' && indexRaw.trim() !== ''
          ? Number(indexRaw.trim())
          : NaN;
    if (!Number.isInteger(index) || index < 1) {
      return {
        ok: false,
        reason: 'slide_delete 需要 props.index（1-based 正整数）',
      };
    }
    const zip = ZipArchive.open(buffer);
    const names = zip.names();
    for (const required of [
      'ppt/presentation.xml',
      'ppt/_rels/presentation.xml.rels',
      '[Content_Types].xml',
    ]) {
      if (!names.includes(required)) {
        return { ok: false, reason: `pptx 缺少条目：${required}` };
      }
    }
    const presentationXml = zip.readText('ppt/presentation.xml');
    const parsed = parsePptxSlideList(presentationXml);
    if (!parsed) {
      return { ok: false, reason: 'pptx 缺少 p:sldIdLst 节点' };
    }
    const count = parsed.entries.length;
    if (count <= 1) {
      return { ok: false, reason: '不能删除最后一张幻灯片' };
    }
    if (index > count) {
      return {
        ok: false,
        reason: `幻灯片序号越界：${index}（当前共 ${count} 张）`,
      };
    }
    const target = parsed.entries[index - 1]!;
    if (!target.rid) {
      return { ok: false, reason: `第 ${index} 张幻灯片缺少关系 id` };
    }
    const relsXml = zip.readText('ppt/_rels/presentation.xml.rels');
    const relRange = findTagByAttr(relsXml, 'Relationship', 'Id', target.rid);
    if (!relRange) {
      return {
        ok: false,
        reason: `presentation.xml.rels 缺少幻灯片关系：${target.rid}`,
      };
    }
    const relOpenTag = /^<[^>]+>/.exec(relRange.full)?.[0] ?? relRange.full;
    const relTarget = getXmlAttr(relOpenTag, 'Target') ?? '';
    if (!relTarget) {
      return { ok: false, reason: `幻灯片关系缺少 Target：${target.rid}` };
    }
    const slidePartPath = relTarget.startsWith('/')
      ? relTarget.slice(1)
      : relTarget.startsWith('ppt/')
        ? relTarget
        : `ppt/${relTarget.replace(/^\.\//, '')}`;
    if (!/^ppt\/slides\/[^/]+\.xml$/.test(slidePartPath)) {
      return { ok: false, reason: `无法解析幻灯片路径：${relTarget}` };
    }
    const newPresentation = removeXmlRange(presentationXml, target);
    const newRels = removeXmlRange(relsXml, relRange);
    const contentTypes = zip
      .readText('[Content_Types].xml')
      .replace(
        /<Override\b[^>]*\/>|<Override\b[^>]*>[\s\S]*?<\/Override>/g,
        (tag) => {
          const openTag = /^<[^>]+>/.exec(tag)?.[0] ?? tag;
          return getXmlAttr(openTag, 'PartName') === `/${slidePartPath}`
            ? ''
            : tag;
        }
      );
    const removals = new Set<string>([slidePartPath]);
    const slideBase = slidePartPath.split('/').pop()!;
    const slideRelsPath = `ppt/slides/_rels/${slideBase}.rels`;
    if (names.includes(slideRelsPath)) removals.add(slideRelsPath);
    const out = mutateZipEntries(buffer, {
      replacements: new Map([
        ['ppt/presentation.xml', Buffer.from(newPresentation, 'utf8')],
        ['ppt/_rels/presentation.xml.rels', Buffer.from(newRels, 'utf8')],
        ['[Content_Types].xml', Buffer.from(contentTypes, 'utf8')],
      ]),
      removals,
    });
    return {
      ok: true,
      buffer: out,
      summary: `已删除第 ${index} 张幻灯片（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `删除幻灯片失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function reorderPptxSlides(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeStructureEditOutcome {
  try {
    if (!Array.isArray(props.order) || props.order.length === 0) {
      return {
        ok: false,
        reason: 'slide_reorder 需要 props.order（完整 1-based 排列数组）',
      };
    }
    const order = props.order.map((item) => Number(item));
    const zip = ZipArchive.open(buffer);
    if (!zip.names().includes('ppt/presentation.xml')) {
      return { ok: false, reason: 'pptx 缺少条目：ppt/presentation.xml' };
    }
    const presentationXml = zip.readText('ppt/presentation.xml');
    const parsed = parsePptxSlideList(presentationXml);
    if (!parsed) {
      return { ok: false, reason: 'pptx 缺少 p:sldIdLst 节点' };
    }
    const count = parsed.entries.length;
    if (order.length !== count) {
      return {
        ok: false,
        reason: `order 长度必须等于幻灯片数 ${count}（收到 ${order.length}）`,
      };
    }
    if (
      order.some(
        (value) => !Number.isInteger(value) || value < 1 || value > count
      )
    ) {
      return {
        ok: false,
        reason: `order 元素必须是 1–${count} 的整数`,
      };
    }
    if (new Set(order).size !== count) {
      return { ok: false, reason: 'order 不能包含重复幻灯片序号' };
    }
    const newInner = order
      .map((slideIndex) => parsed.entries[slideIndex - 1]!.full)
      .join('');
    const newPresentation =
      presentationXml.slice(0, parsed.innerStart) +
      newInner +
      presentationXml.slice(parsed.innerEnd);
    const out = rewriteZipEntries(
      buffer,
      new Map([['ppt/presentation.xml', Buffer.from(newPresentation, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `幻灯片顺序已更新为 ${order.join(', ')}（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `重排幻灯片失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** 结构/版式类操作统一入口（由 OfficeEditTool 按格式调用）。 */
export function applyOfficeStructureEdit(
  format: string,
  op: string,
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeStructureEditOutcome {
  if (op === 'page_setup') {
    if (format !== 'docx') {
      return { ok: false, reason: 'page_setup 仅支持 docx 格式' };
    }
    return applyDocxPageSetup(buffer, props);
  }
  if (op === 'add_sheet' || op === 'rename_sheet' || op === 'delete_sheet') {
    if (format !== 'xlsx') {
      return { ok: false, reason: `${op} 仅支持 xlsx 格式` };
    }
    if (op === 'add_sheet') return addXlsxSheet(buffer, props);
    if (op === 'rename_sheet') return renameXlsxSheet(buffer, props);
    return deleteXlsxSheet(buffer, props);
  }
  if (op === 'slide_delete' || op === 'slide_reorder') {
    if (format !== 'pptx') {
      return { ok: false, reason: `${op} 仅支持 pptx 格式` };
    }
    if (op === 'slide_delete') return deletePptxSlide(buffer, props);
    return reorderPptxSlides(buffer, props);
  }
  return { ok: false, reason: `不支持的文档结构操作：${op}` };
}
