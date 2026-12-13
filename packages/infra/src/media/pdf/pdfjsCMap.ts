// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * pdfjs 的 cMap / 字体数据基址（唯一来源）。
 *
 * pdfjs v5 的 `getFactoryUrlProp()` 要求基址**以 `/` 结尾**；而 node 侧的
 * `NodeBinaryDataFactory._fetch()` 把「基址 + 文件名」**当成路径字符串**交给 `fs.readFile`：
 *
 * - `file:///…/cmaps/` ⇒ fs 把整串当路径 ⇒ ENOENT ⇒ 字体翻译失败
 *   （日志 `loadFont - translateFont failed: … Unable to load CMap data at: file:///…`），
 *   表现为**中文缺字**（真机 116 页样本：1 处 loadFont 失败、总字符少 4 个）；
 * - Windows 反斜杠 `C:\…\cmaps\` ⇒ 被 `endsWith('/')` 判成「没有结尾斜杠」⇒ 直接抛
 *   `Invalid factory url`。
 *
 * ⇒ 统一输出「正斜杠 + 结尾 `/`」的**本机路径**：两项检查都通过，`fs.readFile` 也能读。
 */
export function resolvePdfjsCMapBaseUrl(cMapDir: string): string {
  return `${cMapDir.replace(/\\/g, '/').replace(/\/+$/, '')}/`;
}
