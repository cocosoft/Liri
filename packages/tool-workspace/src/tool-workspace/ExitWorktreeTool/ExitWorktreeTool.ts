import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * 退出Worktree工具
 * 用于退出worktree并返回原分支
 * 参考CC源码 cc_code/backend/tools/ExitWorktreeTool/ExitWorktreeTool.ts 实现
 */

import { BaseTool } from '@openliri/tool-base';
import {
  ToolResult,
  createToolResult,
} from '@openliri/infra/utils/toolContract/ToolResult';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import type { ToolCallProgress } from '@openliri/infra/utils/toolContract/Tool';
import {
  exitWorktree,
  handoffWorktree,
  isInsideGitRepo,
} from '@modules/workspaces';
import {
  ExitWorktreeOutputSchema,
  ExitWorktreeOutputJsonSchema,
} from './schemas';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:ExitWorktreeTool:ExitWorktreeTool');

/**
 * 退出Worktree输入
 */
export interface ExitWorktreeInput {
  /**
   * 要退出的worktree标识符
   */
  slug: string;

  /**
   * 是否强制移除（含未提交 / ignored 文件）；默认仅干净时移除
   */
  remove?: boolean;

  /**
   * Phase 1.6：handoff to Local——回灌改动到主项目并切回主仓库，保留工作树
   */
  handoff?: boolean;
}

/**
 * 退出Worktree输出
 */
export interface ExitWorktreeOutput {
  success: boolean;
  message: string;
  previous_branch?: string;
}

/**
 * 退出Worktree工具
 */
export class ExitWorktreeTool extends BaseTool<
  ExitWorktreeInput,
  ExitWorktreeOutput
> {
  /**
   * 工具名称
   */
  name = TOOL_NAME_CONSTANTS.exit_worktree;

  /**
   * 出参契约（P1-3 A 档；2026-09-29 **T6 批次 2 接线**）。
   *
   * 该 schema **早已存在却零消费者**。实测出口 `data` **全为同一骨架**
   * `{success, message, previous_branch?}`：成功分支 3 字段全给；
   * 3 个失败分支为 `{success:false, message}`（可选字段缺省，符合 schema）⇒ 接线。
   */
  outputSchema = ExitWorktreeOutputSchema;
  /** U-03（2026-10-19）：模型可见出参结构 */
  override outputJsonSchema = ExitWorktreeOutputJsonSchema;

  /**
   * 工具描述
   */
  description = '退出git worktree并返回原分支，可选删除worktree目录。';

  /**
   * 工具参数
   */
  params = [
    {
      name: 'slug',
      type: 'string',
      description: '要退出的worktree标识符',
      required: true,
    },
    {
      name: 'remove',
      type: 'boolean',
      description:
        '强制移除（含未提交 / ignored 文件，高危）；默认仅在干净时移除，脏工作树会被拒绝',
      required: false,
      default: false,
    },
    {
      name: 'handoff',
      type: 'boolean',
      description:
        '先回灌改动到主项目并切换回主仓库（保留工作树与分支）；与 remove 互斥',
      required: false,
      default: false,
    },
  ];

  override searchHint = 'exit git worktree and return to main branch';

  override maxResultSizeChars = 100_000;

  override shouldDefer = true;

  override isEnabled(context?: ToolUseContext): boolean {
    // issue #2048：优先使用当前会话 cwd，而非进程全局 cwd
    const ctx = context as
      | (ToolUseContext & { options?: { cwd?: string }; cwd?: string })
      | undefined;
    const cwd = ctx?.options?.cwd ?? ctx?.cwd ?? process.cwd();
    return isInsideGitRepo(cwd);
  }

  override isDestructive(): boolean {
    return true;
  }

  override isConcurrencySafe(): boolean {
    return false;
  }

  /**
   * 执行退出Worktree
   */
  async execute(
    input: ExitWorktreeInput,
    context: ToolUseContext,
    _onProgress?: ToolCallProgress
  ): Promise<ToolResult<ExitWorktreeOutput>> {
    const { slug, remove = false, handoff = false } = input;

    // 验证输入
    if (!slug || slug.trim().length === 0) {
      return createToolResult(
        {
          success: false,
          message: 'slug is required',
        },
        {
          newMessages: [
            {
              role: 'system',
              content: '错误: slug 是必需的',
            },
          ],
        }
      );
    }

    if (handoff && remove) {
      return createToolResult(
        {
          success: false,
          message: 'handoff 与 remove 互斥：handoff 会保留工作树',
        },
        {
          newMessages: [
            {
              role: 'system',
              content: 'handoff 与 remove 互斥：handoff 会保留工作树',
            },
          ],
        }
      );
    }

    try {
      // P1-2（2026-12-05）：与进入时同一 cwd（工具实际执行目录），避免操作错误仓库
      const result = handoff
        ? await handoffWorktree(slug, context.options?.cwd ?? process.cwd())
        : await exitWorktree(
            slug,
            remove,
            context.options?.cwd ?? process.cwd()
          );

      if (result.success) {
        const bindData = result.data as Record<string, unknown> | undefined;
        // Phase 1.2/1.6：退出/移交成功后把会话 cwd 切回主仓库（若可解析）。
        const targetPath = bindData?.main_repo_path as string | undefined;
        if (
          targetPath &&
          typeof context.updateSessionWorkspace === 'function'
        ) {
          const switched = await context.updateSessionWorkspace(targetPath);
          if (!switched) {
            return createToolResult(
              {
                success: false,
                message: `已创建/保留工作树，但切换会话工作目录到主仓库失败: ${targetPath}`,
              },
              {
                newMessages: [
                  {
                    role: 'system',
                    content: `切换会话工作目录到主仓库失败: ${targetPath}`,
                  },
                ],
              }
            );
          }
        }
        return createToolResult(
          {
            success: true,
            message:
              result.message ||
              (handoff ? 'Worktree handed off' : 'Worktree removed'),
            previous_branch: bindData?.previous_branch as string | undefined,
          },
          {
            newMessages: [
              {
                role: 'system',
                content:
                  result.message ||
                  (handoff ? 'Worktree handed off' : 'Worktree removed'),
              },
            ],
          }
        );
      }

      return createToolResult(
        { success: false, message: result.error || result.message || 'Failed' },
        {
          newMessages: [
            {
              role: 'system',
              content: result.error || result.message || 'Failed',
            },
          ],
        }
      );
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return createToolResult(
        {
          success: false,
          message: `Failed to exit worktree: ${errorMessage}`,
        },
        {
          newMessages: [
            {
              role: 'system',
              content: `退出worktree失败: ${errorMessage}`,
            },
          ],
        }
      );
    }
  }

  override userFacingName(): string {
    return '退出Worktree';
  }

  override getActivityDescription(
    input?: Partial<ExitWorktreeInput>
  ): string | null {
    if (input?.slug) {
      return `退出worktree ${input.slug}`;
    }
    return '退出worktree';
  }
}

/**
 * 创建退出Worktree工具实例
 */
export function createExitWorktreeTool(): ExitWorktreeTool {
  return new ExitWorktreeTool();
}
