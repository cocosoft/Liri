import { z } from 'zod';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:GrepTool:schemas');

/**
 * GrepTool 输出模式枚举
 */
export const GrepOutputModeSchema = z.enum([
  'content',
  'files_with_matches',
  'count',
]);
export type GrepOutputModeType = z.infer<typeof GrepOutputModeSchema>;

/**
 * GrepTool 输入模式
 */
export const GrepInputSchema = z.strictObject({
  pattern: z
    .string()
    .min(1, '搜索模式不能为空')
    .describe('用于匹配的正则表达式模式'),
  searchPath: z
    .string()
    .optional()
    .describe('搜索的根目录路径，默认为当前工作目录'),
  include: z.string().optional().describe('文件包含模式'),
  outputMode: GrepOutputModeSchema.optional().describe('输出模式'),
  contextBefore: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('匹配前显示的行数'),
  contextAfter: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('匹配后显示的行数'),
  contextAround: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('匹配前后显示的行数'),
  showLineNumbers: z.boolean().optional().describe('是否显示行号'),
  caseInsensitive: z.boolean().optional().describe('是否忽略大小写'),
  type: z.string().optional().describe('文件类型过滤器'),
  headLimit: z
    .number()
    .int()
    .min(
      1,
      'headLimit 必须为 ≥1 的整数（默认 200；结果过多会被截断，需要更多请调大该值）'
    )
    .optional()
    .describe('最大返回结果数'),
  offset: z.number().int().nonnegative().optional().describe('结果偏移量'),
  multiline: z.boolean().optional().describe('是否启用多行匹配'),
});

export type GrepInputType = z.infer<typeof GrepInputSchema>;

/**
 * GrepTool 输出模式
 */
export const GrepOutputSchema = z.object({
  matches: z.array(z.string()).describe('匹配结果列表'),
  matchCount: z.number().int().nonnegative().describe('匹配总数'),
  fileCount: z.number().int().nonnegative().describe('匹配文件数'),
  truncated: z.boolean().describe('是否被截断'),
  durationMs: z.number().int().nonnegative().describe('执行耗时（毫秒）'),
  invalidRegex: z.string().optional().describe('正则非法时的降级原因'),
  // #5（2026-09-24）：遍历规模（只观测，供统一出口的耗时构成分解读取；不参与任何判定）
  stats: z
    .object({
      entries: z.number().int().nonnegative().describe('遍历到的目录条目数'),
      files: z.number().int().nonnegative().describe('进入内容匹配的文件数'),
      // issue #2667：大文件跳过数进入模型可见 data
      skippedLargeFiles: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('因超过 16MiB 未扫描的文件数'),
    })
    .optional()
    .describe('遍历规模统计（仅异步搜索路径产出）'),
  // issue #2667：模型可见的警告（大文件未扫描等），避免静默漏搜
  warnings: z
    .array(z.string())
    .optional()
    .describe('本次搜索的完整性警告（如大文件未扫描）'),
  skippedLargeFiles: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('因超过 16MiB 未扫描的文件数'),
  skippedNote: z
    .string()
    .optional()
    .describe('大文件未扫描说明（模型结论不覆盖这些文件）'),
  skipped: z
    .boolean()
    .optional()
    .describe('是否因重复搜索被短路跳过（true 表示未执行真实搜索）'),
});

export type GrepOutputType = z.infer<typeof GrepOutputSchema>;

/**
 * U-03（2026-10-19）：**模型可见出参结构**（JSON Schema）。
 *
 * 与 `GrepOutputSchema`（zod 运行期校验）逐字段对齐；模型侧只需要"结果长什么样"，
 * 不引入 zod 依赖 ⇒ 手写等价 JSON Schema。改 zod 结构时**必须同步本对象**
 * （`toolOutputJsonSchema.test.ts` 对两者做键集一致性断言）。
 */
export const GrepOutputJsonSchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    matches: {
      type: 'array',
      items: { type: 'string' },
      description: '匹配结果列表（每项为一行可读文本）',
    },
    matchCount: { type: 'integer', minimum: 0, description: '匹配总数' },
    fileCount: { type: 'integer', minimum: 0, description: '匹配文件数' },
    truncated: { type: 'boolean', description: '是否被截断' },
    durationMs: {
      type: 'integer',
      minimum: 0,
      description: '执行耗时（毫秒）',
    },
    invalidRegex: {
      type: 'string',
      description: '正则非法时的降级原因（此时按字面量搜索）',
    },
    stats: {
      type: 'object',
      properties: {
        entries: { type: 'integer', minimum: 0, description: '遍历目录条目数' },
        files: {
          type: 'integer',
          minimum: 0,
          description: '进入内容匹配的文件数',
        },
        skippedLargeFiles: {
          type: 'integer',
          minimum: 0,
          description: '因超过 16MiB 未扫描的文件数',
        },
      },
      description: '遍历规模统计（仅异步搜索路径产出）',
    },
    warnings: {
      type: 'array',
      items: { type: 'string' },
      description: '本次搜索的完整性警告（如大文件未扫描）',
    },
    skippedLargeFiles: {
      type: 'integer',
      minimum: 0,
      description: '因超过 16MiB 未扫描的文件数',
    },
    skippedNote: {
      type: 'string',
      description: '大文件未扫描说明（模型结论不覆盖这些文件）',
    },
    skipped: {
      type: 'boolean',
      description: '是否因重复搜索被短路跳过（true 表示未执行真实搜索）',
    },
  },
  required: ['matches', 'matchCount', 'fileCount', 'truncated', 'durationMs'],
};

/** 允许参数清单（校验失败时回给模型的引导文本） */
const GREP_ALLOWED_PARAM_KEYS =
  'pattern, searchPath(兼容别名 path), include, outputMode, contextBefore, contextAfter, contextAround, showLineNumbers, caseInsensitive, type, headLimit, offset, multiline';

/**
 * F1（2026-09-04）：参数别名归一。
 * 模型常沿用其他工具习惯把搜索目录写成 path——入库前归一到 searchPath
 * （searchPath 显式存在时以 searchPath 为准），避免 strictObject 拒收引发失败-重试空转。
 */
function normalizeGrepInputAliases(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  const input = { ...(raw as Record<string, unknown>) };
  if (input.path !== undefined) {
    if (input.searchPath === undefined) {
      input.searchPath = input.path;
    }
    delete input.path;
  }
  return input;
}

/**
 * 验证 GrepTool 输入
 */
export function validateGrepInput(input: unknown): GrepInputType {
  const normalized = normalizeGrepInputAliases(input);
  const result = GrepInputSchema.safeParse(normalized);
  if (!result.success) {
    const hasUnknownKeys = result.error.issues.some(
      (issue) => issue.code === 'unrecognized_keys'
    );
    const errors = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    // F1：unrecognized 键附带允许参数清单，引导模型下次自纠而不是盲目重试
    const hint = hasUnknownKeys
      ? `；仅允许以下参数: ${GREP_ALLOWED_PARAM_KEYS}`
      : '';
    throw new AppError(
      `Grep输入验证失败: ${errors}${hint}`,
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      '1000'
    );
  }
  return result.data;
}
