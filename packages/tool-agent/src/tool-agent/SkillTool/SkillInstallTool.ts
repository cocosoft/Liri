// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * SkillInstallTool — skill_install（2026-12-15，P0）
 *
 * 让 Agent 以一等形式安装/更新用户技能：来源（Markdown 文本 / 本地路径 / URL / zip）
 * 经统一安装服务校验、写入 `~/.pyapp/skills/<name>/` 并热重载 registry + 注入。
 * 模型不再需要手写文件或查源码找重载入口。
 */

import {
  Tool,
  ToolInfo,
  ToolTag,
} from '@openliri/infra/utils/toolContract/Tool';
import {
  ToolResult,
  ToolExecutionStatus,
} from '@openliri/infra/utils/toolContract/ToolResult';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants/toolNameConstants';
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import type { SkillInstallInput } from '@modules/skills';

const logger = getLogger('tools:SkillTool:SkillInstallTool');

/** 模型可见出参结构（安装成功的结构化结果） */
export const SKILL_INSTALL_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    name: { type: 'string', description: '安装后的技能名（目录名）' },
    description: { type: 'string', description: '技能描述' },
    path: { type: 'string', description: '技能落盘目录' },
    enabled: { type: 'boolean', description: '当前是否已启用可见' },
    requiresApproval: {
      type: 'boolean',
      description: '是否因敏感权限被标记为待用户审批（.enabled=false）',
    },
    updated: { type: 'boolean', description: '是否覆盖更新了已有技能' },
    message: { type: 'string', description: '面向用户/模型的结果说明' },
  },
  required: [
    'name',
    'description',
    'path',
    'enabled',
    'requiresApproval',
    'updated',
    'message',
  ],
};

const SKILL_INSTALL_PARAMS: Tool['params'] = [
  {
    name: 'source',
    type: 'string',
    description:
      '安装来源（自动识别）：本地目录/文件/zip 路径、http(s) URL，或 SKILL.md 全文。也可分别用 path / url / content 传。',
    required: false,
  },
  {
    name: 'path',
    type: 'string',
    description: '本地来源路径：技能目录 / .md 文件 / .zip 压缩包',
    required: false,
  },
  {
    name: 'url',
    type: 'string',
    description: 'http(s) 链接：返回 SKILL.md 文本或 zip 压缩包',
    required: false,
  },
  {
    name: 'content',
    type: 'string',
    description: 'SKILL.md 原文（含 YAML frontmatter：name + description）',
    required: false,
  },
  {
    name: 'name',
    type: 'string',
    description: '技能名（可选；缺省取 frontmatter.name）',
    required: false,
  },
  {
    name: 'overwrite',
    type: 'boolean',
    description: '同名技能已存在时是否覆盖更新（默认 false）',
    required: false,
  },
];

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 归一化入参（`source` 自动识别为 path/url/content；歧义或缺失返回错误文案） */
function normalizeInstallArgs(
  input: Record<string, unknown>
): SkillInstallInput | string {
  const source = str(input.source);
  let path = str(input.path);
  let url = str(input.url);
  let content = str(input.content);

  if (source) {
    if (path || url || content) {
      return '请只提供 source 或 path/url/content 之一，不要重复提供来源';
    }
    if (/^https?:\/\//i.test(source)) {
      url = source;
    } else if (source.includes('\n')) {
      content = source;
    } else {
      path = source;
    }
  }
  if (!path && !url && !content) {
    return '缺少安装来源：请提供 source / path / url / content 之一';
  }
  if ([path, url, content].filter(Boolean).length > 1) {
    return '一次只能提供一个安装来源（path / url / content）';
  }

  const overwrite = input.overwrite === true || input.overwrite === 'true';
  const name = str(input.name);
  return {
    ...(name ? { name } : {}),
    ...(path ? { path } : {}),
    ...(url ? { url } : {}),
    ...(content ? { content } : {}),
    ...(overwrite ? { overwrite } : {}),
  };
}

/** SkillInstallTool 实现 */
export class SkillInstallTool implements Tool {
  readonly name: string = TOOL_NAME_CONSTANTS.skill_install;

  /** 写盘工具（lint:tool-risk 规则 3：非 BaseTool 显式声明风险） */
  readonly riskClass = 'write' as const;

  readonly description: string =
    '安装/更新用户技能：接受 SKILL.md 全文、本地目录/文件/zip 路径或 URL，校验后写入 ~/.pyapp/skills 并热重载，立即可被 skill(op="list"/"run") 使用。';

  readonly params = SKILL_INSTALL_PARAMS;

  readonly outputJsonSchema = SKILL_INSTALL_OUTPUT_JSON_SCHEMA;

  readonly searchHint?: string = 'install skill from path url or markdown';

  getInfo(): ToolInfo {
    return {
      name: this.name,
      description: this.description,
      params: this.params,
      aliases: undefined,
      searchTips: undefined,
      enabled: true,
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      idempotent: false,
      sideEffect: 'local',
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'block',
      tags: [ToolTag.AGENT],
      outputJsonSchema: this.outputJsonSchema,
    };
  }

  isEnabled(): boolean {
    return true;
  }

  isReadOnly(_input?: Record<string, unknown>): boolean {
    return false;
  }

  isDestructive(_input?: Record<string, unknown>): boolean {
    return false;
  }

  isConcurrencySafe(_input?: Record<string, unknown>): boolean {
    return false;
  }

  interruptBehavior(): 'cancel' | 'block' {
    return 'block';
  }

  private fail(error: string, data: unknown = null): ToolResult<unknown> {
    return {
      status: ToolExecutionStatus.FAILURE,
      toolName: this.name,
      data,
      error,
      failureKind: 'tool_error' as const,
    };
  }

  async execute(
    input: Record<string, unknown>,
    _context?: ToolUseContext
  ): Promise<ToolResult<unknown>> {
    const normalized = normalizeInstallArgs(input);
    if (typeof normalized === 'string') return this.fail(normalized);

    return getOTelTracing().wrap(
      {
        name: 'skill.install',
        attributes: {
          tool: this.name,
          'skills.name': normalized.name ?? '',
          'skills.source': normalized.path
            ? 'path'
            : normalized.url
              ? 'url'
              : 'content',
        },
      },
      async () => {
        try {
          const { installSkill } = await import('@modules/skills');
          const result = await installSkill(normalized);
          logger.info('skill_install', {
            name: result.name,
            updated: result.updated,
            requiresApproval: result.requiresApproval,
            enabled: result.enabled,
          });
          return {
            status: ToolExecutionStatus.SUCCESS,
            toolName: this.name,
            data: result,
          };
        } catch (err) {
          await handleError(err, {
            module: 'tools:SkillTool:SkillInstallTool',
            action: 'execute',
            context: { name: normalized.name },
          }).catch(() => {});
          return this.fail(err instanceof Error ? err.message : String(err));
        }
      }
    )();
  }
}
