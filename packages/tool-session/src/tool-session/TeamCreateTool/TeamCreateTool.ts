import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * 团队创建工具
 * 用于创建多Agent swarm团队
 * 参考CC源码 cc_code/backend/tools/TeamCreateTool/TeamCreateTool.ts 实现
 */

import { BaseTool } from '@openliri/tool-base';
import {
  ToolResult,
  createToolResult,
} from '@openliri/infra/utils/toolContract/ToolResult';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import type { ToolCallProgress } from '@openliri/infra/utils/toolContract/Tool';
import { getTeammateManager } from '@modules/subagent/TeammateManager';
import { join } from 'path';
import { writeFileSync, existsSync, mkdirSync } from 'fs';
import { resolveDataSubDir } from '@openliri/infra/environment';
import { getRuntimeConfig } from '@openliri/infra/config';
import { sanitizeFileName } from '@openliri/service/services/file/fileNaming';

import { getLogger } from '@openliri/infra/monitoring';
import { TeamCreateOutputSchema, TeamCreateOutputJsonSchema } from './schemas';
const logger = getLogger('tools:TeamCreateTool:TeamCreateTool');

/**
 * 团队成员
 */
export interface TeamMember {
  name: string;
  agentType: string;
  model?: string;
  joinedAt: number;
}

/**
 * 团队文件
 */
export interface TeamFile {
  name: string;
  description?: string;
  createdAt: number;
  leadAgentId: string;
  leadSessionId: string;
  members: TeamMember[];
  /** 与团队任务板绑定的 teamId（`kanban` 卡片的 `teamId` 即本值，删除团队时按其清理） */
  taskBoardTeamId: string;
}

/**
 * 团队创建输入
 */
export interface TeamCreateInput {
  /**
   * 团队名称
   */
  team_name: string;

  /**
   * 团队描述/用途
   */
  description?: string;

  /**
   * 团队负责人类型/角色
   */
  agent_type?: string;
}

/**
 * 团队创建输出
 */
export interface TeamCreateOutput {
  team_name: string;
  team_file_path: string;
  lead_agent_id: string;
  /** 团队任务板绑定 id（传给 `kanban` 的 `teamId`） */
  task_board_team_id: string;
}

/**
 * 团队创建工具
 */
export class TeamCreateTool extends BaseTool<
  TeamCreateInput,
  TeamCreateOutput
> {
  /**
   * 工具名称
   */
  // D-04（2026-10-03）：PascalCase → snake_case（与 D-37 同口径；详见 spec `team-tool-name-snake-case.md`）
  name = TOOL_NAME_CONSTANTS.team_create;

  /**
   * 出参契约（P1-3 A 档；2026-09-29 **T6 批次 4a 接线**）。
   *
   * 该 schema **早已存在却零消费者**。实测**三处出口**（1 成功 + 2 失败）的 `data` 全是**同一 3 键结构**
   * `{team_name, team_file_path, lead_agent_id}`（失败分支用 `''` 占位；且这些分支**未在 ToolResult 层标
   * `success: false`** ⇒ 会被校验）⇒ 与 schema 的 3 个必填字段**完全相符** ⇒ 接线。
   */
  outputSchema = TeamCreateOutputSchema;
  /** U-03（2026-10-19）：模型可见出参结构 */
  override outputJsonSchema = TeamCreateOutputJsonSchema;

  /**
   * 工具描述
   */
  description =
    '创建一个新的多Agent swarm团队，用于协调多个Agent协作完成任务。';

  /**
   * 工具参数
   */
  params = [
    {
      name: 'team_name',
      type: 'string',
      description: '团队名称',
      required: true,
    },
    {
      name: 'description',
      type: 'string',
      description: '团队描述/用途',
      required: false,
    },
    {
      name: 'agent_type',
      type: 'string',
      description: '团队负责人类型/角色（例如：researcher, test-runner）',
      required: false,
    },
  ];

  override searchHint = 'create a multi-agent swarm team';

  override maxResultSizeChars = 100_000;

  override shouldDefer = true;

  private teamDir: string;

  constructor() {
    super();
    this.teamDir = resolveDataSubDir('teams');
    this.ensureTeamDir();
  }

  private ensureTeamDir(): void {
    if (!existsSync(this.teamDir)) {
      mkdirSync(this.teamDir, { recursive: true });
    }
  }

  override isEnabled(): boolean {
    return getRuntimeConfig<string>('tools.teammateEnabled') !== 'false'; // 默认启用
  }

  override isDestructive(): boolean {
    return false;
  }

  override isConcurrencySafe(): boolean {
    return false;
  }

  /**
   * 生成团队文件路径
   */
  private getTeamFilePath(teamName: string): string {
    return join(this.teamDir, `${teamName}.json`);
  }

  /**
   * 生成唯一的团队名称
   *
   * 对 providedName 调用 sanitizeFileName 清理非法字符（含全角符号），
   * 确保后续构造的文件路径安全。
   */
  private generateUniqueTeamName(providedName: string): string {
    const safeName = sanitizeFileName(providedName);
    const filePath = this.getTeamFilePath(safeName);
    if (!existsSync(filePath)) {
      return safeName;
    }

    // 如果名称已存在，添加时间戳
    return `${safeName}_${Date.now()}`;
  }

  /**
   * 格式化Agent ID
   */
  private formatAgentId(name: string, teamName: string): string {
    return `${name}@${teamName}`;
  }

  /**
   * 执行团队创建
   */
  async execute(
    input: TeamCreateInput,
    _context: ToolUseContext,
    _onProgress?: ToolCallProgress
  ): Promise<ToolResult<TeamCreateOutput>> {
    const { team_name, description, agent_type } = input;

    // 验证输入
    if (!team_name || team_name.trim().length === 0) {
      return createToolResult(
        {
          team_name: '',
          team_file_path: '',
          lead_agent_id: '',
          task_board_team_id: '',
        },
        {
          newMessages: [
            {
              role: 'system',
              content: '错误: team_name 是必需的',
            },
          ],
        }
      );
    }

    // 生成唯一的团队名称
    const finalTeamName = this.generateUniqueTeamName(team_name);

    // 生成团队负责人ID
    const leadAgentId = this.formatAgentId('team-lead', finalTeamName);
    const leadAgentType = agent_type || 'team-lead';

    // 创建团队文件路径
    const teamFilePath = this.getTeamFilePath(finalTeamName);

    // 创建团队文件
    const teamFile: TeamFile = {
      name: finalTeamName,
      description,
      createdAt: Date.now(),
      leadAgentId,
      leadSessionId: `session_${Date.now()}`,
      members: [
        {
          name: 'team-lead',
          agentType: leadAgentType,
          joinedAt: Date.now(),
        },
      ],
      taskBoardTeamId: finalTeamName,
    };

    try {
      // 写入团队文件
      writeFileSync(teamFilePath, JSON.stringify(teamFile, null, 2));

      // 初始化 teammate manager
      const manager = getTeammateManager();

      return createToolResult(
        {
          team_name: finalTeamName,
          team_file_path: teamFilePath,
          lead_agent_id: leadAgentId,
          task_board_team_id: finalTeamName,
        },
        {
          newMessages: [
            {
              role: 'system',
              content: `团队 "${finalTeamName}" 创建成功。负责人ID: ${leadAgentId}`,
            },
          ],
        }
      );
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return createToolResult(
        {
          team_name: '',
          team_file_path: '',
          lead_agent_id: '',
          task_board_team_id: '',
        },
        {
          newMessages: [
            {
              role: 'system',
              content: `创建团队失败: ${errorMessage}`,
            },
          ],
        }
      );
    }
  }

  override toAutoClassifierInput(input: TeamCreateInput): string {
    return input.team_name;
  }

  override userFacingName(): string {
    return '创建团队';
  }

  override getActivityDescription(
    input?: Partial<TeamCreateInput>
  ): string | null {
    if (input?.team_name) {
      return `创建团队 ${input.team_name}`;
    }
    return '创建团队';
  }
}

/**
 * 创建团队创建工具实例
 */
export function createTeamCreateTool(): TeamCreateTool {
  return new TeamCreateTool();
}
