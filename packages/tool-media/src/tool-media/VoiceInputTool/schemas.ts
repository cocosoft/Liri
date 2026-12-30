import { z } from 'zod';

/**
 * VoiceInputTool 输入模式
 */
export const VoiceInputInputSchema = z.strictObject({
  action: z
    .enum([
      'start',
      'stop',
      'check',
      'transcribeFile',
      'partial',
      'wakeStatus',
      'wakeStart',
      'wakeStop',
    ])
    .describe(
      '操作类型：start 开始录音，stop 停止并识别，check 检查状态，transcribeFile 转写音频文件，partial 录音中获取实时字幕，wakeStatus/wakeStart/wakeStop 唤醒词监听管理'
    ),
  language: z.string().optional().describe('识别语言，默认为 zh-CN'),
  inputPath: z
    .string()
    .optional()
    .describe('待转写的音频文件绝对路径（transcribeFile 必填）'),
  segment: z
    .boolean()
    .optional()
    .describe('是否按静音切段（长音频建议开启，默认 true）'),
  wakeWords: z
    .array(z.string())
    .optional()
    .describe('唤醒词列表（wakeStart 可选；提供时更新并持久化）'),
});

/**
 * VoiceInputTool 输出模式
 *
 * 以 action 为判别字段的联合：成功输出必须携带 action，避免全 optional 弱契约。
 */
const VOICE_INPUT_OUTPUT_ACTIONS = [
  'start',
  'stop',
  'check',
  'transcribeFile',
  'partial',
  'wakeStatus',
  'wakeStart',
  'wakeStop',
] as const;

const voiceInputOutputFields = {
  recording: z.boolean().optional().describe('是否正在录音'),
  language: z.string().optional().describe('识别语言'),
  text: z.string().optional().describe('识别结果文本'),
  confidence: z.number().optional().describe('识别置信度'),
  duration: z.number().optional().describe('音频时长'),
  available: z
    .boolean()
    .optional()
    .describe('语音输入是否可用（录音与 STT 引擎均就绪）'),
  dependenciesAvailable: z
    .boolean()
    .optional()
    .describe('依赖是否可用（录音依赖与 STT 引擎）'),
  missing: z.array(z.string()).optional().describe('缺失的依赖列表'),
  // G8（2026-12-16）：以下字段均为 optional，保持既有 start/stop/check 出参兼容
  durationMs: z.number().optional().describe('音频时长（毫秒）'),
  provider: z
    .string()
    .optional()
    .describe('实际使用的 STT provider（排障 + 隐私追溯）'),
  segments: z
    .array(
      z.object({
        start: z.number(),
        end: z.number(),
        text: z.string(),
      })
    )
    .optional()
    .describe('分段识别结果（含起止时间，单位秒）'),
  partial: z
    .boolean()
    .optional()
    .describe('分段转写是否部分失败（issue #2533）'),
  failedSegments: z
    .array(
      z.object({
        start: z.number(),
        end: z.number(),
      })
    )
    .optional()
    .describe('识别失败的分段时间段（起止时间，单位秒）'),
  remediation: z
    .array(
      z.object({
        missing: z.string(),
        hint: z.string(),
        command: z.string().optional(),
      })
    )
    .optional()
    .describe('缺失项的补救动作'),
  providerMode: z
    .enum(['local', 'cloud'])
    .optional()
    .describe('当前 STT 识别模式（本地优先，云端需显式开启）'),
  // G14（2026-12-16）：流式实时字幕与唤醒词监听
  isFinal: z
    .boolean()
    .optional()
    .describe('识别结果是否为最终结果（partial 恒为 false）'),
  pending: z
    .boolean()
    .optional()
    .describe('实时字幕是否尚未产生可用文本（结果为空时为 true）'),
  listening: z.boolean().optional().describe('唤醒词监听是否运行中'),
  wakeWords: z.array(z.string()).optional().describe('当前生效的唤醒词列表'),
  truncated: z.boolean().optional().describe('录音是否因超过大小上限而被截断'),
};

const voiceInputOutputBase = z.object(voiceInputOutputFields);

export const VoiceInputOutputSchema = z.discriminatedUnion('action', [
  voiceInputOutputBase.extend({ action: z.literal('start') }),
  voiceInputOutputBase.extend({ action: z.literal('stop') }),
  voiceInputOutputBase.extend({ action: z.literal('check') }),
  voiceInputOutputBase.extend({ action: z.literal('transcribeFile') }),
  voiceInputOutputBase.extend({ action: z.literal('partial') }),
  voiceInputOutputBase.extend({ action: z.literal('wakeStatus') }),
  voiceInputOutputBase.extend({ action: z.literal('wakeStart') }),
  voiceInputOutputBase.extend({ action: z.literal('wakeStop') }),
]);

export type VoiceInputInput = z.infer<typeof VoiceInputInputSchema>;
export type VoiceInputOutput = z.infer<typeof VoiceInputOutputSchema>;

/** 模型可见出参 JSON Schema（与 VoiceInputOutputSchema 字段对齐，action 为判别必填） */
export const VOICE_INPUT_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: [...VOICE_INPUT_OUTPUT_ACTIONS],
      description: '输出判别字段（与输入 action 一致）',
    },
    recording: { type: 'boolean', description: '是否正在录音' },
    language: { type: 'string', description: '识别语言' },
    text: { type: 'string', description: '识别结果文本' },
    confidence: { type: 'number', description: '识别置信度' },
    duration: { type: 'number', description: '音频时长（秒）' },
    durationMs: { type: 'number', description: '音频时长（毫秒）' },
    provider: { type: 'string', description: '实际使用的 STT provider' },
    available: {
      type: 'boolean',
      description: '语音输入是否可用（录音与 STT 引擎均就绪）',
    },
    dependenciesAvailable: {
      type: 'boolean',
      description: '依赖是否可用（录音依赖与 STT 引擎）',
    },
    missing: {
      type: 'array',
      items: { type: 'string' },
      description: '缺失的依赖列表',
    },
    segments: {
      type: 'array',
      description: '分段识别结果（含起止时间，单位秒）',
      items: {
        type: 'object',
        properties: {
          start: { type: 'number' },
          end: { type: 'number' },
          text: { type: 'string' },
        },
      },
    },
    partial: {
      type: 'boolean',
      description: '分段转写是否部分失败',
    },
    failedSegments: {
      type: 'array',
      description: '识别失败的分段时间段（起止时间，单位秒）',
      items: {
        type: 'object',
        properties: {
          start: { type: 'number' },
          end: { type: 'number' },
        },
      },
    },
    remediation: {
      type: 'array',
      description: '缺失项的补救动作',
      items: {
        type: 'object',
        properties: {
          missing: { type: 'string' },
          hint: { type: 'string' },
          command: { type: 'string' },
        },
      },
    },
    providerMode: {
      type: 'string',
      description: '当前 STT 识别模式（local / cloud）',
    },
    isFinal: {
      type: 'boolean',
      description: '识别结果是否为最终结果（partial 恒为 false）',
    },
    pending: {
      type: 'boolean',
      description: '实时字幕是否尚未产生可用文本',
    },
    listening: {
      type: 'boolean',
      description: '唤醒词监听是否运行中',
    },
    wakeWords: {
      type: 'array',
      description: '当前生效的唤醒词列表',
      items: { type: 'string' },
    },
    truncated: {
      type: 'boolean',
      description: '录音是否因超过大小上限而被截断',
    },
  },
};

/**
 * 验证 VoiceInputTool 输入
 */
export function validateVoiceInputInput(input: unknown) {
  const result = VoiceInputInputSchema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues.map(
      (i) => `${i.path.join('.')}: ${i.message}`
    );
    return {
      success: false as const,
      error: `VoiceInputTool 输入验证失败: ${issues.join('; ')}`,
    };
  }
  return { success: true as const, data: result.data };
}
