/**
 * 聊天输入框「插入内容」桥（2026-12-06；2026-12-27 Issue #75 支持按 session 暂存）
 *
 * 场景：独立浏览器窗口的「插入输入框」、sidechat「引用到主对话」需要把正文送进
 * `ChatInput` 的本地草稿。跨页面/窗口直接拿 React state 不可行，这里用**显式登记**的
 * 单一桥：
 * - `ChatInput` 挂载/切换会话时登记插入函数（携带当前 sessionId），卸载/切换自动注销；
 * - 普通调用 {@link insertComposerText}：当前已挂载则立即插入；未挂载则全局暂存；
 * - 带目标 sessionId 的调用：仅当已挂载会话匹配时立即插入，否则按 sessionId 暂存，
 *   目标会话的 ChatInput 登记时消费，避免切会话窗口期写入旧会话草稿。
 *
 * 不依赖 Tauri，纯前端内存桥；不落盘。
 */
type ComposerInsertFn = (text: string) => void;

let insertFn: ComposerInsertFn | null = null;
let insertSessionId: string | null = null;
let pendingText: string | null = null;
const pendingBySession = new Map<string, string>();

function appendPending(
  existing: string | null | undefined,
  text: string
): string {
  return existing && existing.trim() ? `${existing}\n\n${text}` : text;
}

/** 注册插入函数；返回注销函数。挂载时若有暂存内容会立即消费。 */
export function registerComposerInsert(
  fn: ComposerInsertFn,
  sessionId?: string
): () => void {
  insertFn = fn;
  insertSessionId = sessionId ?? null;
  if (pendingText !== null) {
    const text = pendingText;
    pendingText = null;
    fn(text);
  }
  if (sessionId) {
    const queued = pendingBySession.get(sessionId);
    if (queued !== undefined) {
      pendingBySession.delete(sessionId);
      fn(queued);
    }
  }
  return () => {
    if (insertFn === fn) {
      insertFn = null;
      insertSessionId = null;
    }
  };
}

/**
 * 插入正文到聊天输入框。
 *
 * @param targetSessionId 目标会话；提供时仅匹配该会话的输入框（或暂存待其挂载）
 * @returns `true` 已直接插入；`false` 未挂载（已暂存，挂载后消费）
 */
export function insertComposerText(
  text: string,
  targetSessionId?: string
): boolean {
  if (targetSessionId) {
    if (insertFn && insertSessionId === targetSessionId) {
      insertFn(text);
      return true;
    }
    pendingBySession.set(
      targetSessionId,
      appendPending(pendingBySession.get(targetSessionId), text)
    );
    window.dispatchEvent(
      new CustomEvent("liri:insert-composer", {
        detail: { text, sessionId: targetSessionId },
      })
    );
    return false;
  }
  if (insertFn) {
    insertFn(text);
    return true;
  }
  pendingText = appendPending(pendingText, text);
  window.dispatchEvent(
    new CustomEvent("liri:insert-composer", { detail: { text } }),
  );
  return false;
}

/** 测试隔离：清空登记与暂存（避免用例间串扰）。 */
export function resetComposerBridge(): void {
  insertFn = null;
  insertSessionId = null;
  pendingText = null;
  pendingBySession.clear();
}
