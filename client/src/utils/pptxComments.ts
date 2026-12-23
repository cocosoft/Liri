/**
 * PPTX 批注提取（客户端只读）：按 presentation.xml 幻灯片顺序，
 * 经每页 slide rels 的 comments 关系读取批注，并关联 commentAuthors.xml 作者名。
 */
import { strFromU8, unzipSync } from "fflate";
import { orderedSlidePaths } from "./pptxNotes";

export interface PptxComment {
  author?: string;
  date?: string;
  text: string;
}

function readAttr(tag: string, name: string): string | undefined {
  return new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag)?.[1];
}

function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function resolvePath(baseDir: string, target: string): string {
  const parts = target.startsWith("/") ? [] : baseDir.split("/").filter(Boolean);
  for (const segment of target.replace(/^\/+/, "").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return parts.join("/");
}

function relsPathFor(partPath: string): string {
  const slash = partPath.lastIndexOf("/");
  const dir = slash >= 0 ? partPath.slice(0, slash) : "";
  const file = slash >= 0 ? partPath.slice(slash + 1) : partPath;
  return `${dir}/_rels/${file}.rels`;
}

function parseAuthors(files: Record<string, Uint8Array>): Map<string, string> {
  const authors = new Map<string, string>();
  const bytes = files["ppt/commentAuthors.xml"];
  if (!bytes) return authors;
  const xml = strFromU8(bytes);
  for (const match of xml.matchAll(/<(?:\w+:)?cmAuthor\b[^>]*>/g)) {
    const id = readAttr(match[0], "id");
    const name = readAttr(match[0], "name");
    if (id && name) authors.set(id, decodeXml(name));
  }
  return authors;
}

function parseCommentPart(
  xml: string,
  authors: Map<string, string>,
): PptxComment[] {
  const comments: PptxComment[] = [];
  const commentRe =
    /<(?:\w+:)?cm\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?cm>)/g;
  let match: RegExpExecArray | null;
  while ((match = commentRe.exec(xml)) !== null) {
    const openTag = `<cm ${match[1] ?? ""}>`;
    const body = match[2] ?? "";
    const textBlock =
      /<(?:\w+:)?text\b[^>]*>([\s\S]*?)<\/(?:\w+:)?text>/.exec(body)?.[1] ?? "";
    const runs = Array.from(
      textBlock.matchAll(
        /<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g,
      ),
    )
      .map((run) => decodeXml(run[1] ?? ""))
      .join("");
    const plain = decodeXml(textBlock.replace(/<[^>]+>/g, ""));
    const text = (runs || plain).trim();
    if (!text) continue;
    const authorId = readAttr(openTag, "authorId");
    const author = authorId ? authors.get(authorId) : undefined;
    const date = readAttr(openTag, "dt");
    comments.push({
      ...(author ? { author } : {}),
      ...(date ? { date } : {}),
      text,
    });
  }
  return comments;
}

/** 按幻灯片顺序返回每页批注（无批注页为空数组；损坏/非 zip 返回空数组） */
export function extractPptxComments(input: ArrayBuffer): PptxComment[][] {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(input));
  } catch {
    // @ignore-catch — 非 zip/损坏文件没有批注
    return [];
  }
  const authors = parseAuthors(files);
  const slides = orderedSlidePaths(files);
  return slides.map((slidePath) => {
    const relsBytes = files[relsPathFor(slidePath)];
    if (!relsBytes) return [];
    const relsXml = strFromU8(relsBytes);
    const slideDir = slidePath.slice(0, slidePath.lastIndexOf("/"));
    for (const match of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
      const type = readAttr(match[0], "Type") ?? "";
      if (!type.endsWith("/comments")) continue;
      const target = readAttr(match[0], "Target");
      if (!target) continue;
      const path = resolvePath(slideDir, target);
      const bytes = files[path];
      if (!bytes) return [];
      return parseCommentPart(strFromU8(bytes), authors);
    }
    return [];
  });
}
