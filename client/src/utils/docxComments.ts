/**
 * DOCX 批注提取（客户端只读）：读取 word/comments.xml 的作者/时间/正文，
 * 并从 document.xml 的 commentReference/commentRangeStart 匹配所在段落文本作为引用片段。
 */
import { strFromU8, unzipSync } from "fflate";

export interface DocxComment {
  id: string;
  author?: string;
  date?: string;
  initials?: string;
  text: string;
  quote?: string;
}

function readAttr(tag: string, name: string): string | undefined {
  return new RegExp(
    `(?:^|\\s)(?:[\\w-]+:)?${name}="([^"]*)"`,
  ).exec(tag)?.[1];
}

function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function paragraphText(paragraphBody: string): string {
  const runs = Array.from(
    paragraphBody.matchAll(
      /<([\w-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?t>/g,
    ),
  ).map((match) => decodeXml(match[2] ?? ""));
  return runs.join("").replace(/\s+/g, " ").trim();
}

function parseComments(xml: string): DocxComment[] {
  const comments: DocxComment[] = [];
  const commentRe =
    /<(?:[\w-]+:)?comment\b([^>]*)>([\s\S]*?)<\/(?:[\w-]+:)?comment>/g;
  let match: RegExpExecArray | null;
  while ((match = commentRe.exec(xml)) !== null) {
    const openTag = `<comment ${match[1] ?? ""}>`;
    const body = match[2] ?? "";
    const id = readAttr(openTag, "id");
    if (id === undefined) continue;
    const paragraphs = Array.from(
      body.matchAll(
        /<(?:[\w-]+:)?p\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?p>/g,
      ),
    )
      .map((item) => paragraphText(item[1] ?? ""))
      .filter((text) => text.length > 0);
    const text =
      paragraphs.length > 0 ? paragraphs.join("\n") : paragraphText(body);
    if (!text) continue;
    const author = readAttr(openTag, "author");
    const date = readAttr(openTag, "date");
    const initials = readAttr(openTag, "initials");
    comments.push({
      id,
      ...(author ? { author: decodeXml(author) } : {}),
      ...(date ? { date: decodeXml(date) } : {}),
      ...(initials ? { initials: decodeXml(initials) } : {}),
      text,
    });
  }
  return comments;
}

function parseCommentQuotes(documentXml: string): Map<string, string> {
  const quotes = new Map<string, string>();
  // 优先按 commentRangeStart/End 精确截取被批注片段（跨 run/段落均可）
  const active = new Map<string, string>();
  const rangeTokenRe =
    /<([\w-]+:)?(commentRangeStart|commentRangeEnd)\b[^>]*>|<([\w-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?t>/g;
  let token: RegExpExecArray | null;
  while ((token = rangeTokenRe.exec(documentXml)) !== null) {
    if (token[2]) {
      const id = readAttr(token[0], "id");
      if (id === undefined) continue;
      if (token[2] === "commentRangeStart") {
        active.set(id, "");
      } else {
        const text = (active.get(id) ?? "").replace(/\s+/g, " ").trim();
        if (text) quotes.set(id, text);
        active.delete(id);
      }
      continue;
    }
    if (active.size === 0) continue;
    const text = decodeXml(token[4] ?? "");
    for (const id of active.keys()) {
      active.set(id, `${active.get(id) ?? ""}${text}`);
    }
  }
  // 无范围标记（仅 commentReference）时退回所在段落文本
  const paragraphRe =
    /<(?:[\w-]+:)?p\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?p>/g;
  let match: RegExpExecArray | null;
  while ((match = paragraphRe.exec(documentXml)) !== null) {
    const body = match[1] ?? "";
    const ids: string[] = [];
    for (const tag of body.matchAll(
      /<(?:[\w-]+:)?(?:commentReference|commentRangeStart)\b[^>]*>/g,
    )) {
      const id = readAttr(tag[0], "id");
      if (id !== undefined) ids.push(id);
    }
    if (ids.length === 0) continue;
    const quote = paragraphText(body);
    if (!quote) continue;
    for (const id of ids) {
      if (!quotes.has(id)) quotes.set(id, quote);
    }
  }
  return quotes;
}

/** 提取 DOCX 文档批注（损坏/非 zip 返回空数组） */
export function extractDocxComments(input: ArrayBuffer): DocxComment[] {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(input));
  } catch {
    // @ignore-catch — 非 zip/损坏文件没有批注
    return [];
  }
  const commentsBytes = files["word/comments.xml"];
  if (!commentsBytes) return [];
  const comments = parseComments(strFromU8(commentsBytes));
  if (comments.length === 0) return [];
  const documentBytes = files["word/document.xml"];
  const quotes = documentBytes
    ? parseCommentQuotes(strFromU8(documentBytes))
    : new Map<string, string>();
  return comments.map((comment) => {
    const quote = quotes.get(comment.id);
    return quote ? { ...comment, quote } : comment;
  });
}
