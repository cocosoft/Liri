/**
 * 独立浏览器窗口（Tauri）前端封装
 *
 * 方案：`.trae/specs/tauri-browser-panel.md`（M1–M4）。
 * 非 Tauri 环境全部降级为 `unsupported`（与 `lib/floatingWindow.ts` 同口径，便于 Web 预览与单测）。
 *
 * 本文件只负责「IPC 调用 + 纯函数」；UI 在 `components/views/BrowserPage.tsx`。
 */
import { isTauriRuntime } from "./tauriRuntime";

/** 独立浏览器窗口 label（与 Rust `BROWSER_WINDOW_LABEL` 一致） */
export const BROWSER_WINDOW_LABEL = "browser";

/** 地址栏初始值（留空：由用户输入；避免引入与基线冲突的示例站点字面量） */
export const BROWSER_DEFAULT_URL = "";

/** Rust 侧导航同步事件（地址栏回显） */
export const BROWSER_NAVIGATED_EVENT = "browser:navigated";

/** 正文读取上限（与 Rust `READ_MAX_CHARS` 一致；仅用于提示文案） */
export const BROWSER_READ_MAX_CHARS = 60_000;

/** 能力探测不可用时的统一返回值 */
export type BrowserUnsupported = "unsupported";

export interface PageContent {
  title: string;
  url: string;
  text: string;
  truncated: boolean;
}

/**
 * 地址栏输入归一化：缺协议补 `https://`；仅允许 http/https。
 * 与 Rust `normalize_browser_url` 同判据（双端各一份，返回 null 表示不可用）。
 */
export function normalizeBrowserInput(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  const withScheme = hasScheme ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * 「插入输入框」载荷：标题 + 来源 URL + 正文（截断时显式标注）。
 * 纯函数（无 Tauri 依赖），供单测与页面共用。
 */
export function buildComposerPayload(page: PageContent): string {
  const title = page.title.trim() || page.url;
  const body = page.text.trim();
  const truncatedNote = page.truncated
    ? `\n\n（正文已截断，仅保留前 ${BROWSER_READ_MAX_CHARS.toLocaleString()} 字符）`
    : "";
  return `> 来源：${title} (${page.url})\n\n${body}${truncatedNote}`;
}

async function invokeCommand<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T | BrowserUnsupported> {
  if (!isTauriRuntime()) return "unsupported";
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(command, args);
}

/** 打开（或聚焦）浏览器窗口，并导航到给定地址。 */
export async function openBrowserWindow(
  url: string,
): Promise<"ok" | BrowserUnsupported> {
  const result = await invokeCommand<void>("browser_open", { url });
  return result === "unsupported" ? "unsupported" : "ok";
}

/** 导航到给定地址。 */
export async function navigateBrowser(
  url: string,
): Promise<"ok" | BrowserUnsupported> {
  const result = await invokeCommand<void>("browser_navigate", { url });
  return result === "unsupported" ? "unsupported" : "ok";
}

export async function browserBack(): Promise<"ok" | BrowserUnsupported> {
  const result = await invokeCommand<void>("browser_back");
  return result === "unsupported" ? "unsupported" : "ok";
}

export async function browserForward(): Promise<"ok" | BrowserUnsupported> {
  const result = await invokeCommand<void>("browser_forward");
  return result === "unsupported" ? "unsupported" : "ok";
}

export async function browserReload(): Promise<"ok" | BrowserUnsupported> {
  const result = await invokeCommand<void>("browser_reload");
  return result === "unsupported" ? "unsupported" : "ok";
}

export async function closeBrowserWindow(): Promise<"ok" | BrowserUnsupported> {
  const result = await invokeCommand<void>("browser_close");
  return result === "unsupported" ? "unsupported" : "ok";
}

/** 当前地址（窗口未打开时抛错，由调用方展示）。 */
export async function getBrowserUrl(): Promise<string | null> {
  const result = await invokeCommand<string>("browser_get_url");
  return result === "unsupported" ? null : result;
}

/** 读取当前页面正文（窗口未打开/读取失败时抛错）。 */
export async function readBrowserPage(): Promise<PageContent | null> {
  const result = await invokeCommand<PageContent>("browser_read_page");
  return result === "unsupported" ? null : result;
}

/** 订阅导航事件（返回取消订阅函数）；非 Tauri 环境返回 no-op。 */
export async function listenBrowserNavigated(
  onNavigate: (url: string) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  const unlisten = await listen<string>(BROWSER_NAVIGATED_EVENT, (event) => {
    onNavigate(event.payload);
  });
  return unlisten;
}
