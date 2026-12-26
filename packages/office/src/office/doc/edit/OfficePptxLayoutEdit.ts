/**
 * pptx 版式编辑（原生 OOXML，2026-12-25 十一批）：
 * - setPptxSlideBackground：纯色背景设置/清除（<p:cSld><p:bg>…）；
 * - setPptxSlideSize：16:9 / 4:3 预设或自定义英寸/cm 尺寸（更新 presentation.xml 的 p:sldSz）。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { resolvePptxSlidePath } from './NativeOfficeEdit';
import { removeXmlAttr, rewriteZipEntries, setXmlAttr } from './ooxmlXml';

export type OfficePptxLayoutOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

const PPTX_LAYOUT_EMU_PER_INCH = 914400;
const EMU_PER_CM = 360000;
const MIN_SLIDE_EMU = 1 * PPTX_LAYOUT_EMU_PER_INCH;
const MAX_SLIDE_EMU = 56 * PPTX_LAYOUT_EMU_PER_INCH;

const SLIDE_SIZE_PRESETS: Record<string, { width: number; height: number }> = {
  '16:9': { width: 12192000, height: 6858000 },
  wide: { width: 12192000, height: 6858000 },
  '4:3': { width: 9144000, height: 6858000 },
  standard: { width: 9144000, height: 6858000 },
};

function parseHexColor(
  raw: unknown,
  label: string
): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof raw !== 'string') {
    return { ok: false, reason: `${label} 必须是 #RGB 或 #RRGGBB 字符串` };
  }
  const match = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(raw.trim());
  if (!match) {
    return {
      ok: false,
      reason: `${label} 必须是 #RGB 或 #RRGGBB（收到：${raw}）`,
    };
  }
  let hex = match[1]!.toUpperCase();
  if (hex.length === 3) {
    hex = hex
      .split('')
      .map((ch) => ch + ch)
      .join('');
  }
  return { ok: true, value: hex };
}

function parseLengthToEmu(
  raw: unknown,
  label: string
): { ok: true; value: number } | { ok: false; reason: string } {
  let value = NaN;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    value = Math.round(raw * PPTX_LAYOUT_EMU_PER_INCH);
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const cm = /^([0-9.]+)\s*cm$/i.exec(trimmed);
    const inches = /^([0-9.]+)\s*in(?:ch(?:es)?)?$/i.exec(trimmed);
    if (cm) value = Math.round(Number(cm[1]) * EMU_PER_CM);
    else if (inches) value = Math.round(Number(inches[1]) * PPTX_LAYOUT_EMU_PER_INCH);
  }
  if (
    !Number.isFinite(value) ||
    value < MIN_SLIDE_EMU ||
    value > MAX_SLIDE_EMU
  ) {
    return {
      ok: false,
      reason: `${label} 必须是 1–56 英寸（支持数字英寸或 cm/in 字符串）`,
    };
  }
  return { ok: true, value };
}

export function setPptxSlideBackground(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficePptxLayoutOutcome {
  try {
    const indexRaw = props.index;
    const index = Number(indexRaw);
    if (!Number.isInteger(index) || index < 1) {
      return {
        ok: false,
        reason: 'slide_background 需要 props.index（1-based 幻灯片序号）',
      };
    }
    if (typeof props.color !== 'string') {
      return {
        ok: false,
        reason:
          'slide_background 需要 props.color（#RGB/#RRGGBB 或 none 清除）',
      };
    }
    const colorRaw = props.color.trim();
    const clear = colorRaw === '' || colorRaw.toLowerCase() === 'none';
    let hex = '';
    if (!clear) {
      const parsed = parseHexColor(colorRaw, 'color');
      if (!parsed.ok) return parsed;
      hex = parsed.value;
    }
    const zip = ZipArchive.open(buffer);
    const slidePath = resolvePptxSlidePath(zip, index);
    if (!slidePath) {
      return { ok: false, reason: `找不到第 ${index} 张幻灯片` };
    }
    const slideXml = zip.readText(slidePath);
    const openMatch = /<p:cSld\b[^>]*>/.exec(slideXml);
    if (!openMatch || /\/\s*>$/.test(openMatch[0])) {
      return { ok: false, reason: '幻灯片缺少 p:cSld 节点' };
    }
    const innerStart = openMatch.index + openMatch[0].length;
    const closeIndex = slideXml.indexOf('</p:cSld>', innerStart);
    if (closeIndex < 0) {
      return { ok: false, reason: '幻灯片 p:cSld 缺少闭合标签' };
    }
    let inner = slideXml.slice(innerStart, closeIndex);
    inner = inner.replace(/<p:bg\b[^>]*\/>|<p:bg\b[^>]*>[\s\S]*?<\/p:bg>/g, '');
    if (!clear) {
      inner =
        `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${hex}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>` +
        inner;
    }
    const nextXml =
      slideXml.slice(0, innerStart) + inner + slideXml.slice(closeIndex);
    const out = rewriteZipEntries(
      buffer,
      new Map([[slidePath, Buffer.from(nextXml, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: clear
        ? `第 ${index} 张幻灯片背景已清除（原生回退）`
        : `第 ${index} 张幻灯片背景已设为 #${hex}（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置幻灯片背景失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function setPptxSlideSize(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficePptxLayoutOutcome {
  try {
    const hasPreset = props.preset !== undefined;
    const hasWidth = props.width !== undefined;
    const hasHeight = props.height !== undefined;
    if (hasPreset && (hasWidth || hasHeight)) {
      return {
        ok: false,
        reason: 'slide_size 的 preset 与 width/height 不能同时提供',
      };
    }
    if (!hasPreset && (!hasWidth || !hasHeight)) {
      return {
        ok: false,
        reason:
          'slide_size 需要 props.preset（16:9/4:3）或同时提供 width 与 height',
      };
    }
    let width: number;
    let height: number;
    if (hasPreset) {
      if (typeof props.preset !== 'string') {
        return { ok: false, reason: 'slide_size 的 preset 必须是 16:9 或 4:3' };
      }
      const preset = SLIDE_SIZE_PRESETS[props.preset.trim().toLowerCase()];
      if (!preset) {
        return {
          ok: false,
          reason: `slide_size 的 preset 非法：${props.preset}（支持 16:9 / 4:3 / wide / standard）`,
        };
      }
      width = preset.width;
      height = preset.height;
    } else {
      const w = parseLengthToEmu(props.width, 'width');
      if (!w.ok) return w;
      const h = parseLengthToEmu(props.height, 'height');
      if (!h.ok) return h;
      width = w.value;
      height = h.value;
    }
    const zip = ZipArchive.open(buffer);
    if (!zip.names().includes('ppt/presentation.xml')) {
      return { ok: false, reason: 'pptx 缺少 ppt/presentation.xml' };
    }
    const presentationXml = zip.readText('ppt/presentation.xml');
    const match = /<p:sldSz\b[^>]*>/.exec(presentationXml);
    if (!match) {
      return { ok: false, reason: 'presentation.xml 缺少 p:sldSz 节点' };
    }
    let updatedTag = setXmlAttr(match[0], 'cx', String(width));
    updatedTag = setXmlAttr(updatedTag, 'cy', String(height));
    updatedTag = removeXmlAttr(updatedTag, 'type');
    const nextXml =
      presentationXml.slice(0, match.index) +
      updatedTag +
      presentationXml.slice(match.index + match[0].length);
    const out = rewriteZipEntries(
      buffer,
      new Map([['ppt/presentation.xml', Buffer.from(nextXml, 'utf8')]])
    );
    const fmt = (emu: number) =>
      (Math.round((emu / PPTX_LAYOUT_EMU_PER_INCH) * 100) / 100).toString();
    return {
      ok: true,
      buffer: out,
      summary: `幻灯片尺寸已设为 ${fmt(width)} × ${fmt(height)} 英寸（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置幻灯片尺寸失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
