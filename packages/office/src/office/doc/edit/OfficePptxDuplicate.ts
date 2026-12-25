/**
 * pptx 复制幻灯片（原生 OOXML，2026-12-25 三批）：
 * 复制源 slide XML 与其 rels，新增 presentation 关系 / sldId / Content Types Override。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { parsePptxSlideList } from './OfficeLayoutAndStructureEdit';
import { getXmlAttr, mutateZipEntries, xmlEscape } from './ooxmlXml';

export type OfficePptxDuplicateOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

const PPTX_SLIDE_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.presentationml.slide+xml';
const PPTX_SLIDE_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide';

function findRelationshipById(
  relsXml: string,
  id: string
): { start: number; end: number; full: string } | null {
  const re = /<Relationship\b[^>]*\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(relsXml))) {
    if (getXmlAttr(match[0], 'Id') === id) {
      return {
        start: match.index,
        end: match.index + match[0].length,
        full: match[0],
      };
    }
  }
  return null;
}

function insertBeforeClose(
  xml: string,
  closeTag: string,
  insertion: string
): string {
  const index = xml.lastIndexOf(closeTag);
  if (index < 0) throw new Error(`缺少 ${closeTag} 结束标签`);
  return xml.slice(0, index) + insertion + xml.slice(index);
}

export function duplicatePptxSlide(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficePptxDuplicateOutcome {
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
        reason: 'slide_duplicate 需要 props.index（1-based 正整数）',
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
    if (index > count) {
      return {
        ok: false,
        reason: `幻灯片序号越界：${index}（当前共 ${count} 张）`,
      };
    }
    const sourceEntry = parsed.entries[index - 1]!;
    if (!sourceEntry.rid) {
      return { ok: false, reason: `第 ${index} 张幻灯片缺少关系 id` };
    }
    const relsXml = zip.readText('ppt/_rels/presentation.xml.rels');
    const relRange = findRelationshipById(relsXml, sourceEntry.rid);
    if (!relRange) {
      return {
        ok: false,
        reason: `presentation.xml.rels 缺少幻灯片关系：${sourceEntry.rid}`,
      };
    }
    const relOpenTag = /^<[^>]+>/.exec(relRange.full)?.[0] ?? relRange.full;
    const relTarget = getXmlAttr(relOpenTag, 'Target') ?? '';
    const sourcePartPath = relTarget.startsWith('/')
      ? relTarget.slice(1)
      : relTarget.startsWith('ppt/')
        ? relTarget
        : `ppt/${relTarget.replace(/^\.\//, '')}`;
    if (
      !/^ppt\/slides\/[^/]+\.xml$/.test(sourcePartPath) ||
      !names.includes(sourcePartPath)
    ) {
      return { ok: false, reason: `无法解析源幻灯片路径：${relTarget}` };
    }
    const slideNumbers = names
      .map((name) => /^ppt\/slides\/slide(\d+)\.xml$/.exec(name)?.[1])
      .filter((value): value is string => Boolean(value))
      .map(Number)
      .filter((value) => Number.isFinite(value));
    let nextSlideNumber =
      (slideNumbers.length > 0 ? Math.max(...slideNumbers) : 0) + 1;
    while (names.includes(`ppt/slides/slide${nextSlideNumber}.xml`)) {
      nextSlideNumber += 1;
    }
    const newSlidePath = `ppt/slides/slide${nextSlideNumber}.xml`;
    const sourceSlideName = sourcePartPath.split('/').pop()!;
    const sourceRelsPath = `ppt/slides/_rels/${sourceSlideName}.rels`;
    const newSlideRelsPath = `ppt/slides/_rels/slide${nextSlideNumber}.xml.rels`;
    const sourceSlideXml = zip.readText(sourcePartPath);
    const sourceSlideRels = names.includes(sourceRelsPath)
      ? zip.readText(sourceRelsPath)
      : null;

    const existingIds = new Set<string>();
    const relRe = /<Relationship\b[^>]*\/?>/g;
    let relMatch: RegExpExecArray | null;
    let maxRidNum = 0;
    while ((relMatch = relRe.exec(relsXml))) {
      const id = getXmlAttr(relMatch[0], 'Id');
      if (!id) continue;
      existingIds.add(id);
      const num = /^rId(\d+)$/.exec(id)?.[1];
      if (num) maxRidNum = Math.max(maxRidNum, Number(num));
    }
    let nextRidNum = maxRidNum + 1;
    let newRid = `rId${nextRidNum}`;
    while (existingIds.has(newRid)) {
      nextRidNum += 1;
      newRid = `rId${nextRidNum}`;
    }
    let maxSldId = 255;
    for (const entry of parsed.entries) {
      const id = Number(getXmlAttr(entry.full, 'id'));
      if (Number.isFinite(id) && id > maxSldId) maxSldId = id;
    }
    const newSldId = maxSldId + 1;
    const newSldIdTag = `<p:sldId id="${newSldId}" r:id="${newRid}"/>`;
    const newPresentation =
      presentationXml.slice(0, sourceEntry.end) +
      newSldIdTag +
      presentationXml.slice(sourceEntry.end);
    const newRelTag = `<Relationship Id="${newRid}" Type="${PPTX_SLIDE_REL_TYPE}" Target="slides/slide${nextSlideNumber}.xml"/>`;
    const newRels = insertBeforeClose(relsXml, '</Relationships>', newRelTag);
    const contentTypes = zip.readText('[Content_Types].xml');
    const newContentTypes = insertBeforeClose(
      contentTypes,
      '</Types>',
      `<Override PartName="/${xmlEscape(newSlidePath)}" ContentType="${PPTX_SLIDE_CONTENT_TYPE}"/>`
    );
    const additions = new Map<string, Buffer>([
      [newSlidePath, Buffer.from(sourceSlideXml, 'utf8')],
    ]);
    if (sourceSlideRels !== null) {
      additions.set(newSlideRelsPath, Buffer.from(sourceSlideRels, 'utf8'));
    }
    const out = mutateZipEntries(buffer, {
      replacements: new Map([
        ['ppt/presentation.xml', Buffer.from(newPresentation, 'utf8')],
        ['ppt/_rels/presentation.xml.rels', Buffer.from(newRels, 'utf8')],
        ['[Content_Types].xml', Buffer.from(newContentTypes, 'utf8')],
      ]),
      additions,
    });
    return {
      ok: true,
      buffer: out,
      summary: `已复制第 ${index} 张幻灯片为第 ${index + 1} 张（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `复制幻灯片失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

const PPTX_SLIDE_LAYOUT_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout';

function findSlideLayoutTarget(zip: ZipArchive, names: string[]): string {
  for (const name of names) {
    if (!/^ppt\/slides\/_rels\/[^/]+\.rels$/.test(name)) continue;
    const relsXml = zip.readText(name);
    const re = /<Relationship\b[^>]*\/?>/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(relsXml))) {
      if (getXmlAttr(match[0], 'Type') === PPTX_SLIDE_LAYOUT_REL_TYPE) {
        const target = getXmlAttr(match[0], 'Target');
        if (target) return target;
      }
    }
  }
  return '../slideLayouts/slideLayout1.xml';
}

const PPTX_BLANK_SLIDE_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
  '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
  '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>' +
  '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
  '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>';

export function addPptxSlide(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficePptxDuplicateOutcome {
  try {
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
    let after = count;
    if (props.after !== undefined) {
      const raw = props.after;
      const num =
        typeof raw === 'number'
          ? raw
          : typeof raw === 'string' && raw.trim() !== ''
            ? Number(raw.trim())
            : NaN;
      if (!Number.isInteger(num) || num < 0 || num > count) {
        return {
          ok: false,
          reason: `after 必须是 0–${count} 的整数（收到 ${String(raw)}）`,
        };
      }
      after = num;
    }
    const relsXml = zip.readText('ppt/_rels/presentation.xml.rels');
    let maxRidNum = 0;
    const existingIds = new Set<string>();
    const relRe = /<Relationship\b[^>]*\/?>/g;
    let relMatch: RegExpExecArray | null;
    while ((relMatch = relRe.exec(relsXml))) {
      const id = getXmlAttr(relMatch[0], 'Id');
      if (!id) continue;
      existingIds.add(id);
      const num = /^rId(\d+)$/.exec(id)?.[1];
      if (num) maxRidNum = Math.max(maxRidNum, Number(num));
    }
    let nextRidNum = maxRidNum + 1;
    let newRid = `rId${nextRidNum}`;
    while (existingIds.has(newRid)) {
      nextRidNum += 1;
      newRid = `rId${nextRidNum}`;
    }
    let maxSldId = 255;
    for (const entry of parsed.entries) {
      const id = Number(getXmlAttr(entry.full, 'id'));
      if (Number.isFinite(id) && id > maxSldId) maxSldId = id;
    }
    const newSldId = maxSldId + 1;
    const newSldIdTag = `<p:sldId id="${newSldId}" r:id="${newRid}"/>`;
    let insertAt: number;
    if (after === 0) insertAt = parsed.innerStart;
    else if (after === count) insertAt = parsed.innerEnd;
    else insertAt = parsed.entries[after - 1]!.end;
    const newPresentation =
      presentationXml.slice(0, insertAt) +
      newSldIdTag +
      presentationXml.slice(insertAt);

    const slideNumbers = names
      .map((name) => /^ppt\/slides\/slide(\d+)\.xml$/.exec(name)?.[1])
      .filter((value): value is string => Boolean(value))
      .map(Number)
      .filter((value) => Number.isFinite(value));
    let nextSlideNumber =
      (slideNumbers.length > 0 ? Math.max(...slideNumbers) : 0) + 1;
    while (names.includes(`ppt/slides/slide${nextSlideNumber}.xml`)) {
      nextSlideNumber += 1;
    }
    const layoutTarget = findSlideLayoutTarget(zip, names);
    const newRelTag = `<Relationship Id="${newRid}" Type="${PPTX_SLIDE_REL_TYPE}" Target="slides/slide${nextSlideNumber}.xml"/>`;
    const newRels = insertBeforeClose(relsXml, '</Relationships>', newRelTag);
    const contentTypes = zip.readText('[Content_Types].xml');
    const newContentTypes = insertBeforeClose(
      contentTypes,
      '</Types>',
      `<Override PartName="/ppt/slides/slide${nextSlideNumber}.xml" ContentType="${PPTX_SLIDE_CONTENT_TYPE}"/>`
    );
    const slideRelsXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n' +
      `  <Relationship Id="rId1" Type="${PPTX_SLIDE_LAYOUT_REL_TYPE}" Target="${xmlEscape(layoutTarget)}"/>\n` +
      '</Relationships>';
    const out = mutateZipEntries(buffer, {
      replacements: new Map([
        ['ppt/presentation.xml', Buffer.from(newPresentation, 'utf8')],
        ['ppt/_rels/presentation.xml.rels', Buffer.from(newRels, 'utf8')],
        ['[Content_Types].xml', Buffer.from(newContentTypes, 'utf8')],
      ]),
      additions: new Map([
        [
          `ppt/slides/slide${nextSlideNumber}.xml`,
          Buffer.from(PPTX_BLANK_SLIDE_XML, 'utf8'),
        ],
        [
          `ppt/slides/_rels/slide${nextSlideNumber}.xml.rels`,
          Buffer.from(slideRelsXml, 'utf8'),
        ],
      ]),
    });
    return {
      ok: true,
      buffer: out,
      summary: `已在第 ${after} 张之后插入空白幻灯片（共 ${count + 1} 张，原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `新增空白幻灯片失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
