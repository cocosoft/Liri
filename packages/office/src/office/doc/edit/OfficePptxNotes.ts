/**
 * pptx 演讲者备注（原生 OOXML，2026-12-25 五批）：
 * - op=slide_notes props { index: 1-based, text: string }
 * - 已有 notesSlide 则更新正文占位符；否则按需创建 notesSlide / notesMaster 并维护关系与 Content Types。
 */
import { posix } from 'node:path';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { parsePptxSlideList } from './OfficeLayoutAndStructureEdit';
import { getXmlAttr, mutateZipEntries, xmlEscape } from './ooxmlXml';

export type OfficePptxNotesOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

const PPTX_REL_NS =
  'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE_REL_BASE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NOTES_SLIDE_REL_TYPE = `${OFFICE_REL_BASE}/notesSlide`;
const NOTES_MASTER_REL_TYPE = `${OFFICE_REL_BASE}/notesMaster`;
const SLIDE_REL_TYPE = `${OFFICE_REL_BASE}/slide`;
const THEME_REL_TYPE = `${OFFICE_REL_BASE}/theme`;
const NOTES_SLIDE_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml';
const NOTES_MASTER_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml';

interface RelationshipEntry {
  id: string;
  type: string;
  target: string;
}

function listRelationships(relsXml: string): RelationshipEntry[] {
  const entries: RelationshipEntry[] = [];
  const re = /<Relationship\b[^>]*\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(relsXml))) {
    entries.push({
      id: getXmlAttr(match[0], 'Id') ?? '',
      type: getXmlAttr(match[0], 'Type') ?? '',
      target: getXmlAttr(match[0], 'Target') ?? '',
    });
  }
  return entries;
}

function nextRelId(rels: readonly RelationshipEntry[]): string {
  const ids = new Set(rels.map((entry) => entry.id));
  let max = 0;
  for (const id of ids) {
    const num = /^rId(\d+)$/.exec(id)?.[1];
    if (num) max = Math.max(max, Number(num));
  }
  let next = max + 1;
  while (ids.has(`rId${next}`)) next += 1;
  return `rId${next}`;
}

function resolvePartPath(fromPart: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  return posix.normalize(posix.join(posix.dirname(fromPart), target));
}

function resolveSlidePart(
  presentationRelsXml: string,
  rid: string
): string | null {
  const rel = listRelationships(presentationRelsXml).find(
    (entry) => entry.id === rid && entry.type === SLIDE_REL_TYPE
  );
  if (!rel) return null;
  const resolved = resolvePartPath('ppt/presentation.xml', rel.target);
  if (!/^ppt\/slides\/[^/]+\.xml$/.test(resolved)) return null;
  return resolved;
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

function ensureContentType(
  contentTypesXml: string,
  partPath: string,
  contentType: string
): string {
  const partName = `/${partPath}`;
  const re = /<Override\b[^>]*\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(contentTypesXml))) {
    if (getXmlAttr(match[0], 'PartName') === partName) {
      return contentTypesXml;
    }
  }
  return insertBeforeClose(
    contentTypesXml,
    '</Types>',
    `<Override PartName="${xmlEscape(partName)}" ContentType="${contentType}"/>`
  );
}

function buildNotesParagraphs(text: string): string {
  if (text === '') return '<a:p/>';
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  return lines
    .map((line) => {
      if (line === '') return '<a:p/>';
      const space = /^\s|\s$/.test(line) ? ' xml:space="preserve"' : '';
      return `<a:p><a:r><a:rPr lang="zh-CN"/><a:t${space}>${xmlEscape(line)}</a:t></a:r></a:p>`;
    })
    .join('');
}

function buildNotesSlideXml(text: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    '<p:cSld><p:spTree>' +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>' +
    '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/>' +
    '<p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr>' +
    '<p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>' +
    '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/>' +
    '<p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>' +
    '<p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>' +
    `<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${buildNotesParagraphs(text)}</p:txBody></p:sp>` +
    '</p:spTree></p:cSld>' +
    '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>'
  );
}

function buildNotesMasterXml(): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<p:notesMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    '<p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>' +
    '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>' +
    '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    '</p:spTree></p:cSld>' +
    '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" ' +
    'accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" ' +
    'accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
    '<p:notesStyle><a:lvl1pPr marL="0" algn="l" defTabSz="914400" rtl="0" ' +
    'eaLnBrk="1" latinLnBrk="0" hangingPunct="1"><a:defRPr sz="1200" kern="1200">' +
    '<a:solidFill><a:schemeClr val="tx1"/></a:solidFill></a:defRPr></a:lvl1pPr>' +
    '</p:notesStyle></p:notesMaster>'
  );
}

function nextNumberedPartPath(
  names: readonly string[],
  pathPrefix: string
): string {
  let max = 0;
  const escaped = pathPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${escaped}(\\d+)\\.xml$`);
  for (const name of names) {
    const match = re.exec(name);
    if (match) max = Math.max(max, Number(match[1]));
  }
  let next = max + 1;
  while (names.includes(`${pathPrefix}${next}.xml`)) next += 1;
  return `${pathPrefix}${next}.xml`;
}

function replaceNotesBodyText(notesXml: string, text: string): string | null {
  const shapeRe = /<p:sp\b[^>]*>[\s\S]*?<\/p:sp>/g;
  let match: RegExpExecArray | null;
  while ((match = shapeRe.exec(notesXml))) {
    const shapeXml = match[0];
    const phMatch = /<p:ph\b[^>]*\/?>/.exec(shapeXml);
    if (!phMatch) continue;
    const phType = getXmlAttr(phMatch[0], 'type');
    if (phType !== 'body') continue;
    const txBodyRe = /<p:txBody\b[^>]*>[\s\S]*?<\/p:txBody>/;
    const txBodyMatch = txBodyRe.exec(shapeXml);
    if (!txBodyMatch) return null;
    const txBody = txBodyMatch[0];
    const open = /^<p:txBody\b[^>]*>/.exec(txBody)?.[0];
    if (!open) return null;
    const bodyPr = /<a:bodyPr\b[^>]*\/?>/.exec(txBody)?.[0] ?? '<a:bodyPr/>';
    const lstStyle =
      /<a:lstStyle\b[^>]*\/>|<a:lstStyle\b[^>]*>[\s\S]*?<\/a:lstStyle>/.exec(
        txBody
      )?.[0] ?? '<a:lstStyle/>';
    const replacement =
      open + bodyPr + lstStyle + buildNotesParagraphs(text) + '</p:txBody>';
    const updatedShape =
      shapeXml.slice(0, txBodyMatch.index) +
      replacement +
      shapeXml.slice(txBodyMatch.index + txBody.length);
    return (
      notesXml.slice(0, match.index) +
      updatedShape +
      notesXml.slice(match.index + shapeXml.length)
    );
  }
  return null;
}

function findThemeTarget(zip: ZipArchive, names: string[]): string | null {
  const relRe = /<Relationship\b[^>]*\/?>/g;
  for (const name of names) {
    if (!name.endsWith('.rels')) continue;
    const xml = zip.readText(name);
    let match: RegExpExecArray | null;
    while ((match = relRe.exec(xml))) {
      if (getXmlAttr(match[0], 'Type') === THEME_REL_TYPE) {
        const target = getXmlAttr(match[0], 'Target');
        if (!target) continue;
        const sourcePart = name.replace(/_rels\/[^/]+\.rels$/, '');
        const resolved = resolvePartPath(
          `${sourcePart}placeholder.xml`,
          target
        );
        if (names.includes(resolved)) return resolved;
      }
    }
    relRe.lastIndex = 0;
  }
  for (const candidate of ['ppt/theme/theme1.xml', 'ppt/theme/theme2.xml']) {
    if (names.includes(candidate)) return candidate;
  }
  return null;
}

export function setPptxSlideNotes(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficePptxNotesOutcome {
  try {
    const rawIndex = props.index;
    const index =
      typeof rawIndex === 'number'
        ? rawIndex
        : typeof rawIndex === 'string' && rawIndex.trim() !== ''
          ? Number(rawIndex.trim())
          : NaN;
    if (!Number.isInteger(index) || index < 1) {
      return {
        ok: false,
        reason: 'slide_notes 需要 props.index（1-based 正整数）',
      };
    }
    if (typeof props.text !== 'string') {
      return { ok: false, reason: 'slide_notes 需要 props.text（字符串）' };
    }
    const text = props.text;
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
    if (!parsed) return { ok: false, reason: 'pptx 缺少 p:sldIdLst 节点' };
    const count = parsed.entries.length;
    if (index > count) {
      return {
        ok: false,
        reason: `幻灯片序号越界：${index}（当前共 ${count} 张）`,
      };
    }
    const entry = parsed.entries[index - 1]!;
    if (!entry.rid) {
      return { ok: false, reason: `第 ${index} 张幻灯片缺少关系 id` };
    }
    const presentationRelsXml = zip.readText('ppt/_rels/presentation.xml.rels');
    const slidePart = resolveSlidePart(presentationRelsXml, entry.rid);
    if (!slidePart || !names.includes(slidePart)) {
      return {
        ok: false,
        reason: `无法解析第 ${index} 张幻灯片路径（关系 ${entry.rid}）`,
      };
    }
    const slideName = posix.basename(slidePart);
    const slideRelsPath = `ppt/slides/_rels/${slideName}.rels`;
    const slideRelsExisted = names.includes(slideRelsPath);
    let slideRelsXml = slideRelsExisted
      ? zip.readText(slideRelsPath)
      : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${PPTX_REL_NS}"></Relationships>`;
    const slideRels = listRelationships(slideRelsXml);

    const replacements = new Map<string, Buffer>();
    const additions = new Map<string, Buffer>();
    let contentTypesXml = zip.readText('[Content_Types].xml');

    const notesRel = slideRels.find((rel) => rel.type === NOTES_SLIDE_REL_TYPE);
    if (notesRel) {
      const notesPart = resolvePartPath(slidePart, notesRel.target);
      if (!names.includes(notesPart)) {
        return {
          ok: false,
          reason: `备注页关系目标不存在：${notesRel.target}`,
        };
      }
      const notesXml = zip.readText(notesPart);
      const updated = replaceNotesBodyText(notesXml, text);
      if (updated === null) {
        return {
          ok: false,
          reason: `第 ${index} 张幻灯片的备注页缺少正文占位符`,
        };
      }
      replacements.set(notesPart, Buffer.from(updated, 'utf8'));
    } else {
      let notesMasterPart: string | null = null;
      const existingMasterRel = listRelationships(presentationRelsXml).find(
        (rel) => rel.type === NOTES_MASTER_REL_TYPE
      );
      if (existingMasterRel) {
        const resolved = resolvePartPath(
          'ppt/presentation.xml',
          existingMasterRel.target
        );
        if (!names.includes(resolved)) {
          return {
            ok: false,
            reason: `备注母版关系目标不存在：${existingMasterRel.target}`,
          };
        }
        notesMasterPart = resolved;
      } else {
        notesMasterPart = nextNumberedPartPath(
          names,
          'ppt/notesMasters/notesMaster'
        );
        const themePart = findThemeTarget(zip, names);
        const relsPath = `ppt/notesMasters/_rels/${posix.basename(notesMasterPart)}.rels`;
        const masterRelLines: string[] = [];
        let masterRidCounter = 0;
        if (themePart) {
          masterRidCounter += 1;
          const target = posix.relative('ppt/notesMasters', themePart);
          masterRelLines.push(
            `<Relationship Id="rId${masterRidCounter}" Type="${THEME_REL_TYPE}" Target="${xmlEscape(target)}"/>`
          );
        }
        const masterRelsXml =
          `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${PPTX_REL_NS}">` +
          masterRelLines.join('') +
          '</Relationships>';
        additions.set(
          notesMasterPart,
          Buffer.from(buildNotesMasterXml(), 'utf8')
        );
        additions.set(relsPath, Buffer.from(masterRelsXml, 'utf8'));
        contentTypesXml = ensureContentType(
          contentTypesXml,
          notesMasterPart,
          NOTES_MASTER_CONTENT_TYPE
        );
        const newPresentationRels = listRelationships(presentationRelsXml);
        const masterRid = nextRelId(newPresentationRels);
        const masterTarget = posix.relative('ppt', notesMasterPart);
        const updatedPresentationRels = insertBeforeClose(
          presentationRelsXml,
          '</Relationships>',
          `<Relationship Id="${masterRid}" Type="${NOTES_MASTER_REL_TYPE}" Target="${xmlEscape(masterTarget)}"/>`
        );
        replacements.set(
          'ppt/_rels/presentation.xml.rels',
          Buffer.from(updatedPresentationRels, 'utf8')
        );
        const masterIdTag = `<p:notesMasterId r:id="${masterRid}"/>`;
        let updatedPresentation = presentationXml;
        if (/<p:notesMasterIdLst\b[^>]*\/>/.test(presentationXml)) {
          updatedPresentation = presentationXml.replace(
            /<p:notesMasterIdLst\b[^>]*\/>/,
            `<p:notesMasterIdLst>${masterIdTag}</p:notesMasterIdLst>`
          );
        } else if (
          /<p:notesMasterIdLst\b[^>]*>[\s\S]*?<\/p:notesMasterIdLst>/.test(
            presentationXml
          )
        ) {
          updatedPresentation = presentationXml.replace(
            /(<p:notesMasterIdLst\b[^>]*>)([\s\S]*?)(<\/p:notesMasterIdLst>)/,
            `$1$2${masterIdTag}$3`
          );
        } else {
          const sldMasterClose = presentationXml.indexOf('</p:sldMasterIdLst>');
          const sldIdLstIndex = presentationXml.indexOf('<p:sldIdLst');
          const insertAt =
            sldMasterClose >= 0
              ? sldMasterClose + '</p:sldMasterIdLst>'.length
              : sldIdLstIndex >= 0
                ? sldIdLstIndex
                : presentationXml.lastIndexOf('</p:presentation>');
          if (insertAt < 0) {
            return { ok: false, reason: 'ppt/presentation.xml 结构异常' };
          }
          updatedPresentation =
            presentationXml.slice(0, insertAt) +
            `<p:notesMasterIdLst>${masterIdTag}</p:notesMasterIdLst>` +
            presentationXml.slice(insertAt);
        }
        replacements.set(
          'ppt/presentation.xml',
          Buffer.from(updatedPresentation, 'utf8')
        );
      }

      const knownParts = [...names, ...additions.keys()];
      const slideNumber = /^ppt\/slides\/slide(\d+)\.xml$/.exec(slidePart)?.[1];
      const alignedNotesPart =
        slideNumber !== undefined
          ? `ppt/notesSlides/notesSlide${slideNumber}.xml`
          : null;
      const notesSlidePart =
        alignedNotesPart && !knownParts.includes(alignedNotesPart)
          ? alignedNotesPart
          : nextNumberedPartPath(knownParts, 'ppt/notesSlides/notesSlide');
      const notesSlideRelsPath = `ppt/notesSlides/_rels/${posix.basename(notesSlidePart)}.rels`;
      const slideTarget = posix.relative('ppt/notesSlides', slidePart);
      const masterTarget = posix.relative('ppt/notesSlides', notesMasterPart);
      const notesRelsXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${PPTX_REL_NS}">` +
        `<Relationship Id="rId1" Type="${SLIDE_REL_TYPE}" Target="${xmlEscape(slideTarget)}"/>` +
        `<Relationship Id="rId2" Type="${NOTES_MASTER_REL_TYPE}" Target="${xmlEscape(masterTarget)}"/>` +
        '</Relationships>';
      additions.set(
        notesSlidePart,
        Buffer.from(buildNotesSlideXml(text), 'utf8')
      );
      additions.set(notesSlideRelsPath, Buffer.from(notesRelsXml, 'utf8'));
      contentTypesXml = ensureContentType(
        contentTypesXml,
        notesSlidePart,
        NOTES_SLIDE_CONTENT_TYPE
      );
      const newSlideRid = nextRelId(slideRels);
      const notesTarget = posix.relative('ppt/slides', notesSlidePart);
      slideRelsXml = insertBeforeClose(
        slideRelsXml,
        '</Relationships>',
        `<Relationship Id="${newSlideRid}" Type="${NOTES_SLIDE_REL_TYPE}" Target="${xmlEscape(notesTarget)}"/>`
      );
      if (slideRelsExisted) {
        replacements.set(slideRelsPath, Buffer.from(slideRelsXml, 'utf8'));
      } else {
        additions.set(slideRelsPath, Buffer.from(slideRelsXml, 'utf8'));
      }
    }

    replacements.set(
      '[Content_Types].xml',
      Buffer.from(contentTypesXml, 'utf8')
    );
    const out = mutateZipEntries(buffer, { replacements, additions });
    return {
      ok: true,
      buffer: out,
      summary: `已设置第 ${index} 张幻灯片演讲者备注（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置演讲者备注失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
