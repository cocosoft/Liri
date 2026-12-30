import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * 进入Worktree工具
 * 用于创建并切换到git worktree，为Agent创建隔离的工作区
 * 参考CC源码 cc_code/backend/tools/EnterWorktreeTool/EnterWorktreeTool.ts 实现
 */

import { BaseTool } from '@openliri/tool-base';
import {
  ToolResult,
  createToolResult,
} from '@openliri/infra/utils/toolContract/ToolResult';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import type { ToolCallProgress } from '@openliri/infra/utils/toolContract/Tool';
import {
  enterWorktree,
  isInsideGitRepo,
  isWorktreeEnvironmentTrusted,
  runWorktreeEnvironmentPhase,
} from '@modules/workspaces';
import {
  EnterWorktreeOutputSchema,
  EnterWorktreeOutputJsonSchema,
} from './schemas';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:EnterWorktreeTool:EnterWorktreeTool');

/**
 * 进入Worktree输入
 */
export interface EnterWorktreeInput {
  /**
   * Worktree标识符（用于创建worktree目录）
   */
  slug: string;

  /**
   * 基于的分支名称（可选，默认创建新分支）
   */
  branch?: string;
}

/**
 * 进入Worktree输出
 */
export interface EnterWorktreeOutput {
  success: boolean;
  message: string;
  worktree_path?: string;
  branch?: string;
  base_commit?: string;
  repository_root?: string;
}

/**
 * 进入Worktree工具
 */
export class EnterWorktreeTool extends BaseTool<
  EnterWorktreeInput,
  EnterWorktreeOutput
> {
  /**
   * 工具名称
   */
  name = TOOL_NAME_CONSTANTS.enter_worktree;

  /**
   * 出参契约（P1-3 A 档；2026-09-29 **T6 批次 2 接线**）。
   *
   * 该 schema **早已存在却零消费者**。实测出口 `data` **全为同一骨架**
   * `{success, message, worktree_path?, branch?}`：成功分支给全 4 字段；
   * 4 个失败分支为 `{success:false, message}`（两个可选字段缺省，符合 schema）⇒ 接线。
   */
  outputSchema = EnterWorktreeOutputSchema;
  /** U-03（2026-10-19）：模型可见出参结构 */
  override outputJsonSchema = EnterWorktreeOutputJsonSchema;

  /**
   * 工具描述
   */
  description =
    '创建并切换到git worktree，为Agent创建隔离的工作区，避免污染主工作区。';

  /**
   * 工具参数
   */
  params = [
    {
      name: 'slug',
      type: 'string',
      description: 'Worktree标识符（用于创建worktree目录）',
      required: true,
    },
    {
      name: 'branch',
      type: 'string',
      description: '基于的分支名称（可选，默认创建新分支）',
      required: false,
    },
  ];

  override searchHint = 'create git worktree for isolated workspace';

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
    return false;
  }

  override isConcurrencySafe(): boolean {
    return false;
  }

  /**
   * 验证worktree标识符
   */
  private validateWorktreeSlug(slug: string): boolean {
    // 只允许字母、数字、连字符和下划线
    return /^[a-zA-Z0-9_-]+$/.test(slug);
  }

  /**
   * 执行进入Worktree
   */
  async execute(
    input: EnterWorktreeInput,
    context: ToolUseContext,
    _onProgress?: ToolCallProgress
  ): Promise<ToolResult<EnterWorktreeOutput>> {
    const { slug, branch } = input;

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

    // 验证slug格式
    if (!this.validateWorktreeSlug(slug)) {
      return createToolResult(
        {
          success: false,
          message:
            'Invalid slug format. Only alphanumeric characters, hyphens, and underscores are allowed.',
        },
        {
          newMessages: [
            {
              role: 'system',
              content:
                '错误: slug 格式无效。只允许字母、数字、连字符和下划线。',
            },
          ],
        }
      );
    }

    try {
      // P1-2（2026-12-05）：worktree 必须创建在**工具实际执行 cwd** 的仓库里；
      // 此前恒用 process.cwd() ⇒ 多项目 / 安装版会操作错误仓库。
      const result = await enterWorktree(
        slug,
        branch,
        context.options?.cwd ?? process.cwd()
      );

      if (result.success) {
        const resultData = result.data as Record<string, unknown>;
        const worktreePath = resultData?.worktree_path as string;
        const branch = resultData?.branch as string;
        const baseCommit = resultData?.base_commit as string | undefined;
        const repositoryRoot = resultData?.repository_root as
          | string
          | undefined;
        // Phase 1.2：创建成功后切换当前会话工作目录（由执行链路注入回调）。
        if (typeof context.updateSessionWorkspace === 'function') {
          const switched = await context.updateSessionWorkspace(worktreePath);
          if (!switched) {
            const failedMessage = `Worktree 已创建在 ${worktreePath}，但切换会话工作目录失败`;
            return createToolResult(
              {
                success: false,
                message: failedMessage,
                worktree_path: worktreePath,
                branch,
                ...(baseCommit ? { base_commit: baseCommit } : {}),
                ...(repositoryRoot ? { repository_root: repositoryRoot } : {}),
              },
              {
                newMessages: [
                  {
                    role: 'system',
                    content: failedMessage,
                  },
                ],
              }
            );
          }
        }
        // Phase 1.4：受信工作区自动执行 setup 脚本；未受信/无配置跳过。
        const workspaceRoot = context.options?.cwd ?? process.cwd();
        const trusted = await isWorktreeEnvironmentTrusted(workspaceRoot);
        const setup = await runWorktreeEnvironmentPhase({
          workspaceRoot,
          worktreePath: worktreePath ?? '',
          phase: 'setup',
          trusted,
        });
        if (setup.ran && !setup.ok) {
          const detail = setup.timedOut
            ? 'setup 超时'
            : `setup 失败（exit=${setup.exitCode ?? 'error'}）`;
          const failedMessage = `Worktree 已创建在 ${worktreePath}，但环境 ${detail}`;
          return createToolResult(
            {
              success: false,
              message: failedMessage,
              worktree_path: worktreePath,
              branch,
              ...(baseCommit ? { base_commit: baseCommit } : {}),
              ...(repositoryRoot ? { repository_root: repositoryRoot } : {}),
            },
            {
              newMessages: [{ role: 'system', content: failedMessage }],
            }
          );
        }
        return createToolResult(
          {
            success: true,
            message: result.message || 'Worktree created',
            worktree_path: worktreePath,
            branch,
            ...(baseCommit ? { base_commit: baseCommit } : {}),
            ...(repositoryRoot ? { repository_root: repositoryRoot } : {}),
          },
          {
            newMessages: [
              {
                role: 'system',
                content: result.message || 'Worktree created',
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
          message: `Failed to create worktree: ${errorMessage}`,
        },
        {
          newMessages: [
            {
              role: 'system',
              content: `创建worktree失败: ${errorMessage}`,
            },
          ],
        }
      );
    }
  }

  override userFacingName(): string {
    return '进入Worktree';
  }

  override getActivityDescription(
    input?: Partial<EnterWorktreeInput>
  ): string | null {
    if (input?.slug) {
      return `创建worktree ${input.slug}`;
    }
    return '创建worktree';
  }
}

/**
 * 创建进入Worktree工具实例
 */
export function createEnterWorktreeTool(): EnterWorktreeTool {
  return new EnterWorktreeTool();
}
