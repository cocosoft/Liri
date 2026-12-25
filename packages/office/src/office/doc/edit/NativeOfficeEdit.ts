/**
 * OOXML 原生局部编辑回退（阶段 4，2026-12-25）
 *
 * 仅当本机 officecli 不可用时，为**最基础的文本级替换**提供离线回退，scope 刻意收窄：
 * - docx：`op=set` + `path=/body/p[N]` + `props.text`：替换段落文本（保留段落属性与首个
 *   文本 run 的格式，其余 run 文本清空，非文本节点如批注/绘图保留）；
 * - xlsx：`op=set` + `path=/<工作表名>/<A1>` + `props.value|text`：替换**已存在**单元格
 *   内容（保留样式索引 `s`；字符串写为 inlineStr，数字/布尔按对应类型）；
 * - pptx 与其余 op/路径一律不支持（由调用方如实返回 env_unavailable，不伪造成功）。
 *
 * 不变式：输出只改目标 XML 条目，其余 ZIP 条目原样保留；调用方仍执行
 * `validateOoxmlBuffer`、版本复检与原子重命名。
 */
import {
  buildZipArchive,
  ZipArchive,
  type ZipWriteEntry,
} from '@openliri/infra/media/doc/zipArchive';

export interface NativeOfficeEditInput {
  buffer: Buffer;
  format: string;
  op: string;
  path: string;
  props: Record<string, unknown>;
}

export type NativeOfficeEditOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(amp|lt|gt|quot|apos|#x[0-9a-fA-F]+|#\d+);/g,
    (full, body: string) => {
      switch (body) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        default: {
          if (body.startsWith('#x')) {
            const code = Number.parseInt(body.slice(2), 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : full;
          }
          if (body.startsWith('#')) {
            const code = Number.parseInt(body.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : full;
          }
          return full;
        }
      }
    }
  );
}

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

function rewriteZipEntry(
  buffer: Buffer,
  targetName: string,
  replacement: Buffer
): Buffer {
  const zip = ZipArchive.open(buffer);
  const names = zip.names();
  if (!names.includes(targetName)) {
    throw new Error(`OOXML 缺少条目：${targetName}`);
  }
  const entries: ZipWriteEntry[] = names.map((name) => ({
    name,
    data: name === targetName ? replacement : zip.read(name),
  }));
  return buildZipArchive(entries);
}

// ─── docx 段落文本替换 ────────────────────────────────────────

interface TagRange {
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

/** 找出 body 下直接子级 `w:p` 的范围（跳过 tables 等嵌套容器内的段落） */
function findDirectBodyParagraphRanges(bodyXml: string): TagRange[] {
  const ranges: TagRange[] = [];
  let index = 0;
  const len = bodyXml.length;
  while (index < len) {
    const lt = bodyXml.indexOf('<', index);
    if (lt < 0) break;
    if (bodyXml.startsWith('<!--', lt)) {
      const end = bodyXml.indexOf('-->', lt + 4);
      if (end < 0) break;
      index = end + 3;
      continue;
    }
    if (bodyXml.startsWith('<?', lt)) {
      const end = bodyXml.indexOf('?>', lt + 2);
      if (end < 0) break;
      index = end + 2;
      continue;
    }
    if (bodyXml.startsWith('</', lt)) {
      const end = bodyXml.indexOf('>', lt);
      if (end < 0) break;
      index = end + 1;
      continue;
    }
    const gt = bodyXml.indexOf('>', lt);
    if (gt < 0) break;
    const tagText = bodyXml.slice(lt + 1, gt).trim();
    const selfClosing = tagText.endsWith('/');
    const nameMatch = /^([A-Za-z0-9_:-]+)/.exec(tagText);
    if (!nameMatch) {
      index = gt + 1;
      continue;
    }
    const tagName = nameMatch[1]!;
    if (selfClosing) {
      if (tagName === 'w:p') ranges.push({ start: lt, end: gt + 1 });
      index = gt + 1;
      continue;
    }
    const close = findMatchingClose(bodyXml, tagName, gt + 1);
    if (close === -1) break;
    if (tagName === 'w:p') ranges.push({ start: lt, end: close });
    index = close;
  }
  return ranges;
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
    return { ok: false, reason: 'docx 原生回退需要 props.text（字符串或数字）' };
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
  const newBody = bodyXml.slice(0, range.start) + updatedPara + bodyXml.slice(range.end);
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

function resolveXlsxSheetPath(zip: ZipArchive, sheetName: string): string | null {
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
    const styleAttr =
      style !== undefined ? ` s="${xmlEscape(style)}"` : '';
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
  if (!updated.found) {
    return {
      ok: false,
      reason: `原生回退仅支持替换已存在单元格：${sheetName}!${cellRef}`,
    };
  }
  const out = rewriteZipEntry(
    buffer,
    sheetPath,
    Buffer.from(updated.xml, 'utf8')
  );
  return {
    ok: true,
    buffer: out,
    summary: `xlsx 单元格 ${sheetName}!${cellRef} 已更新（原生回退）`,
  };
}

// ─── 公共入口 ─────────────────────────────────────────────────

/** 预检：该 op/格式/路径/属性是否由原生回退支持（null = 支持，否则返回不支持原因） */
export function checkNativeOfficeEditSupported(
  format: string,
  op: string,
  input: Record<string, unknown>
): { supported: true } | { supported: false; reason: string } {
  if (op !== 'set') {
    return {
      supported: false,
      reason: `原生回退仅支持 op=set 文本替换（收到 op=${op}）`,
    };
  }
  const path = typeof input['path'] === 'string' ? input['path'] : '';
  const props = asProps(input['props']);
  if (format === 'docx') {
    if (!/^\/body\/p\[\d+\]$/.test(path)) {
      return {
        supported: false,
        reason: `docx 原生回退仅支持 /body/p[N] 段落文本（收到：${path || '(空)'}）`,
      };
    }
    if (
      !props ||
      (typeof props.text !== 'string' && typeof props.text !== 'number')
    ) {
      return { supported: false, reason: 'docx 原生回退需要 props.text' };
    }
    return { supported: true };
  }
  if (format === 'xlsx') {
    if (!/^\/[^/]+\/[A-Za-z]{1,3}[1-9]\d*$/.test(path)) {
      return {
        supported: false,
        reason: `xlsx 原生回退仅支持 /<工作表名>/<单元格>（收到：${path || '(空)'}）`,
      };
    }
    if (!props || (props.value === undefined && props.text === undefined)) {
      return {
        supported: false,
        reason: 'xlsx 原生回退需要 props.value 或 props.text',
      };
    }
    return { supported: true };
  }
  return { supported: false, reason: `原生回退暂不支持 ${format} 格式` };
}

/** 执行原生局部编辑（失败返回 reason，调用方按 tool_error 上报；不抛异常） */
export function applyNativeOfficeEdit(
  input: NativeOfficeEditInput
): NativeOfficeEditOutcome {
  try {
    if (input.format === 'docx') {
      if (input.op !== 'set') {
        return { ok: false, reason: `不支持的原生操作：${input.op}` };
      }
      return editDocxSetParagraph(input.buffer, input.path, input.props);
    }
    if (input.format === 'xlsx') {
      if (input.op !== 'set') {
        return { ok: false, reason: `不支持的原生操作：${input.op}` };
      }
      return editXlsxSetCell(input.buffer, input.path, input.props);
    }
    return { ok: false, reason: `原生回退暂不支持 ${input.format} 格式` };
  } catch (err) {
    // @ignore-catch — 回退解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `原生回退失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
