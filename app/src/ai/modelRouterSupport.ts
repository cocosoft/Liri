/**
 * ModelRouter 顶层类型/配置/工具能力辅助（P3-3 #1824/#1826 自 modelRouter.ts 抽出）
 */
import { handleError } from '@openliri/infra/error/handleError';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring/logs/Logger';
import { LogThrottle } from '@openliri/infra/monitoring/logs/LogThrottle';
import { MS_PER_SECOND } from '@openliri/infra/constants';
import { ModelCapability } from './models/types.js';
import type { TaskType } from '@openliri/infra/utils/aiContract';
import { type PdcaIntent as PdcaPhase } from '@modules/tasks/phases';
const logger = getLogger('ai:model-router');
/**
 * P2-1（2026-11-04）：路由决策日志的按 key 限流。
 *
 * key = `taskType:source`；每 key 每秒最多一条，被压掉的条数在下一条以 `suppressed` 带出。
 * 只限流这条高频 info，warn/error 与慢路径埋点不受影响。
 */
export const routingLogThrottle = new LogThrottle({ windowMs: MS_PER_SECOND });
/**
 * P2-1（2026-11-04）：`ModelRouter.resolve: 路由决策` 的分级判据（纯函数）。
 *
 * **为什么降级**：真机窗口内 88 328 条中 **88 323 条**是 `source='configured'`（稳态命中）；
 * 而"命中了哪个模型"已由**请求快照**（`RequestSnapshotService`：model + routeKey）逐请求落盘
 * ⇒ 本行的信息增量只在"**回退**到了哪条来源 / 解析为空"。
 *
 * 回退与空结果全部保留 INFO（实测窗口仅 4 条 fallback / hardcoded），供 spec
 * `model-input-snapshot-events.md` 承诺的"命中/回退来源"可观测。
 */
export function shouldLogRoutingDecisionAtInfo(params: {
  source: string;
  result: string;
}): boolean {
  return params.source !== 'configured' || !params.result;
}
// ============================================================
// 任务类型枚举
// ============================================================
/**
 * 系统任务类型，与前端 TaskAssignment 严格同步
 *
 * 2026-12-10（S3 期 2）：类型定义已下沉 `@openliri/infra/utils/aiContract`，
 * 此处原样再导出（本地仍以同名类型使用）。
 */
export type { TaskType };
/** PDCA 阶段上下文（S3 ModelPhaseRouter）、意图族阶段（架构归一 B1-B6：单一真源 re-export） */
export type { PdcaPhase };
export interface PhaseContext {
  phase: PdcaPhase;
  confidence?: number; // 意图置信度 0~1，<0.7 时建议降级
}
/** 阶段 → TaskType 默认映射 */
export const DEFAULT_PHASE_TASK_MAP: Record<PdcaPhase, TaskType> = {
  plan: 'coding', // 规划阶段用推理强模型（用户可改为 reasoning 专用模型）
  do: 'quick', // 执行阶段用性价比模型
  check: 'chat', // 审查阶段用默认对话模型（结合 temperature 控制）
  act: 'chat', // 总结/反馈用默认模型
};
/** PDCA 阶段枚举（持久化 app_type = phase_<phase>） */
export const PHASE_KEYS: PdcaPhase[] = ['plan', 'do', 'check', 'act'];
/**
 * S3: 从用户消息内容推断 PDCA 阶段（关键词匹配，MVP 方案）
 * 增强方案可用 embedding 语义相似度替代关键词匹配
 */
export function detectPhase(content: string): PhaseContext | undefined {
  const text = content.slice(0, 500); // 仅分析前 500 字符
  // Plan: 分析、设计、规划、调研
  if (
    /分析|设计|规划|方案|架构|调研|评估|选型|比较|对比|review.*方案|设计.*模式/.test(
      text
    )
  ) {
    return { phase: 'plan', confidence: 0.75 };
  }
  // Do: 实现、写代码、修改、修复、开发
  if (
    /实现|写.*代码|开发|修改|修复|创建|新建|添加|删除|重构|迁移|升级|集成|配置/.test(
      text
    )
  ) {
    return { phase: 'do', confidence: 0.75 };
  }
  // Check: 检查、验证、测试、审查
  if (
    /检查|验证|测试|审查|review|排查|调试|debug|问题|报错|错误|bug|异常/.test(
      text
    )
  ) {
    return { phase: 'check', confidence: 0.75 };
  }
  // Act: 优化、改进、总结、调整
  if (
    /优化|改进|改善|总结|调整|整理|归纳|文档|readme|changelog|发布|部署/.test(
      text
    )
  ) {
    return { phase: 'act', confidence: 0.75 };
  }
  return undefined;
}
/** 所有任务类型列表 */
export const ALL_TASK_TYPES: TaskType[] = [
  'default',
  'chat',
  'coding',
  'translation',
  'quick',
  'agent',
  'scheduled',
  'summary',
  'local',
  'embedding',
  'image',
  'vision',
  'ocr',
  'text_to_video',
  'image_to_video',
  'video',
  'tts',
  'stt',
  'reranking',
  'knowledge_compile',
];
// ============================================================
// 配置接口
// ============================================================
/** 任务模型映射配置（与前端 TaskModelConfig 接口对齐） */
export interface TaskModelConfig {
  default?: string;
  chat?: string;
  coding?: string;
  translation?: string;
  quick?: string;
  agent?: string;
  scheduled?: string;
  summary?: string;
  local?: string;
  embedding?: string;
  image?: string;
  vision?: string;
  ocr?: string;
  text_to_video?: string;
  image_to_video?: string;
  video?: string;
  tts?: string;
  stt?: string;
  reranking?: string;
  knowledge_compile?: string;
  /**
   * P3 role 路由（2026-09-06，Teamwork）：编排角色 → 模型分工。
   * generator = 候选生成（多视角产出），verifier = 对抗批评/验证（宜用强档）。
   * 评审 J：generator 不宜弱于 medium tier（过弱全灭重跑成本更高），配置时留意。
   * 未配置（undefined）→ resolveRole 返回 ''，消费端回退现状路由（验收 #6）。
   */
  generator?: string;
  verifier?: string;
}
/**
 * 任务定义
 * 包含任务类型、显示标签、描述和图标，供前端渲染使用
 */
export interface TaskDefinition {
  type: TaskType;
  label: string;
  description: string;
  icon: string;
}
/**
 * 全量任务定义列表（同源事实来源）
 * 前后端共享此数据，前端 TaskAssignment 页面从 API 拉取
 */
export const TASK_DEFINITIONS: TaskDefinition[] = [
  {
    type: 'default',
    label: '默认',
    description: '未指定任务类型时的兜底模型，状态栏选择的模型即此值',
    icon: '⭐',
  },
  {
    type: 'chat',
    label: '对话',
    description: '日常对话、问题解答',
    icon: '💬',
  },
  {
    type: 'coding',
    label: '编程',
    description: '代码生成、调试、审查',
    icon: '💻',
  },
  {
    type: 'translation',
    label: '翻译',
    description: '多语言翻译、润色',
    icon: '🌐',
  },
  {
    type: 'quick',
    label: '快速',
    description: '简单问答、摘要（低成本）',
    icon: '⚡',
  },
  {
    type: 'agent',
    label: '代理',
    description: 'SubAgent / 自主代理任务',
    icon: '🤖',
  },
  { type: 'scheduled', label: '定时', description: '定时任务', icon: '⏰' },
  {
    type: 'summary',
    label: '摘要压缩',
    description: '上下文压缩 / 会话摘要（建议配置响应更快的模型）',
    icon: '🗜️',
  },
  {
    type: 'local',
    label: '本地',
    description: '本地模型（Ollama 等）',
    icon: '🖥️',
  },
  {
    type: 'embedding',
    label: '嵌入',
    description: '文本向量化（知识库）',
    icon: '📐',
  },
  {
    type: 'image',
    label: '生图',
    description: '图片生成（DALL-E / Stable Diffusion 等）',
    icon: '🖼️',
  },
  {
    type: 'vision',
    label: '识图',
    description: '图片识别/分析（GPT-4o / Gemini Vision 等）',
    icon: '👁️',
  },
  {
    type: 'ocr',
    label: 'OCR',
    description: '文字识别/提取（EasyOCR / PaddleOCR / GPT-4o Vision 等）',
    icon: '🔤',
  },
  {
    type: 'text_to_video',
    label: '文生视频',
    description: '文字生成视频（Sora / Kling / Wan T2V 等）',
    icon: '📝→🎬',
  },
  {
    type: 'image_to_video',
    label: '图生视频',
    description: '图片生成视频（Kling I2V / Runway / Wan I2V 等）',
    icon: '🖼️→🎬',
  },
  {
    type: 'video',
    label: '生视频',
    description: '视频生成（兼容旧配置，建议改用文生视频/图生视频）',
    icon: '🎬',
  },
  {
    type: 'tts',
    label: '语音合成',
    description: '文本转语音（ElevenLabs / OpenAI TTS 等）',
    icon: '🔊',
  },
  {
    type: 'stt',
    label: '语音识别',
    description: '语音转文字（Whisper / Deepgram 等）',
    icon: '🎙️',
  },
  {
    type: 'reranking',
    label: '重排序',
    description: '检索结果重排序（Cohere Rerank / BGE 等）',
    icon: '📊',
  },
  {
    type: 'knowledge_compile',
    label: '知识库编译',
    description: '知识库定时/手动编译（raw 文档 → many-to-many wiki 页面生成）',
    icon: '📚',
  },
];
/** ModelRouter 构造选项 */
export interface ModelRouterOptions {
  /** 默认模型 ID（各任务未配置时回退到此值） */
  defaultModel?: string;
}
/**
 * 任务→能力映射的兜底值（仅 CapabilityService 不可用时生效）。
 * 键名与 capabilities.default.yaml / types.ts CapabilityKey 标准集合一致
 * （能力类任务）；运行时映射优先来自 CapabilityService（DB task_capability_mappings）。
 * 用于启动自引导：从 DB 中查找具有对应能力的模型自动填充任务分工。
 */
export const DEFAULT_TASK_CAPABILITY: Partial<Record<TaskType, string[]>> = {
  embedding: ['embedding'],
  image: ['image_generation'],
  vision: ['vision'],
  text_to_video: ['text_to_video'],
  image_to_video: ['image_to_video'],
  video: ['video_generation'],
  tts: ['text_to_speech'],
  stt: ['speech_recognition'],
  reranking: ['reranking'],
};
/**
 * C1：**确实要用工具**的任务类型。
 *
 * `agent` = 长程/PDCA 步骤与子代理（`EXECUTOR_ROLE.taskType`），`coding` = 代码生成与调试。
 * 这两类任务若派给"不支持工具调用"的模型，只能空转（真机证据：Ollama qwen3.6-27b
 * 长程步骤返回 `does not support tools`，单轮被拖到 6 分钟）。
 */
export const TOOL_REQUIRED_TASK_TYPES: ReadonlySet<TaskType> =
  new Set<TaskType>(['agent', 'coding']);
/**
 * P0-3（2026-11-05）：**派发前**工具能力硬拦截（纯判据 + 可读错误）。
 *
 * 口径：任务声明需要工具能力（`agent` / `coding`），而目标模型**显式声明**的
 * capabilities 不含 `tool_use` / `function_calling` ⇒ 直接抛出配置错误，不再让
 * provider 回退成"无 tools"请求再超时（真机：Ollama 27B 单轮被拖到 6 分钟）。
 *
 * 边界：能力**未声明**（空/缺字段）⇒ 放行 —— 无法区分"不支持"与"没填"，
 * 拦截只会误伤（CS03）；此处与观察期告警版同一判据，仅动作从 warn 升级为 throw。
 */
export function enforceToolCapabilityGate(
  taskType: TaskType,
  modelId: string,
  capabilities: readonly string[] | undefined
): void {
  if (!modelId || !TOOL_REQUIRED_TASK_TYPES.has(taskType)) return;
  if (!capabilities?.length) return;
  if (
    capabilities.includes(ModelCapability.TOOL_USE) ||
    capabilities.includes(ModelCapability.FUNCTION_CALLING)
  ) {
    return;
  }
  throw new AppError(
    `任务 ${taskType} 需要工具调用能力，但目标模型 ${modelId} 的 capabilities 未声明 ` +
      `tool_use / function_calling（当前：${capabilities.join(', ')}）。` +
      '请在「模型管理 → 任务分工」改到支持工具调用的模型，或为该模型补登能力标签。',
    ErrorCategory.CONFIGURATION,
    ErrorSeverity.HIGH,
    'MODEL_TOOL_CAPABILITY_MISSING'
  );
}
/** 动态任务-能力映射缓存 */
let taskCapabilityMapping: Partial<Record<TaskType, string[]>> = {
  ...DEFAULT_TASK_CAPABILITY,
};
/** 从 CapabilityService 刷新任务-能力映射 */
export async function refreshTaskCapabilityMapping(): Promise<void> {
  try {
    const { getCapabilityService } =
      await import('./services/CapabilityService.js');
    const service = getCapabilityService();
    await service.init();
    const mappings = await service.getTaskMappings();
    const newMapping: Partial<Record<TaskType, string[]>> = {};
    for (const mapping of mappings) {
      // 将 requiredCapabilities 和 optionalCapabilities 合并
      const allCaps = [
        ...mapping.requiredCapabilities,
        ...mapping.optionalCapabilities,
      ];
      if (allCaps.length > 0) {
        newMapping[mapping.taskType as TaskType] = allCaps;
      }
    }
    // 合并默认值（配置中没有的使用默认值）
    taskCapabilityMapping = { ...DEFAULT_TASK_CAPABILITY, ...newMapping };
    logger.debug('ModelRouter: 任务-能力映射已从 CapabilityService 刷新', {
      mappings: Object.keys(taskCapabilityMapping),
    });
  } catch (err) {
    void handleError(err, {
      module: 'ai:model-router',
      action: 'refreshCapabilityMapping',
    });
    taskCapabilityMapping = { ...DEFAULT_TASK_CAPABILITY };
  }
}
/** 获取任务所需的能力列表 */
export function getTaskCapabilities(taskType: TaskType): string[] {
  return taskCapabilityMapping[taskType] || [];
}
/** 检查任务是否需要特定能力 */
export function isCapabilityTask(taskType: TaskType): boolean {
  return getTaskCapabilities(taskType).length > 0;
}
// ============================================================
// ModelRouter
// ============================================================
/**
 * 统一模型路由器
 *
 * 用法：
 * ```ts
 * const router = ModelRouter.getInstance();
 * await router.initFromDb();  // 启动时调用一次
 * const modelName = router.resolve('chat');
 * ```
 *
 * 数据源：DB ai_app_model_configs 表（数出同源）
 * resolve() 依赖内存缓存，initFromDb() 后可用。
 */
