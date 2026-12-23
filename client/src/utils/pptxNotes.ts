/**
 * PPTX 演讲者备注提取（客户端只读，不写回磁盘）。
 *
 * 直接从 pptx zip 读取：按 presentation.xml 的 sldIdLst 顺序排列幻灯片，
 * 经每页 slide rels 的 notesSlide 关系找到备注页，抽取备注正文占位符文本
 * （排除 sldNum / sldImg / hdr / ftr 等非备注占位符）。
 * 返回数组与幻灯片展示顺序一一对应，无备注的页为空串；解析失败返回 []。
 */
import { strFromU8, unzipSync } from "fflate";

function parseXml(text: string): Document | null {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagName("parsererror").length > 0) return null;
  return doc;
}

function elementsByLocalName(
  root: Document | Element,
  localName: string,
): Element[] {
  return Array.from(root.getElementsByTagNameNS("*", localName));
}

function resolvePackagePath(baseDir: string, target: string): string {
  const trimmed = target.trim();
  const parts = trimmed.startsWith("/")
    ? []
    : baseDir.split("/").filter(Boolean);
  for (const segment of trimmed.replace(/^\/+/, "").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return parts.join("/");
}

interface Relationship {
  target: string;
  type: string;
}

function readRels(
  files: Record<string, Uint8Array>,
  relsPath: string,
): Map<string, Relationship> {
  const map = new Map<string, Relationship>();
  const bytes = files[relsPath];
  if (!bytes) return map;
  const doc = parseXml(strFromU8(bytes));
  if (!doc) return map;
  for (const rel of elementsByLocalName(doc, "Relationship")) {
    const id = rel.getAttribute("Id");
    const target = rel.getAttribute("Target");
    if (id && target) {
      map.set(id, { target, type: rel.getAttribute("Type") ?? "" });
    }
  }
  return map;
}

function relsPathFor(partPath: string): string {
  const slash = partPath.lastIndexOf("/");
  const dir = slash >= 0 ? partPath.slice(0, slash) : "";
  const file = slash >= 0 ? partPath.slice(slash + 1) : partPath;
  return `${dir}/_rels/${file}.rels`;
}

function slideNumber(path: string): number {
  return Number(/slide(\d+)\.xml$/i.exec(path)?.[1] ?? 0);
}

/** 读取 `r:id`（命名空间前缀可能不同，按 localName=id 且有前缀兜底） */
function relationshipIdOf(node: Element): string {
  const direct = node.getAttribute("r:id");
  if (direct) return direct;
  for (const attr of Array.from(node.attributes)) {
    if (attr.localName === "id" && attr.prefix) return attr.value;
  }
  return "";
}

export function orderedSlidePaths(files: Record<string, Uint8Array>): string[] {
  const presentationBytes = files["ppt/presentation.xml"];
  if (presentationBytes) {
    const doc = parseXml(strFromU8(presentationBytes));
    if (doc) {
      const rels = readRels(files, "ppt/_rels/presentation.xml.rels");
      const paths: string[] = [];
      for (const sldId of elementsByLocalName(doc, "sldId")) {
        const rid = relationshipIdOf(sldId);
        const target = rels.get(rid)?.target;
        if (!target) continue;
        const resolved = resolvePackagePath("ppt", target);
        if (files[resolved]) paths.push(resolved);
      }
      if (paths.length > 0) return paths;
    }
  }
  return Object.keys(files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => slideNumber(a) - slideNumber(b));
}

function notesPathForSlide(
  files: Record<string, Uint8Array>,
  slidePath: string,
): string | null {
  const dir = slidePath.slice(0, slidePath.lastIndexOf("/"));
  const rels = readRels(files, relsPathFor(slidePath));
  for (const rel of rels.values()) {
    if (rel.type.endsWith("/notesSlide")) {
      return resolvePackagePath(dir, rel.target);
    }
  }
  return null;
}

function extractNotesText(notesXml: string): string {
  const doc = parseXml(notesXml);
  if (!doc) return "";
  const paragraphs: string[] = [];
  for (const shape of elementsByLocalName(doc, "sp")) {
    const placeholderType =
      elementsByLocalName(shape, "ph")[0]?.getAttribute("type") ?? "";
    // 备注页可能同时含页码/缩略图/页眉页脚占位符，只取正文（或无占位符的文本框）
    if (placeholderType && placeholderType !== "body") continue;
    for (const paragraph of elementsByLocalName(shape, "p")) {
      const text = elementsByLocalName(paragraph, "t")
        .map((node) => node.textContent ?? "")
        .join("")
        .trim();
      if (text) paragraphs.push(text);
    }
  }
  return paragraphs.join("\n");
}

export function extractPptxNotes(input: ArrayBuffer): string[] {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(input));
  } catch {
    // @ignore-catch — 非 zip/损坏文件没有可提取的备注
    return [];
  }
  const slides = orderedSlidePaths(files);
  return slides.map((slidePath) => {
    const notesPath = notesPathForSlide(files, slidePath);
    const bytes = notesPath ? files[notesPath] : undefined;
    return bytes ? extractNotesText(strFromU8(bytes)) : "";
  });
}
