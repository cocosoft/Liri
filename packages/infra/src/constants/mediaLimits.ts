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

/**
 * Windows Microsoft Word COM 导出默认超时（240s）。
 * 实测复杂长文档导出约 80s；复用 LibreOffice 的 60s 会误判超时并遗留隐藏 WINWORD 进程。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const WORD_COM_DEFAULT_TIMEOUT_MS = 240_000;

/**
 * 2026-12-23（OFF-DSH-49）：自动视觉检查渲染超时（15s）。
 * 避免 Word COM 等回退路径挂起时长时间阻塞 doc_generate / office:edit / office:doc-pipeline。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const AUTO_VISUAL_CHECK_TIMEOUT_MS = 15_000;

/**
 * 2026-12-19（OFF-12）：PDF 页面渲染临时产物 TTL（24h）。
 * 成功渲染的页图保留供 image_analysis / 用户查看；超过 TTL 的旧目录在下一次渲染前机会式清理。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const PDF_RENDER_TEMP_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * 2026-12-19（OFF-21）：渲染页空白检测 —— 灰度亮度 ≥ 本值视为白底像素。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const RENDER_BLANK_PAGE_LUMA_THRESHOLD = 250;

/**
 * 2026-12-19（OFF-21）：渲染页空白判定 —— 非白像素占比 < 本值即视为空白/透明。
 * 复合到白底后采样（64×64 缩放），纯空白/全透明页占比为 0。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const RENDER_BLANK_PAGE_MAX_NONWHITE_RATIO = 0.001;

/**
 * 2026-12-19（OFF-21）：渲染结果 LRU 缓存最大条目数（仅缓存命中且临时页图仍存在时复用）。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const DOC_RENDER_RESULT_CACHE_MAX_ENTRIES = 6;

/**
 * 2026-12-19（OFF-21）：渲染并发上限（超出排队，避免多请求同时拉起 LibreOffice/渲染器）。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const DOC_RENDER_MAX_CONCURRENT = 2;

/**
 * 2026-12-19（OFF-21）：渲染排队等待超时（毫秒）；超时返回 RENDER_TIMEOUT 并移出队列。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const DOC_RENDER_QUEUE_WAIT_TIMEOUT_MS = 120_000;

/**
 * T-11 Phase B1（2026-12-18）：工具结果图片直连的独立预算。
 *
 * 图片不计入 D-14 字符预算（文本截断与图片字节是两把尺子），改由请求构建层
 * 统一配额：单图 ≤ 5MB（与 Anthropic 单图建议上限对齐）、单次请求最多 4 张、
 * 总字节 ≤ 8MB；超限 fail-closed（丢弃该图/后续图，回落文本 + Phase A 提示）。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const MAX_TOOL_RESULT_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * T-11 Phase B1：单次请求最多附带的工具结果图片数（跨工具消息累计）。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const MAX_TOOL_RESULT_IMAGES_PER_REQUEST = 4;

/**
 * T-11 Phase B1：单次请求工具结果图片总字节上限（跨工具消息累计）。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const MAX_TOOL_RESULT_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024;

/**
 * P1-3（2026-12-19，参考 DSH attachment 规范化）：视觉输入单边像素上限。
 * 超过时按比例降采样（小图不放大）；2048 与 DSH pi-ai 默认像素预算同口径。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const VISION_IMAGE_MAX_SIDE = 2048;

/**
 * 默认 Vision API 单图最大字节数（20MB）；核心 chat 投递策略与 media 输入路由共用。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const DEFAULT_MAX_VISION_BYTES = 20 * 1024 * 1024;

/**
 * P1-3：视觉输入总像素上限（2048×2048，与 DSH `DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET` 同口径）。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const VISION_IMAGE_MAX_PIXELS = 2048 * 2048;

/**
 * P1-3：视觉输入编码字节上限；超限时按质量阶梯重编码（有透明通道保留透明）。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const VISION_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/**
 * 视觉输入变体缓存（内存 LRU）：最多条目数与总字节上限（避免长期驻留大图）。
 * 同一路径+mtime+size+规范化参数的重复请求直接复用结果，不再重复 sharp 解码/编码。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const VISION_IMAGE_CACHE_MAX_ENTRIES = 32;

/**
 * 视觉输入变体缓存（内存 LRU）总字节上限（32MB）。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const VISION_IMAGE_CACHE_MAX_BYTES = 32 * 1024 * 1024;

/**
 * DeepSeek 视觉请求单边硬上限（与 DSH `REQUEST_IMAGE_MAX_DIMENSION` 同口径）。
 *
 * @kind A（产品判据常数，非 env 可覆盖）
 */
export const DEEPSEEK_IMAGE_MAX_SIDE = 4096;

/**
 * 字幕自动翻译结果缓存 TTL（毫秒，30 分钟）。
 *
 * @kind B
 */
export const SUBTITLE_CACHE_TTL_MS = 30 * 60 * 1000;
