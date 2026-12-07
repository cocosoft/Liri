// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * SkillViewTool — skill_view（T9'，2026-08-30，对齐 hermes-agent 渐进式披露 tier 2-3）
 *
 * 按技能名加载完整内容：优先读 SKILL.md 原文（用户/第三方技能，含 frontmatter），
 * 回退调用 prompt 型技能的 getPromptForCommand() 生成提示词。供模型在需要时
 * 按需加载，避免全部技能正文常驻上下文（渐进式披露）。
 */

import { readFile } from 'fs/promises';
import { join } from 'path';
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
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { loadSkillRegistry } from './skillRegistryAccess';
import { skillUsageTracker } from '@modules/skills';

const logger = getLogger('tools:SkillTool:SkillViewTool');

/**
 * 2026-12-05（真机 `sess-goal-start-*`）：技能不存在时把**可用技能名**直接写进错误，
 * 让模型一次即可自纠 —— 此前只有「可用 skills_list 查看」提示，实测模型失败后
 * 都追加一次 `skill op=list` 再重试（多一轮往返）。
 *
 * 列表上限 20 个，避免超长技能目录撑爆错误文案；为空则回退到 skills_list 指引。
 */
export function buildSkillNotFoundMessage(
  name: string,
  availableNames: readonly string[]
): string {
  const names = availableNames
    .filter((n): n is string => typeof n === 'string' && n.length > 0)
    .slice(0, 20);
  const hint =
    names.length > 0
      ? `可用技能：${names.join('、')}`
      : '可用 skills_list 查看可用技能';
  return `Skill '${name}' not found（${hint}）`;
}

/**
 * P0-1（2026-09-02，对标 hermes skill_view 去重）：同一会话内同一技能内容未变化时，
 * 返回 status:"unchanged" stub——根治"模型反复 skill_view 加载同一技能"（实测曾
 * skill_view(zhihu) 连续 8 次，上下文膨胀 + 触发循环检测）。映射：sessionId → 技能名 → 内容 hash。
 */
const VIEW_CACHE = new Map<string, Map<string, number>>();

/** 简单内容 hash（djb2）——避免引入依赖 */
function hashCode(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  }
  return h >>> 0;
}

/**
 * SkillViewTool参数定义
 */
const SKILL_VIEW_PARAMS: Tool['params'] = [
  {
    name: 'name',
    type: 'string',
    description:
      '技能名称（使用 skills_list 查看可用技能）。参数名 name 或 skillName 均可。',
    required: true,
  },
];

/**
 * U-03（2026-10-19）：`skill_view` 的**模型可见出参结构**（JSON Schema）。
 *
 * 三个成功分支：`SKILL.md` 原文 / `prompt` 生成的提示词 / `unchanged` 去重提示
 * （`source` 即分支标识，`status`/`message` 仅去重分支出现）。
 */
export const SKILL_VIEW_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    name: { type: 'string', description: '技能名称' },
    source: {
      type: 'string',
      enum: ['SKILL.md', 'prompt', 'unchanged'],
      description: '内容来源：技能文件原文 / 生成的提示词 / 去重占位',
    },
    content: {
      type: 'string',
      description: '技能内容（unchanged 分支为空串）',
    },
    status: {
      type: 'string',
      enum: ['unchanged'],
      description: '去重标记（仅 unchanged 分支）',
    },
    message: {
      type: 'string',
      description: '去重提示：请直接按技能指引执行（仅 unchanged 分支）',
    },
  },
  required: ['name', 'source', 'content'],
};

/**
 * SkillViewTool实现
 */
export class SkillViewTool implements Tool {
  /** 工具名称 */
  readonly name: string = 'skill_view';

  /** PR-0：非 `BaseTool`（无 `getRiskClass()`）⇒ 显式声明风险（lint:tool-risk 规则 3） */
  readonly riskClass = 'read' as const;

  /** 工具描述 */
  readonly description: string =
    '按名称加载技能的完整内容。使用 skills_list 查看可用技能。';

  /** 工具参数 */
  readonly params = SKILL_VIEW_PARAMS;

  /** U-03（2026-10-19）：模型可见出参结构（三分支 + unchanged 去重字段） */
  readonly outputJsonSchema = SKILL_VIEW_OUTPUT_JSON_SCHEMA;

  /** 搜索提示 */
  readonly searchHint?: string = 'view skill content';

  /**
   * 获取工具信息
   */
  getInfo(): ToolInfo {
    return {
      name: this.name,
      description: this.description,
      params: this.params,
      aliases: undefined,
      searchTips: undefined,
      enabled: true,
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      // U-03（2026-10-19）：显式效果声明 —— 只读查看技能内容 ⇒ 幂等、无副作用
      idempotent: true,
      sideEffect: 'none',
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'block',
      tags: [ToolTag.AGENT],
      outputJsonSchema: this.outputJsonSchema,
    };
  }

  /**
   * 检查工具是否启用
   */
  isEnabled(): boolean {
    return true;
  }

  /**
   * 只读工具
   */
  isReadOnly(_input?: Record<string, unknown>): boolean {
    return true;
  }

  /**
   * 非破坏性
   */
  isDestructive(_input?: Record<string, unknown>): boolean {
    return false;
  }

  /**
   * 并发安全
   */
  isConcurrencySafe(_input?: Record<string, unknown>): boolean {
    return true;
  }

  /**
   * 中断行为
   */
  interruptBehavior(): 'cancel' | 'block' {
    return 'block';
  }

  /**
   * 加载技能完整内容
   */
  async execute(
    input: Record<string, unknown>,
    _context?: ToolUseContext
  ): Promise<ToolResult<unknown>> {
    // 2026-09-01：参数名容错——模型常以 skillName 传参（deepseek 实测反复
    // skill_view 传 skillName 致连续无效回合熔断 circuit_breaker），兼容 name/skillName。
    const name =
      (typeof input.name === 'string' ? input.name.trim() : '') ||
      (typeof input.skillName === 'string' ? input.skillName.trim() : '');
    if (!name) {
      return {
        status: ToolExecutionStatus.FAILURE,
        toolName: this.name,
        data: null,
        error: 'skill_view 需要 name 参数（可用 skills_list 查看可用技能名）',
        // §8（2026-12-01）：缺参属调用方输入错误
        failureKind: 'tool_error' as const,
      };
    }

    return getOTelTracing().wrap(
      {
        name: 'skill.view',
        attributes: { tool: this.name, 'skills.name': name },
      },
      async () => {
        try {
          // 与 skills_list 同源：首次调用必须等待 registry 异步就绪。
          const registry = await loadSkillRegistry();
          const skill = registry?.get(name, { includeDisabled: false });
          if (!skill) {
            logger.warn('skill_view 未找到技能', { skillName: name });
            const availableNames =
              registry?.getAll({ includeDisabled: false }).map((s) => s.name) ??
              [];
            return {
              status: ToolExecutionStatus.FAILURE,
              toolName: this.name,
              data: null,
              error: buildSkillNotFoundMessage(name, availableNames),
              // §8（2026-12-01）：技能不存在属事实性归因（历史 17 条空归因）
              failureKind: 'not_found' as const,
            };
          }

          // 优先读 SKILL.md 原文（用户/第三方技能，含 frontmatter 与完整说明）
          if (skill.skillRoot) {
            try {
              const md = await readFile(
                join(skill.skillRoot, 'SKILL.md'),
                'utf-8'
              );
              // P0-1：同会话同技能内容未变化 → unchanged stub（根治反复加载）
              const unchanged = this.checkUnchanged(
                _context?.sessionId,
                name,
                md
              );
              if (unchanged) return unchanged;
              // P2-2：技能使用遥测——实际加载成功才计数（unchanged 不计）
              void skillUsageTracker.bumpView(name);
              logger.info('skill_view 返回 SKILL.md', {
                skillName: name,
                chars: md.length,
              });
              return {
                status: ToolExecutionStatus.SUCCESS,
                toolName: this.name,
                data: { name, source: 'SKILL.md', content: md },
              };
            } catch {
              // SKILL.md 不可读 → 回退 prompt 生成
            }
          }

          // 回退：prompt 型技能生成提示词
          if (skill.impl.kind === 'prompt') {
            // 契约参数是字符串（commands/types/index.ts）：传对象会让 `${args || …}`
            // 渲染成 [object Object]，且 `args.trim()` 直接抛 "args.trim is not a function"
            const prompts = await skill.impl.getPromptForCommand('', {});
            const content = prompts.map((p) => p.text).join('\n');
            // P0-1：同会话同技能内容未变化 → unchanged stub
            const unchanged = this.checkUnchanged(
              _context?.sessionId,
              name,
              content
            );
            if (unchanged) return unchanged;
            // P2-2：技能使用遥测——实际加载成功才计数（unchanged 不计）
            void skillUsageTracker.bumpView(name);
            logger.info('skill_view 返回生成 prompt', {
              skillName: name,
              chars: content.length,
            });
            return {
              status: ToolExecutionStatus.SUCCESS,
              toolName: this.name,
              data: { name, source: 'prompt', content },
            };
          }

          return {
            status: ToolExecutionStatus.FAILURE,
            toolName: this.name,
            data: null,
            error: `Skill '${name}' 不支持内容查看（非 prompt 型）`,
            // §8（2026-12-01）：能力不支持属工具层失败
            failureKind: 'tool_error' as const,
          };
        } catch (err) {
          // §1.9：统一 handleError（Logger + ErrorTracker），工具失败以结构化结果返回
          await handleError(err, {
            module: 'tools:SkillTool:SkillViewTool',
            action: 'execute',
            context: { skillName: name },
          }).catch(() => {});
          return {
            status: ToolExecutionStatus.FAILURE,
            toolName: this.name,
            data: null,
            error: err instanceof Error ? err.message : String(err),
            // §8（2026-12-01）：执行异常必须归类
            failureKind: 'tool_error' as const,
          };
        }
      }
    )();
  }

  /**
   * P0-1（2026-09-02）：同会话同技能内容去重——首次/内容变化返回 null（正常返回全文），
   * 内容未变化返回 unchanged stub（提示模型直接执行，无需再次查看）。
   * 哈希按 (sessionId, skillName) 隔离，避免跨会话误判。
   */
  private checkUnchanged(
    sessionId: string | undefined,
    name: string,
    content: string
  ): ToolResult<unknown> | null {
    if (!sessionId) return null;
    const hash = hashCode(content);
    let perSession = VIEW_CACHE.get(sessionId);
    if (!perSession) {
      perSession = new Map();
      VIEW_CACHE.set(sessionId, perSession);
    }
    const prev = perSession.get(name);
    perSession.set(name, hash);
    if (prev === hash) {
      logger.info('skill_view 内容未变化，返回 unchanged stub', {
        skillName: name,
      });
      return {
        status: ToolExecutionStatus.SUCCESS,
        toolName: this.name,
        data: {
          name,
          source: 'unchanged',
          status: 'unchanged',
          content: '',
          message:
            '该技能已在本次会话中加载过且内容未变化，请直接按技能指引执行，无需再次调用 skill_view。',
        },
      };
    }
    return null;
  }
}
