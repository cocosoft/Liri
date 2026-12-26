import { z } from 'zod';

/**
 * ExitWorktreeTool 输入模式
 */
export const ExitWorktreeInputSchema = z.strictObject({
  slug: z.string().min(1).describe('要退出的 worktree 标识符'),
  remove: z
    .boolean()
    .optional()
    .describe('是否删除 worktree 目录，默认为 false'),
  handoff: z
    .boolean()
    .optional()
    .describe('先回灌工作树改动到主项目并切回主仓库（保留工作树）；默认 false'),
});

/**
 * ExitWorktreeTool 输出模式
 */
export const ExitWorktreeOutputSchema = z.object({
  success: z.boolean().describe('操作是否成功'),
  message: z.string().describe('操作结果消息'),
  previous_branch: z.string().optional().describe('退出前所在的分支名称'),
});

export type ExitWorktreeInput = z.infer<typeof ExitWorktreeInputSchema>;
export type ExitWorktreeOutput = z.infer<typeof ExitWorktreeOutputSchema>;

/**
 * U-03（2026-10-19）：`exit_worktree` 的**模型可见出参结构**（JSON Schema），
 * 与 `ExitWorktreeOutputSchema` 逐字段对齐（`previous_branch` 仅成功时出现）。
 */
export const ExitWorktreeOutputJsonSchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    success: { type: 'boolean', description: '操作是否成功' },
    message: { type: 'string', description: '操作结果消息' },
    previous_branch: { type: 'string', description: '退出前所在的分支名称' },
  },
  required: ['success', 'message'],
};

/**
 * 验证 ExitWorktreeTool 输入
 */
export function validateExitWorktreeInput(input: unknown) {
  const result = ExitWorktreeInputSchema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues.map(
      (i) => `${i.path.join('.')}: ${i.message}`
    );
    return {
      success: false as const,
      error: `ExitWorktreeTool 输入验证失败: ${issues.join('; ')}`,
    };
  }
  return { success: true as const, data: result.data };
}
