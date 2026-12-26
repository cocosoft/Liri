/**
 * pptx 形状叠放顺序（原生 OOXML，2026-12-26 二十七批）：
 * - op=shape_order props { slide: number, shape: number, direction: forward|backward|front|back }
 * - 在 p:spTree 的 p:sp 形状序列中移动目标形状（其他非 p:sp 节点位置不变）。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  findDirectChildTagRanges,
  resolvePptxSlidePath,
} from './NativeOfficeEdit';
import { rewriteZipEntry } from './ooxmlXml';

export type OfficePptxShapeOrderOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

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

export function reorderPptxShape(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficePptxShapeOrderOutcome {
  try {
    const slideResult = parsePositiveInt(props.slide, 'slide');
    if (!slideResult.ok) return slideResult;
    const shapeResult = parsePositiveInt(props.shape, 'shape');
    if (!shapeResult.ok) return shapeResult;
    const slide = slideResult.value;
    const shape = shapeResult.value;
    if (typeof props.direction !== 'string') {
      return {
        ok: false,
        reason: 'direction 必须是 forward/backward/front/back 字符串',
      };
    }
    const direction = props.direction.trim().toLowerCase();
    if (
      direction !== 'forward' &&
      direction !== 'backward' &&
      direction !== 'front' &&
      direction !== 'back'
    ) {
      return {
        ok: false,
        reason: `direction 非法：${props.direction}（支持 forward/backward/front/back）`,
      };
    }
    const zip = ZipArchive.open(buffer);
    const slidePath = resolvePptxSlidePath(zip, slide);
    if (!slidePath || !zip.names().includes(slidePath)) {
      return { ok: false, reason: `找不到第 ${slide} 张幻灯片` };
    }
    const slideXml = zip.readText(slidePath);
    const treeOpen = /<p:spTree\b[^>]*>/.exec(slideXml);
    if (!treeOpen)
      return { ok: false, reason: 'pptx 幻灯片缺少 p:spTree 节点' };
    const treeStart = treeOpen.index + treeOpen[0].length;
    const treeClose = slideXml.indexOf('</p:spTree>', treeStart);
    if (treeClose < 0) return { ok: false, reason: 'pptx p:spTree 未闭合' };
    const treeXml = slideXml.slice(treeStart, treeClose);
    const ranges = findDirectChildTagRanges(treeXml, 'p:sp');
    if (shape > ranges.length) {
      return {
        ok: false,
        reason: `找不到形状 /slide[${slide}]/shape[${shape}]（该页共 ${ranges.length} 个文本形状）`,
      };
    }
    const fromIndex = shape - 1;
    const toIndex =
      direction === 'forward'
        ? Math.min(ranges.length - 1, fromIndex + 1)
        : direction === 'backward'
          ? Math.max(0, fromIndex - 1)
          : direction === 'front'
            ? ranges.length - 1
            : 0;
    if (toIndex === fromIndex) {
      return {
        ok: true,
        buffer,
        summary: `第 ${slide} 张幻灯片形状 /slide[${slide}]/shape[${shape}] 顺序未变化（原生回退）`,
      };
    }
    const chunks = ranges.map((range) => treeXml.slice(range.start, range.end));
    const [moved] = chunks.splice(fromIndex, 1);
    chunks.splice(toIndex, 0, moved!);
    let newTree = '';
    let cursor = 0;
    for (let i = 0; i < ranges.length; i += 1) {
      const range = ranges[i]!;
      newTree += treeXml.slice(cursor, range.start) + chunks[i]!;
      cursor = range.end;
    }
    newTree += treeXml.slice(cursor);
    const newSlide =
      slideXml.slice(0, treeStart) + newTree + slideXml.slice(treeClose);
    const out = rewriteZipEntry(
      buffer,
      slidePath,
      Buffer.from(newSlide, 'utf8')
    );
    return {
      ok: true,
      buffer: out,
      summary: `第 ${slide} 张幻灯片形状已调整叠放顺序（/slide[${slide}]/shape[${shape}] → shape[${
        toIndex + 1
      }]，${direction}，原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `调整形状顺序失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
