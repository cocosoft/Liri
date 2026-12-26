/**
 * pptx 复制形状（原生 OOXML，2026-12-25 二十五批）：
 * - op=shape_duplicate props { slide: number, shape: number }
 * - 复制目标 p:sp 并分配新的唯一 id，插入到原形状之后；新形状序号为 shape+1。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  findDirectChildTagRanges,
  resolvePptxSlidePath,
} from './NativeOfficeEdit';
import { getXmlAttr, rewriteZipEntry, setXmlAttr } from './ooxmlXml';

export type OfficePptxShapeDuplicateOutcome =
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

export function duplicatePptxShape(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficePptxShapeDuplicateOutcome {
  try {
    const slideResult = parsePositiveInt(props.slide, 'slide');
    if (!slideResult.ok) return slideResult;
    const shapeResult = parsePositiveInt(props.shape, 'shape');
    if (!shapeResult.ok) return shapeResult;
    const slide = slideResult.value;
    const shape = shapeResult.value;
    const zip = ZipArchive.open(buffer);
    const slidePath = resolvePptxSlidePath(zip, slide);
    if (!slidePath || !zip.names().includes(slidePath)) {
      return { ok: false, reason: `找不到第 ${slide} 张幻灯片` };
    }
    const slideXml = zip.readText(slidePath);
    const treeOpen = /<p:spTree\b[^>]*>/.exec(slideXml);
    if (!treeOpen) {
      return { ok: false, reason: 'pptx 幻灯片缺少 p:spTree 节点' };
    }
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
    const range = ranges[shape - 1]!;
    const shapeXml = treeXml.slice(range.start, range.end);
    const cNvPrMatch = /<p:cNvPr\b[^>]*>/.exec(shapeXml);
    if (!cNvPrMatch) {
      return {
        ok: false,
        reason: `形状 /slide[${slide}]/shape[${shape}] 缺少 p:cNvPr 节点`,
      };
    }
    let maxId = 0;
    const idRe = /\bid="(\d+)"/g;
    let idMatch: RegExpExecArray | null;
    while ((idMatch = idRe.exec(slideXml))) {
      const id = Number(idMatch[1]);
      if (Number.isFinite(id) && id > maxId) maxId = id;
    }
    const newId = String(maxId + 1);
    let newCNvPr = setXmlAttr(cNvPrMatch[0], 'id', newId);
    const oldName = getXmlAttr(cNvPrMatch[0], 'name');
    if (oldName) {
      newCNvPr = setXmlAttr(newCNvPr, 'name', `${oldName} copy`);
    }
    const clonedShape =
      shapeXml.slice(0, cNvPrMatch.index) +
      newCNvPr +
      shapeXml.slice(cNvPrMatch.index + cNvPrMatch[0].length);
    const newTree =
      treeXml.slice(0, range.end) + clonedShape + treeXml.slice(range.end);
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
      summary: `第 ${slide} 张幻灯片已复制形状 /slide[${slide}]/shape[${shape}]（新形状序号 ${
        shape + 1
      }，id=${newId}，原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `复制形状失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
