/**
 * 复制文本到剪贴板：
 * 1. 优先 Clipboard API；
 * 2. 非安全上下文/WebView 不支持或写入被拒时，回退隐藏 textarea + execCommand("copy")；
 * 3. 返回是否成功，由调用方展示成功/失败反馈。
 */
export async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // @ignore-catch: Clipboard API 不可用/被拒时回退 execCommand
  }

  if (
    typeof document === "undefined" ||
    typeof document.execCommand !== "function"
  ) {
    return false;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    return document.execCommand("copy");
  } catch {
    // @ignore-catch: 回退复制失败由调用方展示失败状态
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}
