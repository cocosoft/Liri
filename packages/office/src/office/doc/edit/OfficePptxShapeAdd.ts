/**
 * pptx 插入预设形状（原生 OOXML，2026-12-25 二十六批）：
 * - op=shape_add props { slide: number, preset: string, x?, y?, width?, height?,
 *   text?: string, fill_color?: #RGB/#RRGGBB|none, line_color?: #RGB/#RRGGBB|none }
 * - 追加 p:sp（a:prstGeom）到目标幻灯片 spTree，分配唯一 cNvPr id。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  findDirectChildTagRanges,
  resolvePptxSlidePath,
} from './NativeOfficeEdit';
import { parsePptxLengthEmu } from './OfficePptxFormattingEdit';
import { rewriteZipEntry, xmlEscape } from './ooxmlXml';

export type OfficePptxShapeAddOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

const PRESET_GEOMETRIES = new Set([
  'rect',
  'roundRect',
  'ellipse',
  'triangle',
  'rtTriangle',
  'diamond',
  'parallelogram',
  'trapezoid',
  'pentagon',
  'hexagon',
  'octagon',
  'rightArrow',
  'leftArrow',
  'upArrow',
  'downArrow',
  'plus',
  'star5',
  'heart',
  'cloud',
  'chevron',
  'homePlate',
]);

function parsePositiveInt(
  raw: unknown,
  key: string
): { ok: true; value: number } | { ok: false; reason: string } {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : NaN;
  if (!Number.isInteger(value) || value < 1) {
    return { ok: false, reason: `${key} 必须是 1-based 正整数` };
  }
  return { ok: true, value };
}

function parseShapeColor(
  raw: unknown,
  key: string
):
  | { ok: true; removed: boolean; value?: string }
  | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, removed: false };
  if (typeof raw !== 'string') {
    return { ok: false, reason: `${key} 必须是 #RGB/#RRGGBB 或 none 字符串` };
  }
  if (raw.trim().toLowerCase() === 'none') {
    return { ok: true, removed: true };
  }
  const hex = raw.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(hex)) {
    return {
      ok: true,
      removed: false,
      value: hex
        .split('')
        .map((ch) => ch + ch)
        .join('')
        .toUpperCase(),
    };
  }
  if (/^[0-9a-fA-F]{6}$/.test(hex)) {
    return { ok: true, removed: false, value: hex.toUpperCase() };
  }
  return {
    ok: false,
    reason: `${key} 格式非法：${raw}（需 #RRGGBB 或 #RGB）`,
  };
}

function buildTextBodyXml(textValue: string | undefined): string {
  if (textValue === undefined) {
    return '<p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody>';
  }
  const lines = textValue.replace(/\r\n?/g, '\n').split('\n');
  const paragraphs = lines
    .map((line) =>
      line === ''
        ? '<a:p/>'
        : `<a:p><a:r><a:rPr lang="zh-CN" sz="1800"/><a:t>${xmlEscape(line)}</a:t></a:r></a:p>`
    )
    .join('');
  return `<p:txBody><a:bodyPr/><a:lstStyle/>${paragraphs}</p:txBody>`;
}

export function addPptxShape(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficePptxShapeAddOutcome {
  try {
    const slideResult = parsePositiveInt(props.slide, 'slide');
    if (!slideResult.ok) return slideResult;
    const slideIndex = slideResult.value;
    if (typeof props.preset !== 'string') {
      return { ok: false, reason: 'preset 必须是形状类型字符串' };
    }
    const preset = props.preset.trim();
    if (!PRESET_GEOMETRIES.has(preset)) {
      return {
        ok: false,
        reason: `preset 非法：${props.preset}（支持常见预设形状，如 rect/roundRect/ellipse/triangle/diamond/rightArrow）`,
      };
    }
    let x = 914400;
    let y = 1500000;
    let width = 3_000_000;
    let height = 1_500_000;
    if (props.x !== undefined) {
      const parsed = parsePptxLengthEmu(props.x, 'x', true);
      if (!parsed.ok) return parsed;
      x = parsed.value;
    }
    if (props.y !== undefined) {
      const parsed = parsePptxLengthEmu(props.y, 'y', true);
      if (!parsed.ok) return parsed;
      y = parsed.value;
    }
    if (props.width !== undefined) {
      const parsed = parsePptxLengthEmu(props.width, 'width', false);
      if (!parsed.ok) return parsed;
      width = parsed.value;
    }
    if (props.height !== undefined) {
      const parsed = parsePptxLengthEmu(props.height, 'height', false);
      if (!parsed.ok) return parsed;
      height = parsed.value;
    }
    let textValue: string | undefined;
    if (props.text !== undefined) {
      if (typeof props.text !== 'string' && typeof props.text !== 'number') {
        return { ok: false, reason: 'text 必须是字符串或数字' };
      }
      textValue = String(props.text);
      if (textValue.length > 2000) {
        return { ok: false, reason: 'text 长度不能超过 2000 字符' };
      }
    }
    const fill = parseShapeColor(props.fill_color, 'fill_color');
    if (!fill.ok) return fill;
    const line = parseShapeColor(props.line_color, 'line_color');
    if (!line.ok) return line;

    const zip = ZipArchive.open(buffer);
    const slidePath = resolvePptxSlidePath(zip, slideIndex);
    if (!slidePath || !zip.names().includes(slidePath)) {
      return { ok: false, reason: `找不到第 ${slideIndex} 张幻灯片` };
    }
    const slideXml = zip.readText(slidePath);
    const treeOpen = /<p:spTree\b[^>]*>/.exec(slideXml);
    if (!treeOpen)
      return { ok: false, reason: 'pptx 幻灯片缺少 p:spTree 节点' };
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
    const newId = maxId + 1;
    const fillXml = fill.removed
      ? '<a:noFill/>'
      : fill.value
        ? `<a:solidFill><a:srgbClr val="${fill.value}"/></a:solidFill>`
        : '';
    const lineXml = line.removed
      ? '<a:ln><a:noFill/></a:ln>'
      : line.value
        ? `<a:ln><a:solidFill><a:srgbClr val="${line.value}"/></a:solidFill></a:ln>`
        : '';
    const shapeXml =
      `<p:sp><p:nvSpPr><p:cNvPr id="${newId}" name="${preset} ${newId}"/>` +
      `<p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/>` +
      `<a:ext cx="${width}" cy="${height}"/></a:xfrm>` +
      `<a:prstGeom prst="${preset}"><a:avLst/></a:prstGeom>` +
      `${fillXml}${lineXml}</p:spPr>` +
      `${buildTextBodyXml(textValue)}</p:sp>`;
    const newSlide =
      slideXml.slice(0, treeStart) +
      treeXml +
      shapeXml +
      slideXml.slice(treeClose);
    const out = rewriteZipEntry(
      buffer,
      slidePath,
      Buffer.from(newSlide, 'utf8')
    );
    return {
      ok: true,
      buffer: out,
      summary: `第 ${slideIndex} 张幻灯片已添加形状 /slide[${slideIndex}]/shape[${
        existingShapes + 1
      }]（${preset}，id=${newId}，原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `插入形状失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
