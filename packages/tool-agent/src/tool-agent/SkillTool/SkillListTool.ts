// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * SkillListTool — skills_list（T9'，2026-08-30，对齐 hermes-agent 渐进式披露 tier 1）
 *
 * 列出全部可用技能元数据（name + description，token 高效），不加载正文。
 * 完整内容由 skill_view(name) 按需加载（tier 2-3）。
 * 仅列 SkillTool 可执行的 prompt 型 + 启用技能（展示=可执行，BUG-2 对齐）。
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
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import type { Skill } from '@modules/skills/types';
import { loadSkillRegistry } from './skillRegistryAccess';

const logger = getLogger('tools:SkillTool:SkillListTool');

/**
 * 列表条目（2026-12-08：补充适用场景 / 允许工具 / 参数提示 / 路由提示）。
 *
 * 为什么加：`skill(op=list)` 此前只有 name+description，模型无法判断
 * "这个技能能不能用、需要哪些工具、要传什么参数"，只能再 `skill_view` 一次；
 * 补齐元数据可把"选技能"的成本压到一次调用。
 */
export interface SkillListEntry {
  name: string;
  description: string;
  whenToUse?: string;
  /** 建议使用的工具（非执行期强制白名单；实际调用由宿主工具池/权限门控决定） */
  allowedTools?: string[];
  argumentHint?: string;
  routingHint?: string;
  /** T5：技能随哪个能力包分发（office-doc / media-*）；缺省 = core */
  pack?: string;
  /** 2026-12-08（P1-1）：典型用法示例（缺失不输出） */
  examples?: string[];
  /** 2026-12-08（P1-1）：硬边界（如 prompt 型技能不执行 shell） */
  limits?: string[];
  userInvocable?: boolean;
}

/** prompt 型技能的硬边界：只注入提示词，不执行 shell（`project_rules §1.15-6`） */
const PROMPT_SKILL_LIMITS: readonly string[] = [
  '不执行 shell（仅注入提示词与命令模板）',
];

/** T5：compact 列表的单条摘要上限（字符） */
const COMPACT_SUMMARY_MAX = 120;

function compactSummary(skill: Skill): string {
  const raw = (skill.routingHint?.trim() || skill.description || '').replace(
    /\s+/gu,
    ' '
  );
  return raw.length > COMPACT_SUMMARY_MAX
    ? `${raw.slice(0, COMPACT_SUMMARY_MAX - 1)}…`
    : raw;
}

/** 纯函数：Skill → 完整列表条目（导出仅供门禁用例断言） */
export function toSkillListEntry(skill: Skill): SkillListEntry {
  const entry: SkillListEntry = {
    name: skill.name,
    description: skill.description || '',
  };
  const whenToUse =
    skill.whenToUse?.trim() ||
    (skill.description?.trim() ? skill.description.trim() : '');
  if (whenToUse) entry.whenToUse = whenToUse;
  if (skill.allowedTools?.length) entry.allowedTools = [...skill.allowedTools];
  if (skill.argumentHint?.trim())
    entry.argumentHint = skill.argumentHint.trim();
  if (skill.routingHint?.trim()) entry.routingHint = skill.routingHint.trim();
  if (skill.pack?.trim()) entry.pack = skill.pack.trim();
  if (skill.examples?.length) entry.examples = [...skill.examples];
  if (skill.impl?.kind === 'prompt') {
    // #2654：limits 按技能实际 allowedTools 派生，避免与含 bash 的技能声明自相矛盾
    const allowed = new Set(
      (skill.allowedTools ?? []).map((name) => name.trim().toLowerCase())
    );
    const allowsShell = ['bash', 'powershell', 'cmd', 'shell'].some((name) =>
      allowed.has(name)
    );
    entry.limits = [
      ...PROMPT_SKILL_LIMITS,
      ...(allowsShell
        ? ['仅注入提示词与命令模板；实际工具调用由宿主工具池与权限门控决定']
        : []),
      // T5：allowedTools 仅作为路由/使用建议，不在运行期强制限制工具池
      'allowedTools 为使用建议，不是执行期强制白名单',
    ];
  }
  if (skill.userInvocable === false) entry.userInvocable = false;
  return entry;
}

/** T5：默认 compact 列表条目（name + 一行摘要；完整元数据用 compact=false 或 op=view） */
export function toCompactSkillListEntry(skill: Skill): SkillListEntry {
  const entry: SkillListEntry = {
    name: skill.name,
    description: compactSummary(skill),
  };
  if (skill.pack?.trim()) entry.pack = skill.pack.trim();
  return entry;
}

/**
 * SkillListTool参数定义（无必填参数；category 过滤留待后续）
 */
const SKILL_LIST_PARAMS: Tool['params'] = [];

/**
 * SkillListTool实现
 */
export class SkillListTool implements Tool {
  /** 工具名称 */
  readonly name: string = 'skills_list';

  /** PR-0：非 `BaseTool`（无 `getRiskClass()`）⇒ 显式声明风险（lint:tool-risk 规则 3） */
  readonly riskClass = 'read' as const;

  /** 工具描述 */
  readonly description: string =
    '列出可用技能（名称 + 描述）。使用 skill_view(name) 加载完整内容。';

  /** 工具参数 */
  readonly params = SKILL_LIST_PARAMS;

  /** 搜索提示 */
  readonly searchHint?: string = 'list skills';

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
      // U-03（2026-10-19）：显式效果声明 —— 只读列举技能 ⇒ 幂等、无副作用
      idempotent: true,
      sideEffect: 'none',
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'block',
      tags: [ToolTag.AGENT],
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
   * 列出技能元数据
   */
  async execute(
    input: Record<string, unknown>,
    _context?: ToolUseContext
  ): Promise<ToolResult<unknown>> {
    return getOTelTracing().wrap(
      { name: 'skill.list', attributes: { tool: this.name } },
      async () => {
        try {
          // 必须 await：首次调用时 registry 仍在异步 import ⇒ 同步读会得到空表。
          const registry = await loadSkillRegistry();
          const skills = registry?.getAll({ includeDisabled: false }) ?? [];
          const full =
            input.full === true ||
            input.detail === 'full' ||
            input.compact === false;
          const filterRaw =
            typeof input.filter === 'string'
              ? input.filter.trim().toLowerCase()
              : typeof input.query === 'string'
                ? input.query.trim().toLowerCase()
                : '';
          const list = skills
            .filter(
              (s) =>
                s.impl.kind === 'prompt' &&
                !(s.isEnabled && s.isEnabled() === false)
            )
            .filter((s) => {
              if (!filterRaw) return true;
              const haystack = [
                s.name,
                s.description,
                s.whenToUse,
                s.routingHint,
                ...(s.allowedTools ?? []),
              ]
                .filter(Boolean)
                .join('\n')
                .toLowerCase();
              return haystack.includes(filterRaw);
            })
            .map((s) =>
              full ? toSkillListEntry(s) : toCompactSkillListEntry(s)
            );
          logger.info('skills_list', {
            total: list.length,
            mode: full ? 'full' : 'compact',
            filtered: Boolean(filterRaw),
          });
          // ToolResult 契约字段是 `data`/`output`：写成 `result` 会被执行链路
          // （ToolExecutionService 只读 `output || data`）丢弃 ⇒ 模型收到「工具执行成功，无输出」
          return {
            status: ToolExecutionStatus.SUCCESS,
            toolName: this.name,
            data: {
              skills: list,
              total: list.length,
              mode: full ? 'full' : 'compact',
            },
          };
        } catch (err) {
          // §1.9：统一 handleError（Logger + ErrorTracker），工具失败以结构化结果返回
          await handleError(err, {
            module: 'tools:SkillTool:SkillListTool',
            action: 'execute',
          }).catch(() => {});
          return {
            status: ToolExecutionStatus.FAILURE,
            toolName: this.name,
            result: null,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    )();
  }
}
