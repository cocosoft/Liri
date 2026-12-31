/**
 * 预览定位后的瞬态高亮（AI 修改/定位后短暂描边，帮助用户快速看到变更位置）。
 * 复用全局 CSS 类 `.office-focus-highlight`，不持有跨模块业务状态。
 */
const OFFICE_FOCUS_HIGHLIGHT_CLASS = "office-focus-highlight";
const DEFAULT_HIGHLIGHT_MS = 2400;
const timers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

export function highlightOfficeFocusElement(
  element: HTMLElement | null | undefined,
  durationMs: number = DEFAULT_HIGHLIGHT_MS,
): void {
  if (!element) return;
  const previous = timers.get(element);
  if (previous) clearTimeout(previous);
  element.classList.remove(OFFICE_FOCUS_HIGHLIGHT_CLASS);
  // 强制重排以重启动画（同一元素连续定位时也能看到高亮反馈）
  void element.offsetWidth;
  element.classList.add(OFFICE_FOCUS_HIGHLIGHT_CLASS);
  const timer = setTimeout(() => {
    element.classList.remove(OFFICE_FOCUS_HIGHLIGHT_CLASS);
    timers.delete(element);
  }, durationMs);
  timers.set(element, timer);
}
