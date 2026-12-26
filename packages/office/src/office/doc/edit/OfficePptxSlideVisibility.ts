/**
 * pptx 幻灯片隐藏/显示（原生 OOXML，2026-12-25 十九批）：
 * - op=slide_hidden props { index: number, hidden: boolean }
 * - 修改目标 slide 根节点 p:sld 的 show 属性（隐藏 show="0"，显示移除 show）。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { resolvePptxSlidePath } from './NativeOfficeEdit';
import { removeXmlAttr, rewriteZipEntry, setXmlAttr } from './ooxmlXml';

export type OfficePptxSlideVisibilityOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

export function setPptxSlideHidden(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficePptxSlideVisibilityOutcome {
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
        reason: 'slide_hidden 需要 props.index（1-based 正整数）',
      };
    }
    if (typeof props.hidden !== 'boolean') {
      return { ok: false, reason: 'slide_hidden 需要 props.hidden 布尔值' };
    }
    const zip = ZipArchive.open(buffer);
    const slidePath = resolvePptxSlidePath(zip, index);
    if (!slidePath || !zip.names().includes(slidePath)) {
      return { ok: false, reason: `找不到第 ${index} 张幻灯片` };
    }
    const slideXml = zip.readText(slidePath);
    const openMatch = /<p:sld\b[^>]*>/.exec(slideXml);
    if (!openMatch) {
      return { ok: false, reason: `第 ${index} 张幻灯片缺少 p:sld 根节点` };
    }
    const nextOpen = props.hidden
      ? setXmlAttr(openMatch[0], 'show', '0')
      : removeXmlAttr(openMatch[0], 'show');
    if (nextOpen === openMatch[0]) {
      return {
        ok: true,
        buffer,
        summary: props.hidden
          ? `第 ${index} 张幻灯片已处于隐藏状态（原生回退）`
          : `第 ${index} 张幻灯片已处于显示状态（原生回退）`,
      };
    }
    const nextXml =
      slideXml.slice(0, openMatch.index) +
      nextOpen +
      slideXml.slice(openMatch.index + openMatch[0].length);
    const out = rewriteZipEntry(
      buffer,
      slidePath,
      Buffer.from(nextXml, 'utf8')
    );
    return {
      ok: true,
      buffer: out,
      summary: props.hidden
        ? `第 ${index} 张幻灯片已隐藏（原生回退）`
        : `第 ${index} 张幻灯片已显示（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置幻灯片可见性失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
