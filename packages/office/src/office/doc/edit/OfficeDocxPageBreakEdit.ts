/**
 * docx 分页符插入（原生 OOXML，十一批，2026-12-25）：
 * op=add parent=/body（或省略）type=page_break 在正文末尾（w:sectPr 前）插入分页符段落。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { findDirectChildTagRanges, readDocxBody } from './NativeOfficeEdit';
import { rewriteZipEntries } from './ooxmlXml';

export type OfficeDocxPageBreakOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

const PAGE_BREAK_PARAGRAPH = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';

export function insertDocxPageBreak(
  buffer: Buffer,
  parent: string,
  type: string
): OfficeDocxPageBreakOutcome {
  try {
    if (type !== 'page_break') {
      return {
        ok: false,
        reason: `docx 分页符仅支持 type=page_break（收到 type=${type || '(空)'}）`,
      };
    }
    if (parent !== '' && parent !== '/body') {
      return {
        ok: false,
        reason: `docx 分页符仅支持 parent=/body（收到 parent=${parent || '(空)'}）`,
      };
    }
    const zip = ZipArchive.open(buffer);
    if (!zip.names().includes('word/document.xml')) {
      return { ok: false, reason: 'docx 缺少 word/document.xml' };
    }
    const docXml = zip.readText('word/document.xml');
    const body = readDocxBody(docXml);
    if (!body) return { ok: false, reason: 'docx 缺少 w:body 节点' };
    const sectPrs = findDirectChildTagRanges(body.bodyXml, 'w:sectPr');
    const insertAt =
      sectPrs.length > 0
        ? sectPrs[sectPrs.length - 1]!.start
        : body.bodyXml.length;
    const newBody =
      body.bodyXml.slice(0, insertAt) +
      PAGE_BREAK_PARAGRAPH +
      body.bodyXml.slice(insertAt);
    const newDoc =
      docXml.slice(0, body.bodyStart) + newBody + docXml.slice(body.bodyClose);
    const out = rewriteZipEntries(
      buffer,
      new Map([['word/document.xml', Buffer.from(newDoc, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: '已在正文末尾插入分页符（原生回退）',
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `插入分页符失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
