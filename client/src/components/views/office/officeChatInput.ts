/**
 * 向办公 AI 输入框填入提示词并聚焦。
 *
 * 输入框是 React 受控组件（value + onChange），直接赋值 `el.value` 会被 React 的
 * value tracker 判定为"未变化"而丢失 onChange ⇒ 必须调用原生 setter 绕过 tracker，
 * 再派发 input 事件让 React 同步 state。
 */
export function fillOfficeChatInput(prompt: string): void {
  const input = document.querySelector<
    HTMLInputElement | HTMLTextAreaElement
  >("[data-office-chat-input]");
  if (!input) return;

  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(input, prompt);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.focus();
}
