// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * PPTX 文本抽取器（2026-12-13，方案 D-2 第 4 步）
 *
 * PPTX = zip 容器 + 每页一张 `ppt/slides/slideN.xml`（DrawingML）。
 * 文本在 `<a:t>...</a:t>` 里，**同一段**会被拆成多个 run（断行/样式切换），
 * 因此必须按 `<a:p>` 分段后再拼接，否则中文会被拆成逐字换行。
 *
 * ## 边界（如实）
 * - 取幻灯片正文 + **演讲者备注**（`ppt/notesSlides`，经 slide rels 关联）；不含母版；
 * - 只取文本层：图形/图片里的文字需要 OCR，交给上层判定（本抽取器不猜）；
 * - 放映顺序以 `ppt/presentation.xml` 的 `sldIdLst` + rels 为准（2026-12-18 T-04）；
 *   缺 presentation.xml 或解析失败时退回按 `slideN.xml` 的 N 升序。
 */
import { readFile } from 'fs/promises';
import { getLogger } from '@openliri/infra/monitoring';
import { buildPagedDocument } from './pages';
import type { DocumentExtractor, ExtractedDocument } from './types';
import { decodeXmlEntities, stripXmlComments } from './xmlText';
import { ZipArchive } from './zipArchive';

const logger = getLogger('media:doc:pptx');

/** 幻灯片正文条目：`ppt/slides/slideN.xml` */
export const PPTX_SLIDE_ENTRY = /^ppt\/slides\/slide(\d+)\.xml$/i;

/**
 * 解析单页幻灯片 XML 为纯文本（纯函数，供单测）。
 *
 * 段落之间以 `\n` 分隔；空段落（仅含占位符，无 `<a:t>`）不产出空行。
 */
export function extractSlideText(xml: string): string {
  const clean = stripXmlComments(xml);
  const paragraphs: string[] = [];
  const paragraphPattern = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
  let paragraph: RegExpExecArray | null;
  while ((paragraph = paragraphPattern.exec(clean)) !== null) {
    const runs: string[] = [];
    const runPattern = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
    let run: RegExpExecArray | null;
    while ((run = runPattern.exec(paragraph[1])) !== null) {
      runs.push(decodeXmlEntities(run[1]));
    }
    if (runs.length > 0) paragraphs.push(runs.join(''));
  }
  return paragraphs.join('\n').trim();
}

/**
 * 解析单页备注 XML 为纯文本（2026-12-18，T-04）。
 *
 * 备注页含页码占位符（`<p:ph type="sldNum"/>`），其文本是幻灯片编号而非讲稿，
 * 抽取前先剔除该形状，避免每页备注前面多出一个无意义的数字。
 */
export function extractNotesText(xml: string): string {
  const clean = stripXmlComments(xml);
  const withoutSlideNumber = clean.replace(
    /<p:sp\b[^>]*>[\s\S]*?<\/p:sp>/g,
    (shape) => (/type="sldNum"/i.test(shape) ? '' : shape)
  );
  return extractSlideText(withoutSlideNumber);
}

/** 解析 `.rels` 的 Id → Target 映射（纯函数） */
function parseRelationships(xml: string): Map<string, string> {
  const map = new Map<string, string>();
  const tagPattern = /<Relationship\b[^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(xml)) !== null) {
    const tag = match[0];
    const id = /\bId="([^"]+)"/i.exec(tag)?.[1];
    const target = /\bTarget="([^"]+)"/i.exec(tag)?.[1];
    if (id && target) map.set(id, target);
  }
  return map;
}

/** 把相对 `ppt/` 或 `ppt/slides/` 的 target 规范化为 zip 内绝对条目名 */
function normalizeTarget(target: string, baseDir: string): string {
  const raw = target.replace(/\\/g, '/');
  if (raw.startsWith('/')) return raw.slice(1);
  const parts = baseDir.split('/').filter(Boolean);
  for (const segment of raw.split('/')) {
    if (segment === '..') parts.pop();
    else if (segment !== '.' && segment !== '') parts.push(segment);
  }
  return parts.join('/');
}

/** 按 `presentation.xml` 的放映顺序排序幻灯片；缺失/损坏时退回 N 升序 */
function resolveSlideNames(zip: ZipArchive, names: string[]): string[] {
  const byNumber = names
    .map((name) => ({ name, matched: PPTX_SLIDE_ENTRY.exec(name) }))
    .filter(
      (item): item is { name: string; matched: RegExpExecArray } =>
        item.matched !== null
    )
    .sort((a, b) => Number(a.matched[1]) - Number(b.matched[1]))
    .map((item) => item.name);

  const presentationName = 'ppt/presentation.xml';
  const presentationRels = 'ppt/_rels/presentation.xml.rels';
  if (!names.includes(presentationName) || !names.includes(presentationRels)) {
    return byNumber;
  }

  try {
    const presentationXml = zip.readText(presentationName);
    const rels = parseRelationships(zip.readText(presentationRels));
    const ordered: string[] = [];
    const sldIdPattern = /<p:sldId\b[^>]*\br:id="([^"]+)"/g;
    let match: RegExpExecArray | null;
    while ((match = sldIdPattern.exec(presentationXml)) !== null) {
      const target = rels.get(match[1]);
      if (!target) continue;
      const normalized = normalizeTarget(target, 'ppt');
      if (names.includes(normalized) && PPTX_SLIDE_ENTRY.test(normalized)) {
        if (!ordered.includes(normalized)) ordered.push(normalized);
      }
    }
    for (const name of byNumber) {
      if (!ordered.includes(name)) ordered.push(name);
    }
    return ordered.length > 0 ? ordered : byNumber;
  } catch {
    // @ignore-catch — presentation.xml/rels 损坏：退回按编号升序，不阻断正文抽取
    logger.warn('presentation.xml 解析失败，按幻灯片编号升序读取', {
      path: 'ppt/presentation.xml',
    });
    return byNumber;
  }
}

/** 查找某页幻灯片关联的备注条目（slide rels 优先，缺失时按编号回退） */
function resolveNotesName(
  zip: ZipArchive,
  nameSet: ReadonlySet<string>,
  slideName: string
): string | null {
  const relsName = slideName.replace(/([^/]+)$/, '_rels/$1.rels');
  if (nameSet.has(relsName)) {
    try {
      const rels = parseRelationships(zip.readText(relsName));
      for (const target of rels.values()) {
        if (!/notesSlide\d+\.xml$/i.test(target)) continue;
        const resolved = normalizeTarget(target, 'ppt/slides');
        if (nameSet.has(resolved)) return resolved;
      }
    } catch {
      // @ignore-catch — rels 损坏：回退按编号匹配
    }
  }
  const slideNumber = PPTX_SLIDE_ENTRY.exec(slideName)?.[1];
  if (!slideNumber) return null;
  const fallback = `ppt/notesSlides/notesSlide${slideNumber}.xml`;
  if (nameSet.has(fallback)) {
    logger.warn('slide rels 缺失或损坏，按编号回退匹配备注', {
      slide: slideName,
      notes: fallback,
    });
    return fallback;
  }
  return null;
}

/** buffer 级统一 PPTX 抽取（供旧 PptxConverter 收敛复用，保留放映序与备注）。 */
export function extractPptxBuffer(
  buffer: Buffer,
  path = 'memory.pptx'
): ExtractedDocument {
  const zip = ZipArchive.open(buffer);
  const names = zip.names();
  const nameSet = new Set(names);
  const slideNames = resolveSlideNames(zip, names);

  if (slideNames.length === 0) {
    throw new Error(
      `不是有效的 PPTX：${path} 内未找到 ppt/slides/slideN.xml（可能是 .ppt 旧格式或加密文档）`
    );
  }

  const pagesText = slideNames.map((slideName) =>
    extractSlideText(zip.readText(slideName))
  );
  const notes = slideNames.map((slideName) => {
    const notesName = resolveNotesName(zip, nameSet, slideName);
    return notesName ? extractNotesText(zip.readText(notesName)) : '';
  });

  const hasNotes = notes.some((note) => note.length > 0);
  const markdown = slideNames
    .map((_, index) => {
      const body = pagesText[index] ?? '';
      const note = notes[index]?.trim();
      return `## 幻灯片 ${index + 1}\n\n${body}${note ? `\n\n【备注】\n${note}` : ''}`;
    })
    .join('\n\n');

  return {
    ...buildPagedDocument(path, '.pptx', pagesText),
    markdown,
    ...(hasNotes ? { notes } : {}),
  };
}

export class PptxExtractor implements DocumentExtractor {
  readonly extensions = ['.pptx'];

  async extract(path: string): Promise<ExtractedDocument> {
    return extractPptxBuffer(await readFile(path), path);
  }
}
