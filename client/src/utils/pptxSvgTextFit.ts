/**
 * 修复 pptx-viewer 文本框溢出裁剪（客户端预览专用，不写回磁盘）。
 *
 * pptx-viewer 把幻灯片文本渲染在固定宽高的 `foreignObject` 内并设置 `overflow:hidden`；
 * PowerPoint 对 `<a:noAutofit/>` 文本框允许文字溢出形状显示，预览中则会被裁掉最后几行。
 * 这里离屏测量每个文本容器真实内容高度，按需增大 foreignObject 高度，
 * 并按原垂直对齐方式（top/center/bottom）平移 y，保持文字在原文本框中的视觉位置。
 * 同时移除源文件中媒体为空导致坏图图标的 image 元素。
 */

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 按内容实际高度扩展 SVG 中溢出裁剪的 foreignObject；无溢出时原样返回 */
export function fitPptxSvgTextOverflow(svg: string): string {
  if (
    typeof document === "undefined" ||
    !/(?:foreignObject|<image\b)/i.test(svg)
  ) {
    return svg;
  }
  const host = document.createElement("div");
  host.style.cssText =
    "position:absolute;left:-99999px;top:0;visibility:hidden;pointer-events:none;width:1280px;";
  host.innerHTML = svg;
  const initialSvg = host.querySelector("svg");
  if (!initialSvg) return svg;
  const viewBox = (initialSvg.getAttribute("viewBox") ?? "")
    .split(/[\s,]+/)
    .map(Number);
  const slideWidth =
    viewBox.length === 4 && Number.isFinite(viewBox[2]) && viewBox[2] > 0
      ? viewBox[2]
      : 1280;
  if (slideWidth !== 1280) host.style.width = `${slideWidth}px`;
  document.body.appendChild(host);
  let changed = false;
  try {
    const rootSvg = host.querySelector("svg");
    if (!rootSvg) return svg;
    // 源 PPTX 中媒体文件为空（如 0 字节 jpeg）时内联得到空 data URI，移除该 image 避免显示破图图标
    for (const image of Array.from(rootSvg.querySelectorAll("image"))) {
      const href =
        Array.from(image.attributes).find((attr) => attr.localName === "href")
          ?.value ?? "";
      if (!href.trim() || /^data:[^,]*,\s*$/.test(href)) {
        image.remove();
        changed = true;
      }
    }
    for (const fo of Array.from(
      rootSvg.querySelectorAll("foreignObject"),
    )) {
      const inner = fo.firstElementChild;
      if (!(inner instanceof HTMLElement) || inner.localName !== "div") {
        continue;
      }
      if (!(inner.textContent ?? "").trim()) continue;
      const originalHeight = inner.clientHeight;
      if (originalHeight <= 0) continue;
      const justify =
        inner.style.justifyContent ||
        getComputedStyle(inner).justifyContent ||
        "flex-start";
      const prevJustify = inner.style.justifyContent;
      // 居中/底部对齐时 scrollHeight 只反映单侧溢出，先临时改为顶对齐测完整内容高度
      inner.style.justifyContent = "flex-start";
      const contentHeight = inner.scrollHeight;
      inner.style.justifyContent = prevJustify;
      if (contentHeight <= originalHeight + 1) continue;
      const heightAttr = Number(fo.getAttribute("height"));
      if (!Number.isFinite(heightAttr) || heightAttr <= 0) continue;
      const delta = contentHeight - originalHeight;
      fo.setAttribute("height", String(round2(heightAttr + delta)));
      const shiftY =
        justify === "center" ? delta / 2 : justify === "flex-end" ? delta : 0;
      if (shiftY > 0) {
        const prevY = Number(fo.getAttribute("y") ?? "0") || 0;
        fo.setAttribute("y", String(round2(prevY - shiftY)));
      }
      changed = true;
    }
    return changed ? rootSvg.outerHTML : svg;
  } finally {
    host.remove();
  }
}
