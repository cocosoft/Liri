/**
 * 办公预览内 Ctrl+F / Cmd+F 快捷键：打开并聚焦对应渲染器的搜索框。
 *
 * - 焦点位于其他输入框 / 可编辑区域时不拦截（避免影响聊天输入等场景）
 * - 搜索框自身已聚焦时全选当前查询词
 */

import { useEffect, type RefObject } from "react";

export function usePreviewFindShortcut(
  enabled: boolean,
  inputRef: RefObject<HTMLInputElement | null>,
  onOpen: () => void,
): void {
  useEffect(() => {
    if (!enabled) return;
    const handler = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (event.key.toLowerCase() !== "f") return;
      const target = event.target as HTMLElement | null;
      if (target === inputRef.current) {
        event.preventDefault();
        inputRef.current?.select();
        return;
      }
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      onOpen();
      const focusInput = () => {
        inputRef.current?.focus();
        inputRef.current?.select();
      };
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(focusInput);
      } else {
        setTimeout(focusInput, 0);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [enabled, inputRef, onOpen]);
}
