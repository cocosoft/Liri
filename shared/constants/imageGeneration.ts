/**
 * 生图参数的**双端契约**（2026-12-06）
 *
 * 背景：媒体页（`client/.../BottomInputBar.tsx`）与对话工具（`image_generate`）共用同一条
 * 生成链路，但张数上限曾各写一份（UI 选项 1/2/4、工具校验 1–4），容易漂移。
 * 现统一在此声明：UI 只负责选择，工具只负责校验，两边引用同一组常量。
 *
 * 尺寸换算不放这里：宽高比 → 像素 size 的**唯一实现**在工具层
 * （`normalizeImageSize`），媒体页只把 `aspectRatio` 交给后端，不再自行换算。
 */

/** 生成张数下限 */
export const IMAGE_GENERATION_COUNT_MIN = 1;
/** 生成张数上限（模型/用户一次请求的最大张数） */
export const IMAGE_GENERATION_COUNT_MAX = 4;
/** 媒体页提供的张数快捷选项（对话路径仍允许 1–4 的任意值） */
export const IMAGE_GENERATION_COUNT_OPTIONS = [1, 2, 4] as const;
