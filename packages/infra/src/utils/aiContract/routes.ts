/**
 * 模型路由键与任务类型契约（infra 层，2026-12-10，S3 期 2 前置）
 *
 * 从 `app/src/ai/router/routes.ts` 与 `app/src/ai/modelRouter.ts` **下沉**（纯类型/常量，
 * 零运行时依赖）：`packages/*` 需要同一份 RouteKey / TaskType 契约来调用注入的路由端口，
 * 而不 import app/src（R00-001 / package-independence）。app 侧原文件原样再导出。
 */

/** 系统任务类型，与前端 TaskAssignment 严格同步 */
export type TaskType =
  | 'default' // 兜底默认模型（状态栏选择的模型即此值）
  | 'chat' // 日常对话、问题解答
  | 'coding' // 代码生成、调试、审查
  | 'translation' // 多语言翻译、润色
  | 'quick' // 简单问答、摘要（低成本）
  | 'agent' // SubAgent / 自主代理任务
  | 'scheduled' // 定时任务
  | 'summary' // 上下文压缩/摘要（建议配置响应更快的模型）
  | 'local' // 本地模型（Ollama 等）
  | 'embedding' // 文本向量化（知识库）
  | 'image' // 图片生成（DALL-E / Stable Diffusion 等）
  | 'vision' // 图片识别/分析（GPT-4o / Gemini Vision 等）
  | 'ocr' // 文字识别/提取（EasyOCR / PaddleOCR / GPT-4o Vision 等）
  | 'text_to_video' // 文生视频（Sora / Kling T2V 等）
  | 'image_to_video' // 图生视频（Kling I2V / Runway 等）
  | 'video' // 视频生成（兼容旧配置，优先用 text_to_video / image_to_video）
  | 'tts' // 语音合成（ElevenLabs / OpenAI TTS 等）
  | 'stt' // 语音识别（Whisper / Deepgram 等）
  | 'reranking' // 重排序（Cohere Rerank / BGE 等）
  | 'knowledge_compile'; // 知识库编译（raw 文档 → many-to-many wiki 页面）

/**
 * RouteKey — 统一路由键枚举
 *
 * SmartRouter 对外暴露的单一入口，替代各处散落的 taskType 字符串。
 * 每个 RouteKey 映射到 ModelRouter 中的一个 TaskType。
 */
export const RouteKey = {
  CHAT: 'chat',
  EMBEDDING: 'embedding',
  IMAGE_GENERATE: 'image',
  IMAGE_ANALYZE: 'vision',
  IMAGE_OCR: 'ocr',
  VIDEO_GENERATE: 'video',
  TEXT_TO_VIDEO: 'text_to_video',
  IMAGE_TO_VIDEO: 'image_to_video',
  TTS: 'tts',
  STT: 'stt',
  RERANKING: 'reranking',
  AGENT: 'agent',
  SCHEDULED: 'scheduled',
  /** 上下文压缩 / 会话摘要（独立模型路由，避免慢模型拖垮 Tier3） */
  SUMMARY: 'summary',
  TRANSLATION: 'translation',
  CODING: 'coding',
  /** Goal-based Loop 执行器 */
  GOAL_EXECUTOR: 'goal_executor',
  /** Goal-based Loop 审查器 */
  GOAL_REVIEWER: 'goal_reviewer',
} as const;

export type RouteKey = (typeof RouteKey)[keyof typeof RouteKey];

/** RouteKey → TaskType 映射（用于 SmartRouter 回退到 ModelRouter） */
export const ROUTE_TO_TASK: Record<RouteKey, TaskType> = {
  [RouteKey.CHAT]: 'chat',
  [RouteKey.EMBEDDING]: 'embedding',
  [RouteKey.IMAGE_GENERATE]: 'image',
  [RouteKey.IMAGE_ANALYZE]: 'vision',
  [RouteKey.IMAGE_OCR]: 'ocr',
  [RouteKey.VIDEO_GENERATE]: 'video',
  [RouteKey.TEXT_TO_VIDEO]: 'text_to_video',
  [RouteKey.IMAGE_TO_VIDEO]: 'image_to_video',
  [RouteKey.TTS]: 'tts',
  [RouteKey.STT]: 'stt',
  [RouteKey.RERANKING]: 'reranking',
  [RouteKey.AGENT]: 'agent',
  [RouteKey.SCHEDULED]: 'scheduled',
  [RouteKey.SUMMARY]: 'summary',
  [RouteKey.TRANSLATION]: 'translation',
  [RouteKey.CODING]: 'coding',
  [RouteKey.GOAL_EXECUTOR]: 'agent',
  [RouteKey.GOAL_REVIEWER]: 'agent',
};

/** 需要 LLM Judge 分级的 RouteKey（chat 类） */
export const JUDGE_ROUTES: RouteKey[] = [
  RouteKey.CHAT,
  RouteKey.CODING,
  RouteKey.TRANSLATION,
  RouteKey.AGENT,
  RouteKey.SCHEDULED,
  RouteKey.GOAL_EXECUTOR,
  RouteKey.GOAL_REVIEWER,
];

/** 按能力路由的 RouteKey（不需要 Judge，直接按 task 分工取模型） */
export const CAPABILITY_ROUTES: RouteKey[] = [
  RouteKey.IMAGE_GENERATE,
  RouteKey.IMAGE_ANALYZE,
  RouteKey.IMAGE_OCR,
  RouteKey.VIDEO_GENERATE,
  RouteKey.TEXT_TO_VIDEO,
  RouteKey.IMAGE_TO_VIDEO,
  RouteKey.TTS,
  RouteKey.STT,
  RouteKey.EMBEDDING,
  RouteKey.RERANKING,
];
