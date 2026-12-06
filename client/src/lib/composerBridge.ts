/**
 * 聊天输入框「插入内容」桥（2026-12-06）
 *
 * 场景：独立浏览器窗口的「插入输入框」需要把正文送进 `ChatInput` 的本地草稿。
 * 跨页面/窗口直接拿 React state 不可行，这里用**显式登记**的单一桥：
 * - `ChatInput` 挂载时登记插入函数，卸载时注销；
 * - 浏览器页调用 {@link insertComposerText}：已挂载则立即插入；
 *   未挂载（用户在 `/browser`）则暂存，并派发 `liri:insert-composer` 事件（供外部集成），
 *   `ChatInput` 下次挂载时消费暂存内容。
 *
 * 不依赖 Tauri，纯前端内存桥；不落盘（正文只在用户显式插入时离开浏览器面板）。
 */
type ComposerInsertFn = (text: string) => void;

let insertFn: ComposerInsertFn | null = null;
let pendingText: string | null = null;

/** 注册插入函数；返回注销函数。挂载时若有暂存内容会立即消费。 */
export function registerComposerInsert(fn: ComposerInsertFn): () => void {
  insertFn = fn;
  if (pendingText !== null) {
    const text = pendingText;
    pendingText = null;
    fn(text);
  }
  return () => {
    if (insertFn === fn) insertFn = null;
  };
}

/**
 * 插入正文到聊天输入框。
 *
 * @returns `true` 已直接插入；`false` 输入框未挂载（已暂存，挂载后消费）
 */
export function insertComposerText(text: string): boolean {
  if (insertFn) {
    insertFn(text);
    return true;
  }
  pendingText = text;
  window.dispatchEvent(
    new CustomEvent("liri:insert-composer", { detail: { text } }),
  );
  return false;
}

/** 测试隔离：清空登记与暂存（避免用例间串扰）。 */
export function resetComposerBridge(): void {
  insertFn = null;
  pendingText = null;
}
