/**
 * PPTX 预览前规范化（客户端预览专用，不写回磁盘）。
 *
 * 解决两类兼容问题：
 * 1. 部分生成器写出的关系 Target 为绝对路径（`/ppt/slides/...`），
 *    pptx-viewer 会再拼 `ppt/` 前缀导致找不到幻灯片；
 * 2. Office 公式（OMML）在 PPTX 中包裹于 `mc:AlternateContent`，
 *    pptx-viewer 不展开 `mc:Fallback` 文本节点，预览时公式会空白。
 *    预览前把 AlternateContent 替换为其 Fallback 内容（可读公式文本）。
 */
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

function toRelativePackageTarget(
  relsName: string,
  absoluteTarget: string,
): string {
  const withoutLeading = absoluteTarget.replace(/^\/+/, "");
  const relsIndex = relsName.lastIndexOf("_rels/");
  const baseDir =
    relsIndex > 0 ? relsName.slice(0, relsIndex).replace(/\/$/, "") : "";
  if (!baseDir) return withoutLeading;
  const fromParts = baseDir.split("/").filter(Boolean);
  const toParts = withoutLeading.split("/").filter(Boolean);
  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length &&
    fromParts[common] === toParts[common]
  ) {
    common++;
  }
  const ups = Array.from({ length: fromParts.length - common }, () => "..");
  return [...ups, ...toParts.slice(common)].join("/");
}

function unwrapAlternateContent(xml: string): string {
  return xml.replace(
    /<mc:AlternateContent\b[^>]*>[\s\S]*?<\/mc:AlternateContent>/g,
    (block) => block.match(/<mc:Fallback>([\s\S]*?)<\/mc:Fallback>/)?.[1] ?? "",
  );
}

/** 将 PPTX 二进制转为对 pptx-viewer 友好的预览副本（失败时原样返回）。 */
export function normalizePptxForPreview(input: ArrayBuffer): ArrayBuffer {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(input));
  } catch {
    // @ignore-catch — 非 zip/损坏文件交由 pptx-viewer 自行报错
    return input;
  }
  let changed = false;
  for (const name of Object.keys(files)) {
    if (
      name === "_rels/.rels" ||
      /^ppt\/(?:.*\/)?_rels\/[^/]+\.rels$/i.test(name)
    ) {
      const text = strFromU8(files[name]!);
      const updated = text.replace(
        /Target="(\/[^"]+)"/g,
        (_match, target: string) =>
          `Target="${toRelativePackageTarget(name, target)}"`,
      );
      if (updated !== text) {
        files[name] = strToU8(updated);
        changed = true;
      }
    } else if (/^ppt\/slides\/slide\d+\.xml$/i.test(name)) {
      const text = strFromU8(files[name]!);
      const updated = unwrapAlternateContent(text);
      if (updated !== text) {
        files[name] = strToU8(updated);
        changed = true;
      }
    }
  }
  if (!changed) return input;
  const zipped = zipSync(files, { level: 6 });
  return zipped.buffer.slice(
    zipped.byteOffset,
    zipped.byteOffset + zipped.byteLength,
  ) as ArrayBuffer;
}
