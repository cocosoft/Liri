/**
 * API限制常量（**B 类：可调运行参数**）
 *
 * 定义 API 请求的服务端限制。默认值唯一来源为 `./defaults.ts`（`LIRI_*` 环境变量可覆盖）；
 * 本文件仅做具名导出，不重复写默认值。
 * 依赖方向：本文件 → `./defaults`（零依赖 leaf）⇒ 不成环。
 *
 * D-2（2026-10-18）：7 个零消费者 PDF / 媒体上限已删除（无任何读取点）；
 * 仅保留图片链路的真实消费面。
 */

import { getRuntimeDefaults } from './defaults';

/** B 类默认值快照（模块加载时读一次 env ⇒「启动前设置生效」） */
const B = getRuntimeDefaults();

// =============================================================================
// 图片限制
// =============================================================================

/**
 * 最大Base64编码图片大小（API强制限制）
 * API拒绝Base64字符串长度超过此值的图片
 * 注意：这是Base64长度，不是原始字节数。Base64增加约33%大小
 *
 * @kind B
 */
export const API_IMAGE_MAX_BASE64_SIZE = B.apiImageMaxBase64Size;

/**
 * 编码后不超过Base64限制的目标原始图片大小
 * Base64编码增加4/3大小，因此推导最大原始大小：
 * raw_size * 4/3 = base64_size → raw_size = base64_size * 3/4
 *
 * @kind B
 */
export const IMAGE_TARGET_RAW_SIZE = B.imageTargetRawSize;

/**
 * 客户端图片调整的最大尺寸
 * API内部将大于1568px的图片调整大小，但这是服务端处理不会导致错误
 * 客户端限制（2000px）略大以在有益时保留质量
 *
 * @kind B
 */
export const IMAGE_MAX_WIDTH = B.imageMaxWidth;
/** @kind B */
export const IMAGE_MAX_HEIGHT = B.imageMaxHeight;

// =============================================================================
// PDCA 列表摘要分页（2026-11-08：列表接口原为全量完整状态，真机 1538 条 / 1.19 MB）
// =============================================================================

/**
 * `POST /v1/pdca/list` 单页默认条数
 *
 * @kind B
 */
export const PDCA_LIST_DEFAULT_LIMIT = B.pdcaListDefaultLimit;

/**
 * `POST /v1/pdca/list` 单页上限（防单请求过大）
 *
 * @kind B
 */
export const PDCA_LIST_MAX_LIMIT = B.pdcaListMaxLimit;

// =============================================================================
// GitHub issue 轮询节奏（D1，2026-11-18）
// =============================================================================

/**
 * GitHub issue 轮询默认间隔（毫秒）。
 *
 * **固定协议常量**（`@kind A`）：属外部 API 的调用节奏下限，不提供 env 覆盖 ——
 * 误配成秒级会把配额打爆；确需调整走配置项 `autonomy.externalPollers.github.intervalMs`
 * （同样会被 {@link GITHUB_POLLER_MIN_INTERVAL_MS} 夹到下限）。
 */
export const GITHUB_POLLER_DEFAULT_INTERVAL_MS = 60_000;

/**
 * GitHub issue 轮询最小间隔（毫秒）：配置再小也按此值执行
 *
 * @kind A
 */
export const GITHUB_POLLER_MIN_INTERVAL_MS = 10_000;

/** 登录失败统计窗口（毫秒）。 @kind B */
export const LOGIN_ATTEMPT_WINDOW_MS = 5 * 60 * 1000;

/** 登录失败锁定窗口（毫秒）。 @kind B */
export const LOGIN_ATTEMPT_BLOCK_MS = 5 * 60 * 1000;

/** 登录会话 token 有效期（毫秒，24h）。 @kind B */
export const AUTH_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
