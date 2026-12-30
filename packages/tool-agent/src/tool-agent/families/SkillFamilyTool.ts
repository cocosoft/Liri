/**
 * skill 族（P1，2026-10-30）：`skill` / `skill_view` / `skills_list` → `skill`（`op` 分派）
 *
 * 同一对象（技能）的三个操作（run / view / list）⇒ 合并为一个工具；旧名保留为 alias。
 *
 * 兼容口径：旧调用 `skill{name,arguments}` **不带 op** ⇒ 缺省 `op=run`（`defaultKey`），
 * 与合并前逐字一致；`skill_view` / `skills_list` 经 alias 归一化补 `op`。
 */
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants/toolNameConstants';
import { SkillTool } from '../SkillTool/SkillTool';
import { SkillViewTool } from '../SkillTool/SkillViewTool';
import { SkillListTool } from '../SkillTool/SkillListTool';
import { SkillInstallTool } from '../SkillTool/SkillInstallTool';
import { SKILL_VIEW_OUTPUT_JSON_SCHEMA } from '../SkillTool/SkillViewTool';
import { SKILL_INSTALL_OUTPUT_JSON_SCHEMA } from '../SkillTool/SkillInstallTool';
import { FamilyTool } from '@openliri/tool-base';

/**
 * 2026-11-20（U-03 补齐）：run 分支的 `data` 是**纯文本**（`executeSkill()` 恒返回 string，
 * 四个文案分支结构一致）⇒ 标量声明；不臆造字段。
 */
const SKILL_RUN_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'string',
  description: '技能执行结果文本（不同分支仅文案不同，结构一致）',
};

/** 2026-11-20（U-03 补齐）：list 分支的 `data` 为 `{skills:[{name,description,…}], total}` */
const SKILL_LIST_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    skills: {
      type: 'array',
      description: '可用技能列表',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '技能名称' },
          description: {
            type: 'string',
            description: '技能描述（缺失补空串）',
          },
          // 2026-12-08：补齐"选技能"所需元数据（均可选，缺失不臆造）
          whenToUse: { type: 'string', description: '适用场景' },
          allowedTools: {
            type: 'array',
            description: '建议使用的工具（非执行期强制白名单）',
            items: { type: 'string' },
          },
          pack: {
            type: 'string',
            description: '所属可选能力包（office-doc / media-*）',
          },
          argumentHint: { type: 'string', description: '参数提示' },
          routingHint: {
            type: 'string',
            description: '一行路由提示（domain 技能）',
          },
          examples: {
            type: 'array',
            description: '典型用法示例（缺失不输出）',
            items: { type: 'string' },
          },
          limits: {
            type: 'array',
            description: '硬边界（如 prompt 型技能不执行 shell）',
            items: { type: 'string' },
          },
          userInvocable: {
            type: 'boolean',
            description: '是否可由用户显式调用（false 时省略）',
          },
        },
        required: ['name', 'description'],
      },
    },
    total: { type: 'number', description: '技能总数（= skills.length）' },
    mode: {
      type: 'string',
      enum: ['compact', 'full'],
      description: '列表模式：默认 compact；compact=false 时为 full',
    },
  },
  required: ['skills', 'total'],
};

export function createSkillFamilyTool(): FamilyTool {
  return new FamilyTool({
    name: TOOL_NAME_CONSTANTS.skill,
    description:
      '技能统一入口（op 分派）：op="run" 执行指定技能（可传 arguments）；' +
      'op="view" 查看技能内容（SKILL.md / prompt 原文）；op="list" 列出可用技能；' +
      'op="install" 安装/更新用户技能（content/path/url/overwrite，写入后热重载立即可用）。' +
      '省略 op 时按旧的 `skill{name,arguments}` 语义执行（run）。',
    discriminator: 'op',
    discriminatorDescription:
      '操作：run（执行）| view（查看）| list（列出）| install（安装/更新用户技能）；缺省 run',
    searchTips: [
      'skill',
      'skills',
      'run skill',
      'skill list',
      'install skill',
      'skill install',
    ],
    defaultKey: 'run',
    params: [
      {
        name: 'name',
        type: 'string',
        description:
          '技能名（op=run/view/install 可选；install 缺省取 frontmatter.name）',
        required: false,
      },
      {
        name: 'arguments',
        type: 'object',
        description: 'op=run：传给技能的参数对象（可选）',
        required: false,
      },
      {
        name: 'source',
        type: 'string',
        description:
          'op=install：安装来源（自动识别本地路径 / URL / SKILL.md 文本）；也可分别用 path/url/content',
        required: false,
      },
      {
        name: 'path',
        type: 'string',
        description: 'op=install：本地技能目录 / .md 文件 / .zip 压缩包路径',
        required: false,
      },
      {
        name: 'url',
        type: 'string',
        description: 'op=install：http(s) 链接（返回 SKILL.md 文本或 zip）',
        required: false,
      },
      {
        name: 'content',
        type: 'string',
        description: 'op=install：SKILL.md 原文（YAML frontmatter + 正文）',
        required: false,
      },
      {
        name: 'overwrite',
        type: 'boolean',
        description: 'op=install：同名技能已存在时是否覆盖更新（默认 false）',
        required: false,
      },
      {
        name: 'compact',
        type: 'boolean',
        description:
          'op=list：默认 true（name + 一行摘要）；传 false 返回完整元数据',
        required: false,
      },
      {
        name: 'filter',
        type: 'string',
        description: 'op=list：按名称/描述/路由/建议工具过滤',
        required: false,
      },
    ],
    members: [
      {
        key: 'run',
        legacyName: TOOL_NAME_CONSTANTS.skill,
        required: ['name'],
        readOnly: false,
        outputJsonSchema: SKILL_RUN_OUTPUT_JSON_SCHEMA,
        create: () => new SkillTool(),
      },
      {
        key: 'view',
        legacyName: TOOL_NAME_CONSTANTS.skill_view,
        required: ['name'],
        readOnly: true,
        outputJsonSchema: SKILL_VIEW_OUTPUT_JSON_SCHEMA,
        create: () => new SkillViewTool(),
      },
      {
        key: 'list',
        legacyName: TOOL_NAME_CONSTANTS.skills_list,
        readOnly: true,
        outputJsonSchema: SKILL_LIST_OUTPUT_JSON_SCHEMA,
        create: () => new SkillListTool(),
      },
      {
        key: 'install',
        legacyName: TOOL_NAME_CONSTANTS.skill_install,
        required: [],
        readOnly: false,
        outputJsonSchema: SKILL_INSTALL_OUTPUT_JSON_SCHEMA,
        create: () => new SkillInstallTool(),
      },
    ],
  });
}
