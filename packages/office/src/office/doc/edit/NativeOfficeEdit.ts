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
  /** op=batch 时的命令数组（每项 {command|op:'set', path, props}） */
  commands?: unknown;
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

/** 找出 XML 片段中直接子级 `targetTag` 的范围（跳过嵌套容器内的同名元素） */
function findDirectChildTagRanges(xml: string, targetTag: string): TagRange[] {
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
function findDirectBodyParagraphRanges(bodyXml: string): TagRange[] {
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
function resolvePptxSlidePath(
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

// ─── 公共入口 ─────────────────────────────────────────────────

interface NativeSetCommand {
  path: string;
  props: Record<string, unknown>;
}

/** 解析 op=batch 的命令数组（仅接受 command/op=set 且含 path/props） */
function parseNativeBatchCommands(
  raw: unknown
): { ok: true; commands: NativeSetCommand[] } | { ok: false; reason: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, reason: 'batch 需要非空 commands 数组' };
  }
  const commands: NativeSetCommand[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, reason: `batch 第 ${i + 1} 条命令不是对象` };
    }
    const rec = item as Record<string, unknown>;
    const cmd = rec['command'] ?? rec['op'];
    if (cmd !== 'set') {
      return {
        ok: false,
        reason: `原生批量回退仅支持 command=set（第 ${i + 1} 条为 ${String(cmd ?? '(空)')}）`,
      };
    }
    const path = typeof rec['path'] === 'string' ? rec['path'] : '';
    const props = asProps(rec['props']);
    if (!props) {
      return { ok: false, reason: `batch 第 ${i + 1} 条缺少 props 对象` };
    }
    commands.push({ path, props });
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

/** 预检：该 op/格式/路径/属性是否由原生回退支持（supported=false 时返回原因） */
export function checkNativeOfficeEditSupported(
  format: string,
  op: string,
  input: Record<string, unknown>
): { supported: true } | { supported: false; reason: string } {
  if (op === 'batch') {
    if (format !== 'docx' && format !== 'xlsx' && format !== 'pptx') {
      return { supported: false, reason: `原生回退暂不支持 ${format} 格式` };
    }
    const parsed = parseNativeBatchCommands(input['commands']);
    if (!parsed.ok) return { supported: false, reason: parsed.reason };
    for (let i = 0; i < parsed.commands.length; i++) {
      const cmd = parsed.commands[i]!;
      const reason = checkNativeSetSupported(format, cmd.path, cmd.props);
      if (reason) {
        return { supported: false, reason: `batch 第 ${i + 1} 条：${reason}` };
      }
    }
    return { supported: true };
  }
  if (op !== 'set') {
    return {
      supported: false,
      reason: `原生回退仅支持 op=set / batch(set) 文本替换（收到 op=${op}）`,
    };
  }
  const path = typeof input['path'] === 'string' ? input['path'] : '';
  const props = asProps(input['props']);
  const reason = checkNativeSetSupported(format, path, props);
  return reason ? { supported: false, reason } : { supported: true };
}

function applyNativeSetCommand(
  buffer: Buffer,
  format: string,
  path: string,
  props: Record<string, unknown>
): NativeOfficeEditOutcome {
  if (format === 'docx') return editDocxSetParagraph(buffer, path, props);
  if (format === 'xlsx') return editXlsxSetCell(buffer, path, props);
  if (format === 'pptx') return editPptxSetShape(buffer, path, props);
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
        const cmd = parsed.commands[i]!;
        const step = applyNativeSetCommand(
          current,
          input.format,
          cmd.path,
          cmd.props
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
    if (input.op !== 'set') {
      return { ok: false, reason: `不支持的原生操作：${input.op}` };
    }
    return applyNativeSetCommand(
      input.buffer,
      input.format,
      input.path,
      input.props
    );
  } catch (err) {
    // @ignore-catch — 回退解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `原生回退失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
