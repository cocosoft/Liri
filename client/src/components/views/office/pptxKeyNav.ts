/**
 * PowerPoint 预览键盘翻页映射
 *
 * 左右方向键 / Home / End 在普通预览与全屏放映均生效；
 * 全屏放映额外支持演示习惯键位：空格 / PageDown / 下箭头 / Enter 下一页，
 * PageUp / 上箭头 / Backspace 上一页。
 */

export type PptxKeyAction = "prev" | "next" | "first" | "last" | null;

export function resolvePptxKeyAction(
  key: string,
  presenting: boolean,
): PptxKeyAction {
  switch (key) {
    case "ArrowLeft":
      return "prev";
    case "ArrowRight":
      return "next";
    case "Home":
      return "first";
    case "End":
      return "last";
    case " ":
    case "Spacebar":
    case "PageDown":
    case "ArrowDown":
    case "Enter":
      return presenting ? "next" : null;
    case "PageUp":
    case "ArrowUp":
    case "Backspace":
      return presenting ? "prev" : null;
    default:
      return null;
  }
}
