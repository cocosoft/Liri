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

/**
 * pptx-viewer 的 getByType 回退匹配用子串包含（`"relationships/slideMaster".includes("slide")`），
 * 若 presentation.xml.rels 中 slide 关系先于 slideMaster 出现，会把幻灯片当成母版解析，
 * 导致缺少母版/版式的幻灯片回退到错误“母版”（典型表现：其他页内容叠在本页上）。
 * 预览前把 slideMaster 关系排到最前即可恢复正确解析。
 */
function reorderPresentationRelationships(xml: string): string {
  const tagRe = /<Relationship\b[^>]*>/g;
  const tags = xml.match(tagRe);
  if (!tags || tags.length < 2) return xml;
  const isMaster = (tag: string) =>
    /Type="[^"]*\/slideMaster"/.test(tag);
  const isSlide = (tag: string) => /Type="[^"]*\/slide"/.test(tag);
  const firstMaster = tags.findIndex(isMaster);
  const firstSlide = tags.findIndex(isSlide);
  if (firstMaster === -1 || firstSlide === -1 || firstMaster < firstSlide) {
    return xml;
  }
  const reordered = [
    ...tags.filter(isMaster),
    ...tags.filter((tag) => !isMaster(tag)),
  ];
  let cursor = 0;
  return xml.replace(tagRe, () => reordered[cursor++]!);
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
      let updated = text.replace(
        /Target="(\/[^"]+)"/g,
        (_match, target: string) =>
          `Target="${toRelativePackageTarget(name, target)}"`,
      );
      if (/^ppt\/_rels\/presentation\.xml\.rels$/i.test(name)) {
        updated = reorderPresentationRelationships(updated);
      }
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
  // 仅内存预览副本：优先速度用 store 模式重打包，避免对几十 MB 图片再次 deflate 压缩
  const zipped = zipSync(files, { level: 0 });
  return zipped.buffer.slice(
    zipped.byteOffset,
    zipped.byteOffset + zipped.byteLength,
  ) as ArrayBuffer;
}

/**
 * 将缩略图 SVG 中的 blob: 图片地址内联为 data URI。
 *
 * pptx-viewer 的图片以 blob URL 引用归档条目，`presentation.cleanup()` 会 revoke 这些 URL；
 * 序列化后的 SVG 若被缓存或立即 cleanup，图片地址就会失效（只剩空白占位）。
 * 内联后 SVG 自包含，缓存与延迟挂载均不受影响。
 */
export async function inlinePptxBlobImages(svg: string): Promise<string> {
  const blobUrls = [...new Set(svg.match(/blob:[^\s"'<>]+/g) ?? [])];
  if (blobUrls.length === 0) return svg;

  const replacements = await Promise.all(
    blobUrls.map(async (url): Promise<readonly [string, string] | null> => {
      try {
        const blob = await (await fetch(url)).blob();
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
        return [url, dataUrl] as const;
      } catch {
        // @ignore-catch — 单张图片内联失败保留原地址，不阻塞整页预览
        return null;
      }
    }),
  );

  let result = svg;
  for (const replacement of replacements) {
    if (replacement) {
      const [url, dataUrl] = replacement;
      result = result.split(url).join(dataUrl);
    }
  }
  return result;
}
