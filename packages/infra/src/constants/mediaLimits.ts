// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 媒体 / 文档解析的判据常数（D-2 允许位置：`constants/`）。
 *
 * 消费方：`packages/infra/src/media/pdf/PdfTextLayer.ts`。
 *
 * 为什么放这里而不是就地写 `const X_THRESHOLD = 5`：`lint:consts` 的 B 类判据
 * （`const X_(TIMEOUT|LIMIT|THRESHOLD|MS) = <数字>`）只允许在 `constants/` 与
 * `defaults.ts` 落裸字面量，其它位置新增即被棘轮阻断。
 */

/**
 * PDF `mode=auto` 的"文本层稀疏"判定阈值：**每 1 万 pt² 的字符数**。
 *
 * 口径：正常 A4 正文页约 2000 字符 / 50 个面积单位 ≈ 40；只有标题或图注的页通常 < 1。
 * 低于本阈值 ⇒ 文本层不足以代表页面内容，交由本地 OCR 处理（不外传）。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const PDF_SPARSE_TEXT_DENSITY_THRESHOLD = 5;

/**
 * T-11 Phase A（2026-12-18）：LibreOffice headless 转换超时（60s）。
 *
 * 超时杀进程并返回 `RENDER_TIMEOUT`；`document_render` 的 Office 渲染共用。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const DEFAULT_OFFICE_CONVERT_TIMEOUT_MS = 60_000;
