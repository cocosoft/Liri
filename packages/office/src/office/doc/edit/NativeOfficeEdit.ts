/**
 * OOXML 原生局部编辑回退（阶段 4，2026-12-25）
 *
 * 仅当本机 officecli 不可用时，为**最基础的文本级替换**提供离线回退，scope 刻意收窄：
 * - docx：`op=set` + `path=/body/p[N]` + `props.text`：替换段落文本（保留段落属性与首个
 *   文本 run 的格式，其余 run 文本清空，非文本节点如批注/绘图保留）；
 * - xlsx：`op=set` + `path=/<工作表名>/<A1>` + `props.value|text`：替换**已存在**单元格
 *   内容（保留样式索引 `s`；字符串写为 inlineStr，数字/布尔按对应类型）；
 * - pptx：`op=set` + `path=/slide[N]/shape[M]` + `props.text`：替换顶层形状文本（首个 `a:t`
 *   写入新文本，其余文本 run 清空；分组/图片/表格等非 `p:sp` 形状不支持）；
 * - `op=batch`：`commands` 中全部为 `set` 时逐条应用上述替换（任一不支持/失败则整体失败）。
 * - 其余 op/路径一律不支持（由调用方如实返回 env_unavailable，不伪造成功）。
 *
 * 不变式：输出只改目标 XML 条目，其余 ZIP 条目原样保留；调用方仍执行
 * `validateOoxmlBuffer`、版本复检与原子重命名。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  decodeXmlEntities,
  rewriteZipEntries,
  rewriteZipEntry,
  setXmlAttr,
  xmlEscape,
} from './ooxmlXml';

export interface NativeOfficeEditInput {
  buffer: Buffer;
  format: string;
  op: string;
  path: string;
  parent?: string;
  type?: string;
  props: Record<string, unknown>;
  /** op=batch 时的命令数组（set / add / remove） */
  commands?: unknown;
}

export type NativeOfficeEditOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

function attrOf(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const match = re.exec(tag);
  if (!match) return undefined;
  return decodeXmlEntities(match[1] ?? match[2] ?? '');
}

function asProps(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

// ─── docx 段落文本替换 ────────────────────────────────────────

export interface TagRange {
  start: number;
  end: number;
}

/** 在给定 XML（已限定 body 内部）中找同名元素的闭合位置（含 `</tag>` 之后） */
function findMatchingClose(xml: string, tagName: string, from: number): number {
  let depth = 1;
  let index = from;
  const openPrefix = `<${tagName}`;
  const closeTag = `</${tagName}>`;
  while (index < xml.length) {
    const nextOpen = xml.indexOf(openPrefix, index);
    const nextClose = xml.indexOf(closeTag, index);
    if (nextClose === -1) return -1;
    if (nextOpen !== -1 && nextOpen < nextClose) {
      const after = xml[nextOpen + openPrefix.length];
      const boundary =
        after === undefined ||
        after === ' ' ||
        after === '\t' ||
        after === '\r' ||
        after === '\n' ||
        after === '>' ||
        after === '/';
      if (boundary) {
        const gt = xml.indexOf('>', nextOpen);
        if (gt === -1) return -1;
        const selfClosing = xml.slice(nextOpen, gt).trimEnd().endsWith('/');
        if (!selfClosing) depth += 1;
        index = gt + 1;
        continue;
      }
      index = nextOpen + openPrefix.length;
      continue;
    }
    depth -= 1;
    if (depth === 0) return nextClose + closeTag.length;
    index = nextClose + closeTag.length;
  }
  return -1;
}

/** 找出 XML 片段中直接子级 `targetTag` 的范围（跳过嵌套容器内的同名元素） */
export function findDirectChildTagRanges(
  xml: string,
  targetTag: string
): TagRange[] {
  const ranges: TagRange[] = [];
  let index = 0;
  const len = xml.length;
  while (index < len) {
    const lt = xml.indexOf('<', index);
    if (lt < 0) break;
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end < 0) break;
      index = end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end < 0) break;
      index = end + 2;
      continue;
    }
    if (xml.startsWith('</', lt)) {
      const end = xml.indexOf('>', lt);
      if (end < 0) break;
      index = end + 1;
      continue;
    }
    const gt = xml.indexOf('>', lt);
    if (gt < 0) break;
    const tagText = xml.slice(lt + 1, gt).trim();
    const selfClosing = tagText.endsWith('/');
    const nameMatch = /^([A-Za-z0-9_:-]+)/.exec(tagText);
    if (!nameMatch) {
      index = gt + 1;
      continue;
    }
    const tagName = nameMatch[1]!;
    if (selfClosing) {
      if (tagName === targetTag) ranges.push({ start: lt, end: gt + 1 });
      index = gt + 1;
      continue;
    }
    const close = findMatchingClose(xml, tagName, gt + 1);
    if (close === -1) break;
    if (tagName === targetTag) ranges.push({ start: lt, end: close });
    index = close;
  }
  return ranges;
}

/** 找出 body 下直接子级 `w:p` 的范围（跳过 tables 等嵌套容器内的段落） */
export function findDirectBodyParagraphRanges(bodyXml: string): TagRange[] {
  return findDirectChildTagRanges(bodyXml, 'w:p');
}

function replaceParagraphText(paraXml: string, newText: string): string {
  const escaped = xmlEscape(newText);
  const preserve = /^\s|\s$/.test(newText);
  const selfClosing = /^<w:p\b([^>]*?)\/\s*>$/.exec(paraXml.trim());
  if (selfClosing) {
    const attrs = selfClosing[1]!.replace(/\/\s*$/, '');
    const space = preserve ? ' xml:space="preserve"' : '';
    return `<w:p${attrs}><w:r><w:t${space}>${escaped}</w:t></w:r></w:p>`;
  }
  let replaced = false;
  const updated = paraXml.replace(
    /<w:t\b([^>]*?)(?:\/>|>([\s\S]*?)<\/w:t>)/g,
    (_full, rawAttrs: string) => {
      const attrs = rawAttrs.replace(/\/\s*$/, '');
      if (!replaced) {
        replaced = true;
        const withPreserve =
          preserve && !/xml:space\s*=/.test(attrs)
            ? `${attrs} xml:space="preserve"`
            : attrs;
        return `<w:t${withPreserve}>${escaped}</w:t>`;
      }
      return `<w:t${attrs}></w:t>`;
    }
  );
  if (replaced) return updated;
  const closing = updated.lastIndexOf('</w:p>');
  if (closing < 0) throw new Error('段落 XML 缺少闭合标签');
  const space = preserve ? ' xml:space="preserve"' : '';
  const run = `<w:r><w:t${space}>${escaped}</w:t></w:r>`;
  return updated.slice(0, closing) + run + updated.slice(closing);
}

function editDocxSetParagraph(
  buffer: Buffer,
  path: string,
  props: Record<string, unknown>
): NativeOfficeEditOutcome {
  const match = /^\/body\/p\[(\d+)\]$/.exec(path);
  if (!match) {
    return {
      ok: false,
      reason: `原生回退仅支持 docx 路径 /body/p[N]（收到：${path || '(空)'}）`,
    };
  }
  const index = Number(match[1]);
  if (!Number.isInteger(index) || index < 1) {
    return { ok: false, reason: `段落序号非法：${match[1]}` };
  }
  const textValue = props.text;
  if (typeof textValue !== 'string' && typeof textValue !== 'number') {
    return {
      ok: false,
      reason: 'docx 原生回退需要 props.text（字符串或数字）',
    };
  }
  const newText = String(textValue);
  const zip = ZipArchive.open(buffer);
  const docXml = zip.readText('word/document.xml');
  const bodyOpen = /<w:body(?:\s[^>]*)?>/.exec(docXml);
  if (!bodyOpen) return { ok: false, reason: 'docx 缺少 w:body 节点' };
  const bodyStart = bodyOpen.index + bodyOpen[0].length;
  const bodyClose = docXml.indexOf('</w:body>', bodyStart);
  if (bodyClose < 0) return { ok: false, reason: 'docx w:body 未闭合' };
  const bodyXml = docXml.slice(bodyStart, bodyClose);
  const ranges = findDirectBodyParagraphRanges(bodyXml);
  if (index > ranges.length) {
    return {
      ok: false,
      reason: `找不到段落 /body/p[${index}]（文档共 ${ranges.length} 段）`,
    };
  }
  const range = ranges[index - 1]!;
  const paraXml = bodyXml.slice(range.start, range.end);
  const updatedPara = replaceParagraphText(paraXml, newText);
  const newBody =
    bodyXml.slice(0, range.start) + updatedPara + bodyXml.slice(range.end);
  const newDoc = docXml.slice(0, bodyStart) + newBody + docXml.slice(bodyClose);
  const out = rewriteZipEntry(
    buffer,
    'word/document.xml',
    Buffer.from(newDoc, 'utf8')
  );
  return {
    ok: true,
    buffer: out,
    summary: `docx 段落 /body/p[${index}] 文本已替换（原生回退）`,
  };
}

export function readDocxBody(docXml: string): {
  bodyStart: number;
  bodyClose: number;
  bodyXml: string;
} | null {
  const bodyOpen = /<w:body(?:\s[^>]*)?>/.exec(docXml);
  if (!bodyOpen) return null;
  const bodyStart = bodyOpen.index + bodyOpen[0].length;
  const bodyClose = docXml.indexOf('</w:body>', bodyStart);
  if (bodyClose < 0) return null;
  return { bodyStart, bodyClose, bodyXml: docXml.slice(bodyStart, bodyClose) };
}

function editDocxAddParagraph(
  buffer: Buffer,
  parent: string,
  type: string,
  props: Record<string, unknown>
): NativeOfficeEditOutcome {
  if (parent !== '/body' || type !== 'p') {
    return {
      ok: false,
      reason: `docx 原生回退 add 仅支持 parent=/body 且 type=p（收到 parent=${parent || '(空)'}, type=${type || '(空)'}）`,
    };
  }
  const textValue = props.text;
  if (typeof textValue !== 'string' && typeof textValue !== 'number') {
    return {
      ok: false,
      reason: 'docx 原生回退 add 需要 props.text（字符串或数字）',
    };
  }
  const text = String(textValue);
  const preserve = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : '';
  const paraXml = `<w:p><w:r><w:t${preserve}>${xmlEscape(text)}</w:t></w:r></w:p>`;
  const zip = ZipArchive.open(buffer);
  const docXml = zip.readText('word/document.xml');
  const body = readDocxBody(docXml);
  if (!body) return { ok: false, reason: 'docx 缺少 w:body 节点' };
  const sectPrIndex = body.bodyXml.lastIndexOf('<w:sectPr');
  const insertAt = sectPrIndex >= 0 ? sectPrIndex : body.bodyXml.length;
  const newBody =
    body.bodyXml.slice(0, insertAt) + paraXml + body.bodyXml.slice(insertAt);
  const newDoc =
    docXml.slice(0, body.bodyStart) + newBody + docXml.slice(body.bodyClose);
  const out = rewriteZipEntry(
    buffer,
    'word/document.xml',
    Buffer.from(newDoc, 'utf8')
  );
  return {
    ok: true,
    buffer: out,
    summary: `docx 已追加段落 /body/p[${findDirectBodyParagraphRanges(newBody).length}]（原生回退）`,
  };
}

function editDocxRemoveParagraph(
  buffer: Buffer,
  path: string
): NativeOfficeEditOutcome {
  const match = /^\/body\/p\[(\d+)\]$/.exec(path);
  if (!match) {
    return {
      ok: false,
      reason: `docx 原生回退 remove 仅支持 /body/p[N]（收到：${path || '(空)'}）`,
    };
  }
  const index = Number(match[1]);
  if (!Number.isInteger(index) || index < 1) {
    return { ok: false, reason: `段落序号非法：${match[1]}` };
  }
  const zip = ZipArchive.open(buffer);
  const docXml = zip.readText('word/document.xml');
  const body = readDocxBody(docXml);
  if (!body) return { ok: false, reason: 'docx 缺少 w:body 节点' };
  const ranges = findDirectBodyParagraphRanges(body.bodyXml);
  if (index > ranges.length) {
    return {
      ok: false,
      reason: `找不到段落 /body/p[${index}]（文档共 ${ranges.length} 段）`,
    };
  }
  const range = ranges[index - 1]!;
  const newBody =
    body.bodyXml.slice(0, range.start) + body.bodyXml.slice(range.end);
  const newDoc =
    docXml.slice(0, body.bodyStart) + newBody + docXml.slice(body.bodyClose);
  const out = rewriteZipEntry(
    buffer,
    'word/document.xml',
    Buffer.from(newDoc, 'utf8')
  );
  return {
    ok: true,
    buffer: out,
    summary: `docx 段落 /body/p[${index}] 已删除（原生回退）`,
  };
}

// ─── xlsx 单元格替换 ──────────────────────────────────────────

function normalizeZipPath(target: string): string {
  const cleaned = target.replace(/\\/g, '/');
  if (cleaned.startsWith('/')) return cleaned.slice(1);
  const parts = `xl/${cleaned}`.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '..') out.pop();
    else if (part && part !== '.') out.push(part);
  }
  return out.join('/');
}

function resolveXlsxSheetPath(
  zip: ZipArchive,
  sheetName: string
): string | null {
  const workbook = zip.readText('xl/workbook.xml');
  const sheetRe = /<sheet\b[^>]*>/g;
  let sheetRid: string | undefined;
  let match: RegExpExecArray | null;
  while ((match = sheetRe.exec(workbook))) {
    const tag = match[0];
    const name = attrOf(tag, 'name');
    if (name === sheetName) {
      sheetRid = attrOf(tag, 'r:id') ?? attrOf(tag, 'id');
      break;
    }
  }
  if (!sheetRid) return null;
  const rels = zip.readText('xl/_rels/workbook.xml.rels');
  const relRe = /<Relationship\b[^>]*>/g;
  while ((match = relRe.exec(rels))) {
    const tag = match[0];
    if (attrOf(tag, 'Id') !== sheetRid) continue;
    const target = attrOf(tag, 'Target');
    if (!target) return null;
    return normalizeZipPath(target);
  }
  return null;
}

function replaceXlsxCell(
  xml: string,
  cellRef: string,
  value: string | number | boolean
): { xml: string; found: boolean } {
  const tagRe = /<c\b[^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(xml))) {
    const openTag = match[0];
    if (attrOf(openTag, 'r') !== cellRef) continue;
    const selfClosing = /\/\s*>$/.test(openTag);
    let end = match.index + openTag.length;
    if (!selfClosing) {
      const close = xml.indexOf('</c>', end);
      if (close < 0) return { xml, found: false };
      end = close + 4;
    }
    const style = attrOf(openTag, 's');
    const styleAttr = style !== undefined ? ` s="${xmlEscape(style)}"` : '';
    let newCell: string;
    if (typeof value === 'number' && Number.isFinite(value)) {
      newCell = `<c r="${cellRef}"${styleAttr}><v>${value}</v></c>`;
    } else if (typeof value === 'boolean') {
      newCell = `<c r="${cellRef}"${styleAttr} t="b"><v>${value ? 1 : 0}</v></c>`;
    } else {
      const text = String(value);
      const preserve = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : '';
      newCell = `<c r="${cellRef}"${styleAttr} t="inlineStr"><is><t${preserve}>${xmlEscape(text)}</t></is></c>`;
    }
    return {
      xml: xml.slice(0, match.index) + newCell + xml.slice(end),
      found: true,
    };
  }
  return { xml, found: false };
}

function cellColumnIndex(cellRef: string): number {
  const letters = /^([A-Z]+)/.exec(cellRef)?.[1] ?? 'A';
  let index = 0;
  for (const ch of letters) {
    index = index * 26 + (ch.charCodeAt(0) - 64);
  }
  return index;
}

function makeXlsxCellXml(
  cellRef: string,
  value: string | number | boolean,
  style?: string
): string {
  const styleAttr = style !== undefined ? ` s="${xmlEscape(style)}"` : '';
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `<c r="${cellRef}"${styleAttr}><v>${value}</v></c>`;
  }
  if (typeof value === 'boolean') {
    return `<c r="${cellRef}"${styleAttr} t="b"><v>${value ? 1 : 0}</v></c>`;
  }
  const text = String(value);
  const preserve = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : '';
  return `<c r="${cellRef}"${styleAttr} t="inlineStr"><is><t${preserve}>${xmlEscape(text)}</t></is></c>`;
}

function findXlsxCellRange(
  xml: string,
  cellRef: string
): { start: number; end: number; openTag: string } | null {
  const tagRe = /<c\b[^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(xml))) {
    const openTag = match[0];
    if (attrOf(openTag, 'r') !== cellRef) continue;
    const start = match.index;
    if (/\/\s*>$/.test(openTag)) {
      return { start, end: start + openTag.length, openTag };
    }
    const close = xml.indexOf('</c>', start + openTag.length);
    if (close < 0) return null;
    return { start, end: close + 4, openTag };
  }
  return null;
}

function insertXlsxCellWithXml(
  xml: string,
  cellRef: string,
  newCell: string
): string | null {
  const refMatch = /^([A-Z]+)(\d+)$/.exec(cellRef);
  if (!refMatch) return null;
  const rowNum = Number(refMatch[2]);
  const targetCol = cellColumnIndex(cellRef);
  const sheetDataOpen = /<sheetData\b[^>]*>/.exec(xml);
  if (!sheetDataOpen) return null;
  if (/\/\s*>$/.test(sheetDataOpen[0])) {
    const openTag = sheetDataOpen[0].replace(/\/\s*>$/, '>');
    const at = sheetDataOpen.index;
    return (
      xml.slice(0, at) +
      `${openTag}<row r="${rowNum}">${newCell}</row></sheetData>` +
      xml.slice(at + sheetDataOpen[0].length)
    );
  }
  const innerStart = sheetDataOpen.index + sheetDataOpen[0].length;
  const sheetDataClose = xml.indexOf('</sheetData>', innerStart);
  if (sheetDataClose < 0) return null;
  const inner = xml.slice(innerStart, sheetDataClose);
  const rows: Array<{
    start: number;
    end: number;
    rowNum: number;
    openTag: string;
    selfClosing: boolean;
  }> = [];
  const rowRe = /<row\b[^>]*>/g;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(inner))) {
    const openTag = rowMatch[0];
    const start = rowMatch.index;
    const selfClosing = /\/\s*>$/.test(openTag);
    let end: number;
    if (selfClosing) {
      end = start + openTag.length;
    } else {
      const close = inner.indexOf('</row>', start + openTag.length);
      if (close < 0) break;
      end = close + 6;
    }
    const rowNumber = Number(attrOf(openTag, 'r'));
    if (Number.isFinite(rowNumber)) {
      rows.push({ start, end, rowNum: rowNumber, openTag, selfClosing });
    }
    rowRe.lastIndex = end;
  }
  const targetRow = rows.find((row) => row.rowNum === rowNum);
  if (targetRow) {
    if (targetRow.selfClosing) {
      const expanded = `<row${targetRow.openTag
        .replace(/^<row\b/, '')
        .replace(/\/\s*>$/, '>')}${newCell}</row>`;
      const newInner =
        inner.slice(0, targetRow.start) + expanded + inner.slice(targetRow.end);
      return xml.slice(0, innerStart) + newInner + xml.slice(sheetDataClose);
    }
    const rowInnerStart = targetRow.start + targetRow.openTag.length;
    const rowInnerEnd = targetRow.end - 6;
    const rowInner = inner.slice(rowInnerStart, rowInnerEnd);
    const cellRe = /<c\b[^>]*>/g;
    let cellMatch: RegExpExecArray | null;
    let insertAt = rowInner.length;
    while ((cellMatch = cellRe.exec(rowInner))) {
      const ref = attrOf(cellMatch[0], 'r');
      if (ref && cellColumnIndex(ref) > targetCol) {
        insertAt = cellMatch.index;
        break;
      }
    }
    const newRowInner =
      rowInner.slice(0, insertAt) + newCell + rowInner.slice(insertAt);
    const newInner =
      inner.slice(0, rowInnerStart) + newRowInner + inner.slice(rowInnerEnd);
    return xml.slice(0, innerStart) + newInner + xml.slice(sheetDataClose);
  }
  const nextRow = rows.find((row) => row.rowNum > rowNum);
  const insertAt = nextRow ? nextRow.start : inner.length;
  const rowXml = `<row r="${rowNum}">${newCell}</row>`;
  const newInner = inner.slice(0, insertAt) + rowXml + inner.slice(insertAt);
  return xml.slice(0, innerStart) + newInner + xml.slice(sheetDataClose);
}

function insertXlsxCell(
  xml: string,
  cellRef: string,
  value: string | number | boolean
): string | null {
  return insertXlsxCellWithXml(xml, cellRef, makeXlsxCellXml(cellRef, value));
}

function editXlsxSetCell(
  buffer: Buffer,
  path: string,
  props: Record<string, unknown>
): NativeOfficeEditOutcome {
  const match = /^\/([^/]+)\/([A-Za-z]{1,3}[1-9]\d*)$/.exec(path);
  if (!match) {
    return {
      ok: false,
      reason: `原生回退仅支持 xlsx 路径 /<工作表名>/<单元格>（收到：${path || '(空)'}）`,
    };
  }
  const rawSheet = match[1]!;
  const sheetName = rawSheet.replace(/^'(.*)'$/, '$1').replace(/''/g, "'");
  const cellRef = match[2]!.toUpperCase();
  const rawValue =
    props.value !== undefined && props.value !== null
      ? props.value
      : props.text;
  if (
    typeof rawValue !== 'string' &&
    typeof rawValue !== 'number' &&
    typeof rawValue !== 'boolean'
  ) {
    return {
      ok: false,
      reason: 'xlsx 原生回退需要 props.value 或 props.text（字符串/数字/布尔）',
    };
  }
  const zip = ZipArchive.open(buffer);
  const sheetPath = resolveXlsxSheetPath(zip, sheetName);
  if (!sheetPath) return { ok: false, reason: `未找到工作表：${sheetName}` };
  if (!zip.names().includes(sheetPath)) {
    return { ok: false, reason: `xlsx 缺少工作表条目：${sheetPath}` };
  }
  const sheetXml = zip.readText(sheetPath);
  const updated = replaceXlsxCell(sheetXml, cellRef, rawValue);
  let nextXml: string;
  let created = false;
  if (updated.found) {
    nextXml = updated.xml;
  } else {
    const inserted = insertXlsxCell(sheetXml, cellRef, rawValue);
    if (!inserted) {
      return {
        ok: false,
        reason: `无法写入单元格：${sheetName}!${cellRef}（工作表缺少 sheetData）`,
      };
    }
    nextXml = inserted;
    created = true;
  }
  const out = rewriteZipEntry(buffer, sheetPath, Buffer.from(nextXml, 'utf8'));
  return {
    ok: true,
    buffer: out,
    summary: `xlsx 单元格 ${sheetName}!${cellRef} ${created ? '已新建' : '已更新'}（原生回退）`,
  };
}

function editXlsxRemoveCell(
  buffer: Buffer,
  path: string
): NativeOfficeEditOutcome {
  const match = /^\/([^/]+)\/([A-Za-z]{1,3}[1-9]\d*)$/.exec(path);
  if (!match) {
    return {
      ok: false,
      reason: `xlsx 原生回退 remove 仅支持 /<工作表名>/<单元格>（收到：${path || '(空)'}）`,
    };
  }
  const sheetName = match[1]!.replace(/^'(.*)'$/, '$1').replace(/''/g, "'");
  const cellRef = match[2]!.toUpperCase();
  const zip = ZipArchive.open(buffer);
  const sheetPath = resolveXlsxSheetPath(zip, sheetName);
  if (!sheetPath) return { ok: false, reason: `未找到工作表：${sheetName}` };
  if (!zip.names().includes(sheetPath)) {
    return { ok: false, reason: `xlsx 缺少工作表条目：${sheetPath}` };
  }
  const sheetXml = zip.readText(sheetPath);
  const range = findXlsxCellRange(sheetXml, cellRef);
  if (!range) {
    return {
      ok: false,
      reason: `找不到单元格：${sheetName}!${cellRef}`,
    };
  }
  const nextXml = sheetXml.slice(0, range.start) + sheetXml.slice(range.end);
  const out = rewriteZipEntry(buffer, sheetPath, Buffer.from(nextXml, 'utf8'));
  return {
    ok: true,
    buffer: out,
    summary: `xlsx 单元格 ${sheetName}!${cellRef} 已删除（原生回退）`,
  };
}

/** xlsx 单元格公式写入（set_formula，原生 OOXML，2026-12-25 八批）。 */
export function setXlsxCellFormula(
  buffer: Buffer,
  path: string,
  props: Record<string, unknown>
): NativeOfficeEditOutcome {
  try {
    const match = /^\/([^/]+)\/([A-Za-z]{1,3}[1-9]\d*)$/.exec(path);
    if (!match) {
      return {
        ok: false,
        reason: `set_formula 仅支持 xlsx 路径 /<工作表名>/<A1>（收到：${path || '(空)'}）`,
      };
    }
    const rawSheet = match[1]!;
    const sheetName = rawSheet.replace(/^'(.*)'$/, '$1').replace(/''/g, "'");
    const cellRef = match[2]!.toUpperCase();
    const rawFormula = props.formula;
    if (typeof rawFormula !== 'string' || rawFormula.trim() === '') {
      return {
        ok: false,
        reason: 'set_formula 需要 props.formula（非空公式字符串）',
      };
    }
    let formula = rawFormula.trim();
    if (formula.startsWith('=')) formula = formula.slice(1).trim();
    if (formula === '' || formula.length > 8192) {
      return {
        ok: false,
        reason: 'props.formula 非法（公式不能为空且不超过 8192 字符）',
      };
    }
    const zip = ZipArchive.open(buffer);
    const names = zip.names();
    const sheetPath = resolveXlsxSheetPath(zip, sheetName);
    if (!sheetPath) return { ok: false, reason: `未找到工作表：${sheetName}` };
    if (!names.includes(sheetPath)) {
      return { ok: false, reason: `xlsx 缺少工作表条目：${sheetPath}` };
    }
    const sheetXml = zip.readText(sheetPath);
    let nextSheetXml: string;
    let created = false;
    const existing = findXlsxCellRange(sheetXml, cellRef);
    if (existing) {
      const style = attrOf(existing.openTag, 's');
      const styleAttr = style !== undefined ? ` s="${xmlEscape(style)}"` : '';
      const newCell = `<c r="${cellRef}"${styleAttr} t="str"><f>${xmlEscape(formula)}</f><v></v></c>`;
      nextSheetXml =
        sheetXml.slice(0, existing.start) +
        newCell +
        sheetXml.slice(existing.end);
    } else {
      const newCell = `<c r="${cellRef}" t="str"><f>${xmlEscape(formula)}</f><v></v></c>`;
      const inserted = insertXlsxCellWithXml(sheetXml, cellRef, newCell);
      if (!inserted) {
        return {
          ok: false,
          reason: `无法写入单元格：${sheetName}!${cellRef}（工作表缺少 sheetData）`,
        };
      }
      nextSheetXml = inserted;
      created = true;
    }
    const replacements = new Map<string, Buffer>([
      [sheetPath, Buffer.from(nextSheetXml, 'utf8')],
    ]);
    if (names.includes('xl/workbook.xml')) {
      const workbookXml = zip.readText('xl/workbook.xml');
      const calcRe = /<calcPr\b[^>]*\/>|<calcPr\b[^>]*>[\s\S]*?<\/calcPr>/;
      const calcMatch = calcRe.exec(workbookXml);
      let updatedWorkbook: string;
      if (calcMatch) {
        const openTag =
          /^<calcPr\b[^>]*>/.exec(calcMatch[0])?.[0] ?? calcMatch[0];
        const updatedOpen = setXmlAttr(openTag, 'fullCalcOnLoad', '1');
        const replaced = /\/\s*>$/.test(openTag)
          ? updatedOpen
          : updatedOpen + calcMatch[0].slice(openTag.length);
        updatedWorkbook =
          workbookXml.slice(0, calcMatch.index) +
          replaced +
          workbookXml.slice(calcMatch.index + calcMatch[0].length);
      } else {
        const closeIndex = workbookXml.lastIndexOf('</workbook>');
        if (closeIndex < 0) {
          return { ok: false, reason: 'xlsx 缺少 workbook 闭合标签' };
        }
        updatedWorkbook =
          workbookXml.slice(0, closeIndex) +
          '<calcPr fullCalcOnLoad="1"/>' +
          workbookXml.slice(closeIndex);
      }
      if (updatedWorkbook !== workbookXml) {
        replacements.set(
          'xl/workbook.xml',
          Buffer.from(updatedWorkbook, 'utf8')
        );
      }
    }
    const out = rewriteZipEntries(buffer, replacements);
    return {
      ok: true,
      buffer: out,
      summary: `xlsx 单元格 ${sheetName}!${cellRef} 公式已${created ? '新建' : '设置'}（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置公式失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ─── pptx 形状文本替换 ────────────────────────────────────────

/** 解析 ZIP 内相对路径（baseDir 为源文件所在目录，如 `ppt`） */
function resolveZipRelativePath(
  baseDir: string,
  target: string
): string | null {
  const cleaned = target.replace(/\\/g, '/');
  const combined = cleaned.startsWith('/')
    ? cleaned.slice(1)
    : `${baseDir}/${cleaned}`;
  const parts: string[] = [];
  for (const part of combined.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.length > 0 ? parts.join('/') : null;
}

/** 按放映顺序（p:sldIdLst）解析第 N 张幻灯片对应的 ZIP 条目路径 */
export function resolvePptxSlidePath(
  zip: ZipArchive,
  slideIndex: number
): string | null {
  const names = zip.names();
  if (!names.includes('ppt/presentation.xml')) return null;
  const presentation = zip.readText('ppt/presentation.xml');
  const listMatch = /<p:sldIdLst\b[^>]*>([\s\S]*?)<\/p:sldIdLst>/.exec(
    presentation
  );
  const rids: string[] = [];
  const idRe = /<p:sldId\b[^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = idRe.exec(listMatch?.[1] ?? ''))) {
    const rid = attrOf(match[0], 'r:id') ?? attrOf(match[0], 'id');
    if (rid) rids.push(rid);
  }
  const rid = rids[slideIndex - 1];
  if (!rid) return null;
  const relsPath = 'ppt/_rels/presentation.xml.rels';
  if (!names.includes(relsPath)) return null;
  const rels = zip.readText(relsPath);
  const relRe = /<Relationship\b[^>]*>/g;
  while ((match = relRe.exec(rels))) {
    if (attrOf(match[0], 'Id') !== rid) continue;
    const target = attrOf(match[0], 'Target');
    return target ? resolveZipRelativePath('ppt', target) : null;
  }
  return null;
}

function replacePptxShapeText(shapeXml: string, newText: string): string {
  const escaped = xmlEscape(newText);
  const preserve = /^\s|\s$/.test(newText);
  let replaced = false;
  const updated = shapeXml.replace(
    /<a:t\b([^>]*?)(?:\/>|>([\s\S]*?)<\/a:t>)/g,
    (_full, rawAttrs: string) => {
      const attrs = rawAttrs.replace(/\/\s*$/, '');
      if (!replaced) {
        replaced = true;
        const withPreserve =
          preserve && !/xml:space\s*=/.test(attrs)
            ? `${attrs} xml:space="preserve"`
            : attrs;
        return `<a:t${withPreserve}>${escaped}</a:t>`;
      }
      return `<a:t${attrs}></a:t>`;
    }
  );
  if (!replaced) {
    throw new Error('shape 缺少文本节点 a:t（仅支持含文本的形状）');
  }
  return updated;
}

function editPptxSetShape(
  buffer: Buffer,
  path: string,
  props: Record<string, unknown>
): NativeOfficeEditOutcome {
  const match = /^\/slide\[(\d+)\]\/shape\[(\d+)\]$/.exec(path);
  if (!match) {
    return {
      ok: false,
      reason: `原生回退仅支持 pptx 路径 /slide[N]/shape[M]（收到：${path || '(空)'}）`,
    };
  }
  const slideIndex = Number(match[1]);
  const shapeIndex = Number(match[2]);
  if (
    !Number.isInteger(slideIndex) ||
    slideIndex < 1 ||
    !Number.isInteger(shapeIndex) ||
    shapeIndex < 1
  ) {
    return { ok: false, reason: `幻灯片/形状序号非法：${path}` };
  }
  const textValue = props.text;
  if (typeof textValue !== 'string' && typeof textValue !== 'number') {
    return {
      ok: false,
      reason: 'pptx 原生回退需要 props.text（字符串或数字）',
    };
  }
  const newText = String(textValue);
  const zip = ZipArchive.open(buffer);
  const slidePath = resolvePptxSlidePath(zip, slideIndex);
  if (!slidePath || !zip.names().includes(slidePath)) {
    return {
      ok: false,
      reason: `找不到幻灯片 /slide[${slideIndex}]（${slidePath ?? '无对应条目'}）`,
    };
  }
  const slideXml = zip.readText(slidePath);
  const treeOpen = /<p:spTree\b[^>]*>/.exec(slideXml);
  if (!treeOpen) return { ok: false, reason: 'pptx 幻灯片缺少 p:spTree 节点' };
  const treeStart = treeOpen.index + treeOpen[0].length;
  const treeClose = slideXml.indexOf('</p:spTree>', treeStart);
  if (treeClose < 0) return { ok: false, reason: 'pptx p:spTree 未闭合' };
  const treeXml = slideXml.slice(treeStart, treeClose);
  const ranges = findDirectChildTagRanges(treeXml, 'p:sp');
  if (shapeIndex > ranges.length) {
    return {
      ok: false,
      reason: `找不到形状 /slide[${slideIndex}]/shape[${shapeIndex}]（该页共 ${ranges.length} 个文本形状）`,
    };
  }
  const range = ranges[shapeIndex - 1]!;
  const shapeXml = treeXml.slice(range.start, range.end);
  const updatedShape = replacePptxShapeText(shapeXml, newText);
  const newTree =
    treeXml.slice(0, range.start) + updatedShape + treeXml.slice(range.end);
  const newSlide =
    slideXml.slice(0, treeStart) + newTree + slideXml.slice(treeClose);
  const out = rewriteZipEntry(buffer, slidePath, Buffer.from(newSlide, 'utf8'));
  return {
    ok: true,
    buffer: out,
    summary: `pptx 形状 /slide[${slideIndex}]/shape[${shapeIndex}] 文本已替换（原生回退）`,
  };
}

function pptxTextboxXml(
  id: number,
  text: string,
  x: number,
  y: number,
  cx: number,
  cy: number
): string {
  const preserve = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : '';
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="TextBox ${id}"/>` +
    '<p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>' +
    `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
    '<p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>' +
    `<a:p><a:r><a:rPr lang="zh-CN" sz="1800"/><a:t${preserve}>${xmlEscape(text)}</a:t></a:r></a:p>` +
    '</p:txBody></p:sp>'
  );
}

function toEmuValue(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.round(value * 914400);
  }
  if (typeof value === 'string') {
    const cm = /^([0-9.]+)\s*cm$/i.exec(value.trim());
    if (cm) return Math.round(Number(cm[1]) * 360000);
    const inches = /^([0-9.]+)\s*in(?:ch(?:es)?)?$/i.exec(value.trim());
    if (inches) return Math.round(Number(inches[1]) * 914400);
  }
  return fallback;
}

function editPptxAddTextbox(
  buffer: Buffer,
  parent: string,
  type: string,
  props: Record<string, unknown>
): NativeOfficeEditOutcome {
  if (type !== 'textbox') {
    return {
      ok: false,
      reason: `pptx 原生回退 add 仅支持 type=textbox（收到 type=${type || '(空)'}）`,
    };
  }
  const parentMatch = /^\/slide\[(\d+)\]$/.exec(parent);
  if (!parentMatch) {
    return {
      ok: false,
      reason: `pptx 原生回退 add 仅支持 parent=/slide[N]（收到 parent=${parent || '(空)'}）`,
    };
  }
  const slideIndex = Number(parentMatch[1]);
  if (!Number.isInteger(slideIndex) || slideIndex < 1) {
    return { ok: false, reason: `幻灯片序号非法：${parent}` };
  }
  const textValue = props.text;
  if (typeof textValue !== 'string' && typeof textValue !== 'number') {
    return {
      ok: false,
      reason: 'pptx 原生回退 add textbox 需要 props.text（字符串或数字）',
    };
  }
  const zip = ZipArchive.open(buffer);
  const slidePath = resolvePptxSlidePath(zip, slideIndex);
  if (!slidePath || !zip.names().includes(slidePath)) {
    return {
      ok: false,
      reason: `找不到幻灯片 /slide[${slideIndex}]（${slidePath ?? '无对应条目'}）`,
    };
  }
  const slideXml = zip.readText(slidePath);
  const treeOpen = /<p:spTree\b[^>]*>/.exec(slideXml);
  if (!treeOpen) return { ok: false, reason: 'pptx 幻灯片缺少 p:spTree 节点' };
  const treeStart = treeOpen.index + treeOpen[0].length;
  const treeClose = slideXml.indexOf('</p:spTree>', treeStart);
  if (treeClose < 0) return { ok: false, reason: 'pptx p:spTree 未闭合' };
  const treeXml = slideXml.slice(treeStart, treeClose);
  const existingShapes = findDirectChildTagRanges(treeXml, 'p:sp').length;
  let maxId = 1;
  const idRe = /\bid="(\d+)"/g;
  let idMatch: RegExpExecArray | null;
  while ((idMatch = idRe.exec(slideXml))) {
    const id = Number(idMatch[1]);
    if (Number.isFinite(id) && id > maxId) maxId = id;
  }
  const x = toEmuValue(props.x, 914400);
  const y = toEmuValue(props.y, 1_500_000 + existingShapes * 600_000);
  const cx = toEmuValue(props.width, 7_000_000);
  const cy = toEmuValue(props.height, 1_000_000);
  const shapeXml = pptxTextboxXml(maxId + 1, String(textValue), x, y, cx, cy);
  const newTree = treeXml + shapeXml;
  const newSlide =
    slideXml.slice(0, treeStart) + newTree + slideXml.slice(treeClose);
  const out = rewriteZipEntry(buffer, slidePath, Buffer.from(newSlide, 'utf8'));
  return {
    ok: true,
    buffer: out,
    summary: `pptx 已向 /slide[${slideIndex}] 添加文本框 shape[${existingShapes + 1}]（原生回退）`,
  };
}

function editPptxRemoveShape(
  buffer: Buffer,
  path: string
): NativeOfficeEditOutcome {
  const match = /^\/slide\[(\d+)\]\/shape\[(\d+)\]$/.exec(path);
  if (!match) {
    return {
      ok: false,
      reason: `pptx 原生回退 remove 仅支持 /slide[N]/shape[M]（收到：${path || '(空)'}）`,
    };
  }
  const slideIndex = Number(match[1]);
  const shapeIndex = Number(match[2]);
  if (
    !Number.isInteger(slideIndex) ||
    slideIndex < 1 ||
    !Number.isInteger(shapeIndex) ||
    shapeIndex < 1
  ) {
    return { ok: false, reason: `幻灯片/形状序号非法：${path}` };
  }
  const zip = ZipArchive.open(buffer);
  const slidePath = resolvePptxSlidePath(zip, slideIndex);
  if (!slidePath || !zip.names().includes(slidePath)) {
    return {
      ok: false,
      reason: `找不到幻灯片 /slide[${slideIndex}]（${slidePath ?? '无对应条目'}）`,
    };
  }
  const slideXml = zip.readText(slidePath);
  const treeOpen = /<p:spTree\b[^>]*>/.exec(slideXml);
  if (!treeOpen) return { ok: false, reason: 'pptx 幻灯片缺少 p:spTree 节点' };
  const treeStart = treeOpen.index + treeOpen[0].length;
  const treeClose = slideXml.indexOf('</p:spTree>', treeStart);
  if (treeClose < 0) return { ok: false, reason: 'pptx p:spTree 未闭合' };
  const treeXml = slideXml.slice(treeStart, treeClose);
  const ranges = findDirectChildTagRanges(treeXml, 'p:sp');
  if (shapeIndex > ranges.length) {
    return {
      ok: false,
      reason: `找不到形状 /slide[${slideIndex}]/shape[${shapeIndex}]（该页共 ${ranges.length} 个文本形状）`,
    };
  }
  const range = ranges[shapeIndex - 1]!;
  const newTree = treeXml.slice(0, range.start) + treeXml.slice(range.end);
  const newSlide =
    slideXml.slice(0, treeStart) + newTree + slideXml.slice(treeClose);
  const out = rewriteZipEntry(buffer, slidePath, Buffer.from(newSlide, 'utf8'));
  return {
    ok: true,
    buffer: out,
    summary: `pptx 形状 /slide[${slideIndex}]/shape[${shapeIndex}] 已删除（原生回退）`,
  };
}

// ─── find_replace（原生文本节点替换） ─────────────────────────

function replaceTextNodeContent(
  xml: string,
  tagName: string,
  find: string,
  replacement: string
): { xml: string; count: number } {
  let count = 0;
  const re = new RegExp(
    `<${tagName}\\b([^>]*)>([\\s\\S]*?)<\\/${tagName}>`,
    'g'
  );
  const nextXml = xml.replace(
    re,
    (full: string, rawAttrs: string, inner: string) => {
      const decoded = decodeXmlEntities(inner);
      if (!decoded.includes(find)) return full;
      const occurrences = decoded.split(find).length - 1;
      count += occurrences;
      const replaced = decoded.split(find).join(replacement);
      const preserve =
        /^\s|\s$/.test(replaced) && !/xml:space\s*=/.test(rawAttrs)
          ? ' xml:space="preserve"'
          : '';
      return `<${tagName}${rawAttrs}${preserve}>${xmlEscape(replaced)}</${tagName}>`;
    }
  );
  return { xml: nextXml, count };
}

function editFindReplace(
  buffer: Buffer,
  format: string,
  props: Record<string, unknown>
): NativeOfficeEditOutcome {
  const find = typeof props.find === 'string' ? props.find : '';
  if (!find) {
    return { ok: false, reason: 'find_replace 需要 props.find（非空字符串）' };
  }
  const rawReplace = props.replace;
  if (typeof rawReplace !== 'string' && typeof rawReplace !== 'number') {
    return {
      ok: false,
      reason: 'find_replace 需要 props.replace（字符串或数字，可为空字符串）',
    };
  }
  const replacement = String(rawReplace);
  const zip = ZipArchive.open(buffer);
  const names = zip.names();
  let entryPredicate: (name: string) => boolean;
  let tagName: string;
  if (format === 'docx') {
    entryPredicate = (name) =>
      /^word\/(document|header\d+|footer\d+|footnotes|endnotes)\.xml$/.test(
        name
      );
    tagName = 'w:t';
  } else if (format === 'xlsx') {
    entryPredicate = (name) =>
      name === 'xl/sharedStrings.xml' ||
      /^xl\/worksheets\/sheet\d+\.xml$/.test(name);
    tagName = 't';
  } else if (format === 'pptx') {
    entryPredicate = (name) =>
      /^ppt\/(slides|notesSlides)\/(slide|notesSlide)\d+\.xml$/.test(name);
    tagName = 'a:t';
  } else {
    return { ok: false, reason: `原生回退暂不支持 ${format} 格式` };
  }
  const replacements = new Map<string, Buffer>();
  let total = 0;
  for (const name of names) {
    if (!entryPredicate(name)) continue;
    const xml = zip.readText(name);
    const result = replaceTextNodeContent(xml, tagName, find, replacement);
    if (result.count > 0) {
      total += result.count;
      replacements.set(name, Buffer.from(result.xml, 'utf8'));
    }
  }
  if (total === 0) {
    return { ok: false, reason: `未找到要替换的文本：${find}` };
  }
  const out = rewriteZipEntries(buffer, replacements);
  return {
    ok: true,
    buffer: out,
    summary: `已替换 ${total} 处文本（原生回退）`,
  };
}

// ─── 公共入口 ─────────────────────────────────────────────────

type NativeBatchCommand =
  | { command: 'set'; path: string; props: Record<string, unknown> }
  | { command: 'remove'; path: string }
  | {
      command: 'add';
      parent: string;
      type: string;
      props: Record<string, unknown>;
    };

/** 解析 op=batch 的命令数组（支持 command/op = set / add / remove） */
function parseNativeBatchCommands(
  raw: unknown
):
  | { ok: true; commands: NativeBatchCommand[] }
  | { ok: false; reason: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, reason: 'batch 需要非空 commands 数组' };
  }
  const commands: NativeBatchCommand[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, reason: `batch 第 ${i + 1} 条命令不是对象` };
    }
    const rec = item as Record<string, unknown>;
    const cmd = rec['command'] ?? rec['op'];
    if (cmd === 'set') {
      const path = typeof rec['path'] === 'string' ? rec['path'] : '';
      const props = asProps(rec['props']);
      if (!props) {
        return { ok: false, reason: `batch 第 ${i + 1} 条缺少 props 对象` };
      }
      commands.push({ command: 'set', path, props });
      continue;
    }
    if (cmd === 'add') {
      const parent = typeof rec['parent'] === 'string' ? rec['parent'] : '';
      const type = typeof rec['type'] === 'string' ? rec['type'] : '';
      const props = asProps(rec['props']) ?? {};
      commands.push({ command: 'add', parent, type, props });
      continue;
    }
    if (cmd === 'remove') {
      const path = typeof rec['path'] === 'string' ? rec['path'] : '';
      commands.push({ command: 'remove', path });
      continue;
    }
    return {
      ok: false,
      reason: `原生批量回退仅支持 command=set/add/remove（第 ${i + 1} 条为 ${String(cmd ?? '(空)')}）`,
    };
  }
  return { ok: true, commands };
}

/** 校验单条 set 命令是否由原生回退支持（null = 支持，否则返回原因） */
function checkNativeSetSupported(
  format: string,
  path: string,
  props: Record<string, unknown> | null
): string | null {
  if (format === 'docx') {
    if (!/^\/body\/p\[\d+\]$/.test(path)) {
      return `docx 原生回退仅支持 /body/p[N] 段落文本（收到：${path || '(空)'}）`;
    }
    if (
      !props ||
      (typeof props.text !== 'string' && typeof props.text !== 'number')
    ) {
      return 'docx 原生回退需要 props.text';
    }
    return null;
  }
  if (format === 'xlsx') {
    if (!/^\/[^/]+\/[A-Za-z]{1,3}[1-9]\d*$/.test(path)) {
      return `xlsx 原生回退仅支持 /<工作表名>/<单元格>（收到：${path || '(空)'}）`;
    }
    if (!props || (props.value === undefined && props.text === undefined)) {
      return 'xlsx 原生回退需要 props.value 或 props.text';
    }
    return null;
  }
  if (format === 'pptx') {
    if (!/^\/slide\[\d+\]\/shape\[\d+\]$/.test(path)) {
      return `pptx 原生回退仅支持 /slide[N]/shape[M] 文本（收到：${path || '(空)'}）`;
    }
    if (
      !props ||
      (typeof props.text !== 'string' && typeof props.text !== 'number')
    ) {
      return 'pptx 原生回退需要 props.text';
    }
    return null;
  }
  return `原生回退暂不支持 ${format} 格式`;
}

function checkNativeAddSupported(
  format: string,
  parent: string,
  type: string,
  props: Record<string, unknown>
): string | null {
  if (format === 'docx') {
    if (parent !== '/body' || type !== 'p') {
      return `docx 原生回退 add 仅支持 parent=/body + type=p（收到 parent=${parent || '(空)'}, type=${type || '(空)'}）`;
    }
    if (typeof props.text !== 'string' && typeof props.text !== 'number') {
      return 'docx 原生回退 add 需要 props.text';
    }
    return null;
  }
  if (format === 'pptx') {
    if (!/^\/slide\[\d+\]$/.test(parent) || type !== 'textbox') {
      return `pptx 原生回退 add 仅支持 parent=/slide[N] + type=textbox（收到 parent=${parent || '(空)'}, type=${type || '(空)'}）`;
    }
    if (typeof props.text !== 'string' && typeof props.text !== 'number') {
      return 'pptx 原生回退 add textbox 需要 props.text';
    }
    return null;
  }
  if (format === 'xlsx') {
    return 'xlsx 原生回退暂不支持 add（可用 op=set 新建单元格）';
  }
  return `原生回退暂不支持 ${format} 格式`;
}

function checkNativeRemoveSupported(
  format: string,
  path: string
): string | null {
  if (format === 'docx') {
    if (!/^\/body\/p\[\d+\]$/.test(path)) {
      return `docx 原生回退 remove 仅支持 /body/p[N]（收到：${path || '(空)'}）`;
    }
    return null;
  }
  if (format === 'xlsx') {
    if (!/^\/[^/]+\/[A-Za-z]{1,3}[1-9]\d*$/.test(path)) {
      return `xlsx 原生回退 remove 仅支持 /<工作表名>/<单元格>（收到：${path || '(空)'}）`;
    }
    return null;
  }
  if (format === 'pptx') {
    if (!/^\/slide\[\d+\]\/shape\[\d+\]$/.test(path)) {
      return `pptx 原生回退 remove 仅支持 /slide[N]/shape[M]（收到：${path || '(空)'}）`;
    }
    return null;
  }
  return `原生回退暂不支持 ${format} 格式`;
}

function checkNativeCommandSupported(
  format: string,
  command: NativeBatchCommand
): string | null {
  if (command.command === 'set') {
    return checkNativeSetSupported(format, command.path, command.props);
  }
  if (command.command === 'add') {
    return checkNativeAddSupported(
      format,
      command.parent,
      command.type,
      command.props
    );
  }
  return checkNativeRemoveSupported(format, command.path);
}

/** 预检：该 op/格式/路径/属性是否由原生回退支持（supported=false 时返回原因） */
export function checkNativeOfficeEditSupported(
  format: string,
  op: string,
  input: Record<string, unknown>
): { supported: true } | { supported: false; reason: string } {
  if (format !== 'docx' && format !== 'xlsx' && format !== 'pptx') {
    return { supported: false, reason: `原生回退暂不支持 ${format} 格式` };
  }
  if (op === 'batch') {
    const parsed = parseNativeBatchCommands(input['commands']);
    if (!parsed.ok) return { supported: false, reason: parsed.reason };
    for (let i = 0; i < parsed.commands.length; i++) {
      const reason = checkNativeCommandSupported(format, parsed.commands[i]!);
      if (reason) {
        return { supported: false, reason: `batch 第 ${i + 1} 条：${reason}` };
      }
    }
    return { supported: true };
  }
  if (op === 'find_replace') {
    const props = asProps(input['props']);
    if (!props || typeof props.find !== 'string' || !props.find) {
      return {
        supported: false,
        reason: 'find_replace 需要 props.find（非空字符串）',
      };
    }
    if (
      typeof props.replace !== 'string' &&
      typeof props.replace !== 'number'
    ) {
      return {
        supported: false,
        reason: 'find_replace 需要 props.replace（字符串或数字，可为空字符串）',
      };
    }
    return { supported: true };
  }
  if (op === 'set') {
    const path = typeof input['path'] === 'string' ? input['path'] : '';
    const props = asProps(input['props']);
    const reason = checkNativeSetSupported(format, path, props);
    return reason ? { supported: false, reason } : { supported: true };
  }
  if (op === 'add') {
    const parent = typeof input['parent'] === 'string' ? input['parent'] : '';
    const type = typeof input['type'] === 'string' ? input['type'] : '';
    const reason = checkNativeAddSupported(
      format,
      parent,
      type,
      asProps(input['props']) ?? {}
    );
    return reason ? { supported: false, reason } : { supported: true };
  }
  if (op === 'remove') {
    const path = typeof input['path'] === 'string' ? input['path'] : '';
    const reason = checkNativeRemoveSupported(format, path);
    return reason ? { supported: false, reason } : { supported: true };
  }
  return {
    supported: false,
    reason: `原生回退仅支持 op=set / add / remove / batch / find_replace（收到 op=${op}）`,
  };
}

function applyNativeCommand(
  buffer: Buffer,
  format: string,
  command: NativeBatchCommand
): NativeOfficeEditOutcome {
  if (command.command === 'set') {
    if (format === 'docx') {
      return editDocxSetParagraph(buffer, command.path, command.props);
    }
    if (format === 'xlsx') {
      return editXlsxSetCell(buffer, command.path, command.props);
    }
    if (format === 'pptx') {
      return editPptxSetShape(buffer, command.path, command.props);
    }
    return { ok: false, reason: `原生回退暂不支持 ${format} 格式` };
  }
  if (command.command === 'add') {
    if (format === 'docx') {
      return editDocxAddParagraph(
        buffer,
        command.parent,
        command.type,
        command.props
      );
    }
    if (format === 'pptx') {
      return editPptxAddTextbox(
        buffer,
        command.parent,
        command.type,
        command.props
      );
    }
    return { ok: false, reason: `xlsx 原生回退暂不支持 add` };
  }
  if (format === 'docx') return editDocxRemoveParagraph(buffer, command.path);
  if (format === 'xlsx') return editXlsxRemoveCell(buffer, command.path);
  if (format === 'pptx') return editPptxRemoveShape(buffer, command.path);
  return { ok: false, reason: `原生回退暂不支持 ${format} 格式` };
}

/** 执行原生局部编辑（失败返回 reason，调用方按 tool_error 上报；不抛异常） */
export function applyNativeOfficeEdit(
  input: NativeOfficeEditInput
): NativeOfficeEditOutcome {
  try {
    if (input.op === 'batch') {
      const parsed = parseNativeBatchCommands(input.commands);
      if (!parsed.ok) return { ok: false, reason: parsed.reason };
      let current = input.buffer;
      const summaries: string[] = [];
      for (let i = 0; i < parsed.commands.length; i++) {
        const step = applyNativeCommand(
          current,
          input.format,
          parsed.commands[i]!
        );
        if (!step.ok) {
          return {
            ok: false,
            reason: `batch 第 ${i + 1} 条失败：${step.reason}`,
          };
        }
        current = step.buffer;
        summaries.push(step.summary);
      }
      return {
        ok: true,
        buffer: current,
        summary: `批量 ${parsed.commands.length} 项已应用（原生回退）：${summaries.join('；')}`,
      };
    }
    if (input.op === 'find_replace') {
      return editFindReplace(input.buffer, input.format, input.props);
    }
    if (input.op === 'set') {
      return applyNativeCommand(input.buffer, input.format, {
        command: 'set',
        path: input.path,
        props: input.props,
      });
    }
    if (input.op === 'add') {
      return applyNativeCommand(input.buffer, input.format, {
        command: 'add',
        parent: input.parent ?? '',
        type: input.type ?? '',
        props: input.props,
      });
    }
    if (input.op === 'remove') {
      return applyNativeCommand(input.buffer, input.format, {
        command: 'remove',
        path: input.path,
      });
    }
    return { ok: false, reason: `不支持的原生操作：${input.op}` };
  } catch (err) {
    // @ignore-catch — 回退解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `原生回退失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
