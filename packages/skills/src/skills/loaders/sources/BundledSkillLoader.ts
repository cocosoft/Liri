/**
 * 内置技能加载器
 * 加载编程式的内置技能（类似CC源码中的bundled skills）
 */

import { Skill, SkillSource, SkillLoadMethod } from '@modules/skills/types';
import { SkillLoader } from '../SkillLoader';
import {
  SkillProvider,
  SkillCandidate,
  PROVIDER_RANK,
  toCandidates,
} from '../SkillProvider';
import { getLogger } from '@openliri/infra/monitoring';
// P3-4（2026-11-03）：权限速查表的 A/B 行由统一 Rule 模型生成，避免文档再抄一份
import { renderRuleSourceDocRows } from '@openliri/infra/permission';

const logger = getLogger('skills:bundledLoader');

/**
 * 内置技能定义
 */
interface BundledSkillDefinition {
  name: string;
  description: string;
  aliases?: string[];
  whenToUse?: string;
  /** 2026-12-08：注入块中的一行路由提示（仅 domain 技能；见 SkillInjectionService） */
  routingHint?: string;
  /** T5：随能力包分发的 pack id（office-* / doc-workflow → office-doc） */
  pack?: string;
  argumentHint?: string;
  allowedTools?: string[];
  /** 2026-12-08（P1-1）：典型用法示例（真实可照抄的请求；缺失不输出） */
  examples?: string[];
  userInvocable?: boolean;
  getPromptForCommand: (
    args: string,
    context: unknown
  ) => Promise<{ type: string; text: string }[]>;
}

/**
 * 内置技能列表（从CC源码移植）
 *
 * ⚠️ **`allowedTools` 必须写本仓的"真实注册名"**（2026-09-29，台账 **D-44**）：该字段会经
 * `commands/builtin/skill/index.ts`（中文）与 `skills/cli/skills.ts`（英文）**显示给用户**
 * （"允许的工具: …"）⇒ 写成 CC 名（`Read`/`Write`/`Edit`/`Grep`/`Glob`/`AskUserQuestion`）
 * 会让用户看到**本仓不存在**的工具名（`file_search` 同族漂移）。
 * 事实源 = 生成物 `constants/toolNames.generated.ts`；守卫见 `tests/skills/SkillProvider.test.ts`
 * 的「内置技能 allowedTools ⊆ 真实注册名」用例。
 */
const bundledSkills: BundledSkillDefinition[] = [
  {
    name: 'debug',
    description:
      'Enable debug logging for this session and help diagnose issues',
    allowedTools: ['file_read', 'grep', 'glob'],
    argumentHint: '[issue description]',
    // 2026-10-31：**不再作为斜杠命令登记** —— 内置命令 `/debug` 已存在
    // （`commands/builtin/command-registry.ts`），二者同名 ⇒ `CommandRegistry` 每次装配都记
    // `命令名冲突 ⇒ 拒绝登记（onConflict=error）`（真机 app.log 单窗口 28 次）。
    // 保留 `name: 'debug'` 让模型仍可经 Skill 工具调用；用户侧的 `/debug` 继续归内置命令。
    userInvocable: false,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# 调试技能

帮助用户调试他们在本次会话中遇到的问题。

## 问题描述

${args || '用户未描述具体问题。'}

## 操作说明

1. 阅读用户的问题描述
2. 检查调试日志中的错误与警告
3. 用通俗语言解释你的发现
4. 给出具体的修复建议或后续步骤
`,
        },
      ];
    },
  },
  {
    name: 'loop',
    description:
      'Run a prompt or slash command on a recurring interval (e.g. /loop 5m /foo)',
    whenToUse:
      'When the user wants to set up a recurring task, poll for status, or run something repeatedly on an interval',
    argumentHint: '[interval] <prompt>',
    userInvocable: true,
    async getPromptForCommand(args) {
      const trimmed = args.trim();
      if (!trimmed) {
        return [
          {
            type: 'text',
            text: `用法：/loop [interval] <prompt>

按固定间隔重复运行提示词或斜杠命令。

间隔：Ns, Nm, Nh, Nd（如 5m, 30m, 2h, 1d）。最小粒度为 1 分钟。
未指定间隔时，默认为 10m。

示例：
  /loop 5m /babysit-prs
  /loop 30m check the deploy
  /loop 1h /standup 1
  /loop check the deploy          (默认为 10m)
  /loop check the deploy every 20m`,
          },
        ];
      }
      return [
        {
          type: 'text',
          text: `# /loop — 调度周期性提示词

将下方输入解析为 \`[interval] <prompt…>\`。

## 输入

${trimmed}

## 操作说明

1. 从输入中解析出间隔与提示词
2. 按指定间隔调度该提示词运行
3. 同时立即执行一次该提示词`,
        },
      ];
    },
  },
  {
    name: 'simplify',
    description: 'Simplify and explain complex code',
    whenToUse: 'When the user wants to understand or simplify complex code',
    argumentHint: '<code or code description>',
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# 简化技能

帮助用户理解并简化复杂代码。

## 待简化的代码

${args || '未提供代码。'}

## 操作说明

1. 分析代码结构与逻辑
2. 简化复杂模式，减少样板代码
3. 清晰地解释简化后的版本
4. 给出带注释的简化代码`,
        },
      ];
    },
  },
  {
    name: 'remember',
    description: 'Remember information for later reference',
    whenToUse: 'When the user wants to store information for future reference',
    argumentHint: '<information to remember>',
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# 记忆技能

保存以下信息以备后续参考。

## 待记忆的信息

${args || '未提供信息。'}

## 操作说明

1. 将该信息存入记忆
2. 总结要点
3. 向用户确认信息已保存`,
        },
      ];
    },
  },
  {
    name: 'verify',
    description: 'Verify code changes and suggest improvements',
    whenToUse:
      'When the user wants to verify code correctness or get improvement suggestions',
    argumentHint: '<code or file path>',
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# 验证技能

验证代码改动并给出改进建议。

## 待验证的代码

${args || '未提供代码。'}

## 操作说明

1. 检查代码是否正确
2. 检查潜在的缺陷与问题
3. 给出改进建议与最佳实践
4. 给出具体的建议`,
        },
      ];
    },
  },
  {
    name: 'batch',
    description: 'Process multiple files or tasks in batch',
    whenToUse:
      'When the user wants to perform the same operation on multiple files',
    argumentHint: '<operation> <files>',
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# 批处理技能

批量处理多个文件或任务。

## 批处理操作

${args || '未指定操作。'}

## 操作说明

1. 解析操作与目标文件
2. 对每个文件执行该操作
3. 给出结果汇总`,
        },
      ];
    },
  },
  {
    name: 'stuck',
    description: 'Help when you feel stuck on a problem',
    whenToUse: 'When the user is stuck and needs help getting unstuck',
    argumentHint: '<problem description>',
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# 卡壳技能

在用户对某个问题感到卡壳时提供帮助。

## 问题描述

${args || '未提供问题描述。'}

## 操作说明

1. 理解用户的问题
2. 如有需要，提出澄清性问题
3. 头脑风暴可能的思路
4. 给出可落地的推进建议`,
        },
      ];
    },
  },
  {
    name: 'update-config',
    description:
      'Use natural language to manage settings.json configuration — permissions, environment variables, hooks, and more',
    aliases: ['config', 'settings', '配置'],
    whenToUse:
      'When the user wants to configure settings, permissions, hooks, or environment variables using natural language',
    argumentHint: '<configuration request>',
    allowedTools: ['file_read'],
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# 更新配置技能

通过自然语言修改 Liri 的设置来调整配置。

## 设置文件位置

Liri 的设置有多个来源与文件，按优先级（后者覆盖前者）加载：

| 来源 | 文件 | 用途 |
|------|------|------|
| 用户设置 | \`~/.pyapp/settings.json\` | 所有项目的个人偏好（主题、语言、字号等） |
| 项目设置 | \`{项目根}/app/settings.json\` | 团队共享的项目配置 |
| 本地设置 | \`~/.pyapp/settings.local.json\` | 仅本机的个人覆盖 |
| 应用主配置 | \`~/.pyapp/config.json\` | 应用级配置：模型、权限、通道、功能开关等 |

选择原则：个人偏好改用户设置；团队共享改项目设置；只影响本机改本地设置；应用级配置（模型 / 权限 / 通道 / 功能开关）改 \`~/.pyapp/config.json\`。

（权限设置见下方「Permissions」：工具级规则写 \`tool_rules.json\`，命令级规则写 \`permission.customRules.commandRules\`。）

## 配置区块

### Permissions（Liri 权限体系速查表）

Liri 的权限体系有三个来源，按层级参与决策：

| 体系 | 文件/入口 | 规则形态 | 生效时机 |
|------|-----------|---------|---------|
${renderRuleSourceDocRows()}
| 审批放行缓存 | ApprovedCommandRegistry（内存，session 隔离） | 批准时写入 \`{sessionId, commandHash, baseCommand}\`，TTL 默认 5 分钟（\`PERMISSION_APPROVAL_TTL_MS\`） | 批准后同命令重发不再弹审批；危险命令（rm/del/format/sudo 等）必须精确 hash 匹配 |

#### 常见权限排障路径

- 「bash 每次都弹审批卡」→ 检查 \`tool_rules.json\` 是否堆积重复 ask 规则（启动时自动去重），或在 B 体系 whitelist 加入该命令（免审批）
- 「想关闭某个工具的审批」→ 在 A 体系写 \`{behavior: "allow", toolName: "<tool>"}\`，或在 B 体系 whitelist 加入命令
- 「批准后命令没执行」→ 放行缓存 TTL 内（5 分钟）重发同命令即放行；批准后系统自动续跑（P2-1）
- 「黑名单不生效」→ 确认 B 体系 mode 为 \`blacklist\` 且 pattern 与命令文本匹配

### 环境变量
环境变量由项目根的 \`app/.env\` 文件或操作系统环境变量提供（修改后需重启应用生效）。

### 钩子
钩子配置**不在** \`~/.pyapp/config.json\` 中，而是独立的钩子配置文件（由 hooks 子命令读写）。本仓实际支持的事件名（点号风格）：
- \`tool.pre-use\` / \`tool.post-use\`
- \`session.start\` / \`session.end\`
- \`file.pre-write\` / \`file.post-write\`
- \`command.pre-execute\` / \`command.post-execute\`
- 其它：\`system.startup\` / \`system.shutdown\` / \`skill.pre-execute\` / \`http.pre-request\` / \`cost.alert\` 等（完整清单见 \`hooks/types/index.ts\` 的 \`HookEvent\`）

单条钩子的类型为 \`command\` / \`prompt\` / \`http\` / \`agent\`。

### 模型与语言
- 模型：\`~/.pyapp/config.json\` 的 \`ai.model\`（当前对话模型）；任务分工为 \`models.current\` / \`models.tasks\`
- 语言：\`~/.pyapp/settings.json\` 的 \`language\`

## 工作流

1. **明确意图** — 若有歧义，询问用户要改哪个设置文件以及要改什么
2. **读取现有文件** — 修改前总是先读取目标文件
3. **谨慎合并** — 保留现有设置，尤其是数组
4. **编辑文件** — 使用 Edit 工具修改，绝不整体替换文件

## 重要规则

- **总是先读** — 未读取现有内容绝不写入
- **合并数组** — 向现有数组追加，绝不替换
- **有歧义就询问** — 使用 AskUserQuestion 澄清范围与取值

${args ? `\n## 用户请求\n\n${args}` : ''}`,
        },
      ];
    },
  },
  {
    name: 'skillify',
    description:
      'Capture a repeatable process from this session into a reusable skill',
    aliases: ['capture', 'makeskill', '创建技能'],
    whenToUse:
      'When the user has performed a repeatable process and wants to save it as a reusable skill',
    argumentHint: '[description of the process to capture]',
    allowedTools: [
      'file_read',
      'file_write',
      'file_edit',
      'glob',
      'grep',
      'ask_user_question',
    ],
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# Skillify — 将流程沉淀为技能

将本次会话中的可复用流程沉淀为一个可复用的 SKILL.md 技能文件。

${args ? `用户将该流程描述为："${args}"\n\n` : ''}

## 你的任务

### 第 1 步：分析本次会话

在提问之前，先识别：
- 执行了什么可复用的流程
- 输入/参数是什么
- 各个具体步骤（按顺序）
- 每个步骤的成功标准
- 需要用到哪些工具与权限

### 第 2 步：访谈用户

使用 AskUserQuestion 了解：
- **第 1 轮**：为技能建议一个名称与描述，请用户确认。
- **第 2 轮**：给出高层步骤，询问参数以及保存位置。
- **第 3 轮**：拆分每个步骤并附上成功标准。

### 第 3 步：编写 SKILL.md

使用以下格式：
\`\`\`markdown
---
name: {{skill-name}}
description: {{one-line description}}
allowed-tools:
  {{tool permission patterns}}
when_to_use: {{when to auto-invoke}}
argument-hint: "{{hint}}"
arguments:
  {{argument names}}
context: {{inline or fork}}
---

# {{Skill Title}}

## Inputs
- \`$arg_name\`: Description

## Goal
Clearly stated goal and completion criteria.

## Steps

### 1. Step Name
What to do in this step.

**Success criteria**: How to know this step is done.
\`\`\`

### 第 4 步：保存并确认

写入之前，先输出 SKILL.md 内容供审阅，并使用 AskUserQuestion 请用户确认。`,
        },
      ];
    },
  },
  {
    name: 'skill-creator',
    description:
      'Create, edit, improve, tidy, review, audit, or restructure SKILL.md files following proven skill design methodology',
    aliases: ['create-skill', '技能方法论'],
    whenToUse:
      'When the user wants to create, edit, improve, review, or restructure a skill (SKILL.md), or wants guidance on how to design a well-structured skill',
    argumentHint: '[skill name or description]',
    allowedTools: [
      'file_read',
      'file_write',
      'file_edit',
      'glob',
      'grep',
      'ask_user_question',
      'skill',
    ],
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# 技能创建器

在 Liri 中创建与维护高效技能的指导。

${args ? `目标技能："${args}"\n\n` : ''}

## Liri 技能模型（必须遵守）

- 技能是注入到 LLM 上下文中的**提示词指令模板**，不是可执行代码。
- Liri 中**已永久禁用 shell 执行**。绝不要在技能中引用或要求运行 shell/Python 脚本。
- 内置技能是 BundledSkillLoader 中的编程式定义；用户技能位于 \`~/.pyapp/skills/<name>/SKILL.md\`；第三方技能位于 \`~/.pyapp/skills/vendor/\`。
- **安装/更新必须调用 \`skill(op="install", …)\`**（可用 \`content\` 传 SKILL.md 全文，或 \`path\` 传本地目录/文件/zip，或 \`url\` 传链接）。该工具统一完成校验、写入 \`~/.pyapp/skills/<name>/SKILL.md\` 与热重载（registry + 注入刷新）。
- **不要**只手写 SKILL.md 后假定它已生效，也**不要**去源码里找重载接口 —— 手写文件不会自动注册，必须再走 \`skill(op="install", path=…, overwrite=true)\` 才会进入运行时。

## 核心原则

1. **简洁是关键。** 上下文窗口是共享资源。只添加模型尚不具备的上下文；对每一段的 token 成本都要提出质疑。优先用简洁示例，而非冗长解释。
2. **设置恰当的自由度。** 启发式任务用文本式指令（高自由度）；仅对脆弱操作才使用具体脚本/步骤序列（低自由度）。Liri 技能在设计上就是文本式的。
3. **渐进式披露。** 元数据（name + description）始终在上下文中；SKILL.md 正文在触发时加载（<500 行）；references/assets 仅在需要时加载。保持 SKILL.md 精简，把变体细节拆分到被引用的文件中。

## 技能结构

\`\`\`
skill-name/
├── SKILL.md（必需）
│   ├── YAML frontmatter（name + description —— 这两个是唯一的触发字段）
│   └── Markdown 指令（仅在技能触发之后才加载）
├── references/  （可选）按需加载进上下文的文档
└── assets/      （可选）用于产出的文件
\`\`\`

不要在技能内包含无关文件（README.md、CHANGELOG.md、INSTALLATION_GUIDE.md 等）。

## 命名

- 只能使用小写字母、数字与连字符；将标题归一化为连字符风格（"Plan Mode" → \`plan-mode\`）。
- 名称保持在 64 字符以内；优先简短、以动词开头的短语。
- 技能文件夹名必须与技能名完全一致。

## 创建技能（工作流）

1. **结合具体示例理解需求**：与用户一起厘清功能及其触发场景（使用 AskUserQuestion，每次只问少量问题）。
2. **规划可复用内容**：确定哪些 references/assets 会有帮助。在 Liri 中省略 shell/Python 脚本（shell 已禁用）；优先用 references/ 存放结构化知识。
3. **编写 SKILL.md**（祈使语气）：
   - Frontmatter：只写 \`name\` 与 \`description\`。\`description\` 是主要触发依据 —— 必须**同时**包含技能做什么以及具体的何时使用触发条件/场景。所有"何时使用"的信息都属于 description，而不是正文。
   - 正文：过程式指令、带成功标准的步骤、对随附资源的引用。保持在 500 行以内。
4. **安装并验证**：调用 \`skill(op="install", content="---\\nname: <name>\\ndescription: <description>\\n---\\n\\n<正文>")\` 完成校验、写盘与热重载；然后调用 \`skill(op="list")\` 确认新技能已出现在列表中。若同名技能已存在，传 \`overwrite=true\` 更新。
   - 若用户提供了本地目录 / zip / URL，直接用 \`skill(op="install", path=…)\` 或 \`url=…\`，无需先手写文件。
   - 安装结果里 \`requiresApproval=true\` 表示技能声明了敏感权限（file-write/command/host-access），已标记为待用户审批（\`.enabled=false\`），需如实告知用户启用后才会生效。

## 审查 / 改进现有技能

- 审查 frontmatter 中的 \`description\`：是否覆盖了触发场景？是否是一行清晰的描述？
- 检查正文是否有过时步骤、重复引用或冗余；用渐进式披露重新组织。
- 确保不需要执行 shell/Python（Liri 的约束）。
- 修改后同样用 \`skill(op="install", path=<技能目录>, overwrite=true)\`（或直接传 \`content\`）热重载，再用 \`skill(op="list")\` 验证。`,
        },
      ];
    },
  },
  {
    name: 'doc-workflow',
    description:
      '分阶段生成图文混编文档（周报/PPT/方案/纪要）。按「大纲→内容+配图→成稿→验收」执行，支持 docx/pptx/html；需要 PDF 时先成稿再经 file_convert(target_format="pdf") 导出。触发词：做份周报/做份PPT/生成方案/写文档/做报告。Generate documents in stages: outline → content+images → compose.',
    aliases: ['做文档', '做报告', '做PPT', '做周报', '生成文档'],
    routingHint:
      '做文档/做PPT/做周报/生成方案；办公能力盘点用 office-inventory',
    whenToUse:
      '用户要求生成图文混编文档时使用，特别是周报、PPT、方案、会议纪要等职场场景。当用户说"做份周报"、"做份PPT"、"生成方案"时触发。',
    allowedTools: [
      'doc_generate',
      'image_generate',
      'ask_user_question',
      'file_convert',
      'file_read',
      'write_project_file',
    ],
    argumentHint: '[文档主题和格式]',
    examples: [
      '做一份 2026 年 Q4 产品周报（docx）',
      '做一份 10 页的季度总结 PPT（pptx）',
    ],
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# 分阶段文档工作流

用户请求：${args || '（未指定主题，请先询问）'}

## 执行流程

### 阶段①：大纲整理
1. 分析用户需求，确定文档格式（docx/pptx/html；PDF 不是 doc_generate 的输出类型，需要 PDF 时先按 docx/pptx/html 成稿，再在阶段③用 \`file_convert(target_format="pdf")\` 导出）和主题
2. 生成结构化大纲：
   - 每个节点包含：id、kind（section/slide/chart/text）、title、bullets、imageHint
   - PPT 格式额外约束：
     * 标题 ≤6 字（可配置 4-8）
     * 要点 ≤3 条（可配置 2-4）
     * 每页应标注是否配图 + 意图描述
     * 正文为提炼后语言（主语+动作+结果），非原文平铺
3. **必须等待用户确认大纲**后才进入阶段②
4. 用户可修改大纲，修改后仅对变更节点增量填充

### 阶段②：内容填充 + 配图
1. 逐节点填充正文内容
2. 含 imageHint 的节点生成图片占位符：\`![描述](GENERATE:id=img-1;prompt=提示词)\`
3. 调用 image_generate 生成图片（同 id 只生成一次，多节点复用）
4. 图片生成失败时降级：保留占位符，人工插图
5. **图片需求可批量确认**，确认后批量生成

### 阶段③：成稿
1. 替换所有图片占位符为实际 filePath
2. 调用 doc_generate 生成最终文档
3. 如用户需要 PDF：调用 \`file_convert(file_path, target_format="pdf")\` 从 docx/pptx 导出（优先 LibreOffice Kit，缺失时回退本机 LibreOffice；缺引擎会返回环境不可用，如实告知，不得声称已导出）
4. 返回文件路径

### 阶段④：验收（2026-12-08）
1. 调用 \`office-verify\`（或按其步骤用真实工具：\`doc_inspect\` 查结构与页数、\`document_render\` 渲染抽查、\`file_read\` 抽查内容）对产物做机械验收。
2. \`document_render\` 返回后端不可用 / 引擎（LibreOffice Kit 或 \`soffice\`）不可用时如实说明"无法验证"，**不得判 PASS**。
3. FAIL 时按验收结论修复后重试一次；仍失败则如实交付并说明缺口。

## PPT 精炼规则（仅 pptx 格式）
- 标题精炼：每页标题 ≤6 字，不是截断而是改写
- 要点精炼：每页 ≤3 条要点，每条为主语+动作+结果结构
- 配图意图：≥80% 页面标注配图意图
- 正文提炼：改写为演讲语言，非原文平铺
- 排版约束：16:9 比例，标题区/正文区/配图区分区

## 场景模板
- weekly-report：周报模板
- meeting-minutes：会议纪要模板
- tech-design：技术方案模板
- prd：产品需求文档模板

## 交付规则
- 产物默认落在全局输出目录 \`~/.pyapp/output/\`，不属于任何项目、不会登记到「成果」面板。
- 若该文档须作为项目交付物，用 \`write_project_file\`（优先传 \`source_file\` 指向已生成文件）写入该项目 output/。
- 中间脚本、临时预览图不属于交付物，不写进交付说明。

## 注意事项
- 流程级确认（大纲/图片）由本技能内部管理，不经过 DecisionGate
- 图片生成并发度建议 3-4，受 provider 速率限制`,
        },
      ];
    },
  },
  {
    name: 'office-inventory',
    description:
      '盘点 Liri 办公能力（生成/转换/渲染/PDF 导出/重算/画布/邮件/日历），给出工具、输入输出、边界与推荐路径。触发词：办公能力、能做什么、盘点、评估、office 模块现状。',
    aliases: ['办公能力', '办公盘点', '办公评估'],
    routingHint: '盘点办公能力/评估办公模块/与 DSH 对比',
    whenToUse:
      '用户询问办公模块能力、优化建议、与 DSH 对比时，先调用本技能；禁止直接逐个目录翻代码。',
    argumentHint: '[关注点，如 文档生成/格式转换/DSH 对比]',
    allowedTools: [
      'tool_search',
      'file_read',
      'grep',
      'glob',
      'doc_generate',
      'file_convert',
      'pdf',
      'image_analysis',
    ],
    examples: ['盘点 Liri 的办公能力，重点看文档生成与格式转换'],
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# 办公能力盘点

用户关注点：${args || '（未指定，按全量能力盘点）'}

## 硬约束（必须遵守）
- 最多 5 次工具调用、总计 ≤2k tokens。
- 禁止逐个目录翻文件；只读"事实源"文件。
- 不猜测工具能力：以 \`tool_search\` 与代码出口为准。

## 执行步骤
1. 调用 \`tool_search\`（query: "office 文档 生成 转换 pdf"）确认当前注册工具。
2. 读两个事实源：
   - \`app/docs/SKILLS.md\`
   - \`packages/tool-office/src/tool-office/index.ts\`
3. 输出表格：能力域 | 工具 | 输入输出 | 关键限制 | 推荐场景。
4. 必须单列"未实现/弱项"：独立 doc_validate / office_export_pdf 工具（现分别内嵌于 doc_generate / file_convert）、旧格式 .wps/.et/.dps 支持、邮件/日历是否注册为工具。
5. 结尾给出 3 条以内优化优先级（按影响/成本）。

## 已知事实（可直接引用，仍需用 tool_search 核实注册名）
- 生成：\`doc_generate\`（docx/xlsx/pptx/html，officecli 优先 + 原生回退）
- 转换：\`file_convert\`（target_format: md/docx/pdf/xlsx；pdf = Office→PDF 导出，xlsx = 公式重算；源格式支持 docx/xlsx/xls/pptx/pdf/csv/epub/html/ipynb/outlook_msg/image/audio/rss/zip/plain_text；旧格式 doc/ppt/odt/ods/odp 在 LibreOffice Kit 可用时也可读取/渲染/导出）
- PDF：\`pdf\` **仅生成**（extract/info 本构建不可用，会 fail-closed 报错；读取 PDF 内容用 \`doc_inspect\` / \`media_pdf_extract\` / \`file_read\`）
- 概览与渲染：\`doc_inspect\`（跨格式概览，不返回正文）；\`document_render\`（页面渲染，PDF 内置，Office 优先 LibreOffice Kit、回退本机 LibreOffice，单次最多 20 页）
- 局部编辑：\`office:edit\`（docx/xlsx/pptx，officecli；另存副本、原文件不动、变更后校验）
- 画布：\`canvas\`；图像：\`image\` 系列
- 邮件/日历：\`app/packages/office/{email,calendar}\`，主要经模块/HTTP 接线，需核实是否注册为 LLM 工具

## 输出要求
- 明确"能做什么/不能做什么/推荐用什么"。
- 禁止写"我再看看某个文件"式探索计划。`,
        },
      ];
    },
  },
  {
    name: 'office-generate',
    description:
      '按规范生成 docx/xlsx/pptx/html（周报/PPT/方案/纪要/报告），包含格式选择、模板、配图、保真限制说明与验收；需要 PDF 时先生成再经 file_convert 导出。',
    aliases: ['做文档', '做PPT', '做周报', '生成方案'],
    routingHint: '做周报/PPT/方案/纪要/报告',
    whenToUse:
      '用户要求生成办公文档时使用；若需要"大纲确认"的分阶段流程，按 doc-workflow 的三阶段执行。',
    argumentHint: '[主题 + 格式 + 受众]',
    allowedTools: [
      'doc_generate',
      'image_generate',
      'ask_user_question',
      'file_read',
      'file_convert',
    ],
    examples: [
      '为市场部生成一份 8 页的产品发布方案（pptx）',
      '生成一份含表格的月度数据报告（xlsx）',
    ],
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# 办公文档生成

用户请求：${args || '（未指定主题，请先询问）'}

## 执行流程
1. 明确格式（docx/xlsx/pptx/html）与受众；信息不足时用 \`ask_user_question\` 一次问清。PDF 不是 \`doc_generate\` 的输出类型：需要 PDF 时先生成 docx/pptx/html，再调用 \`file_convert(file_path, target_format="pdf")\` 导出（引擎优先 LibreOffice Kit，未装则回退本机 LibreOffice；缺引擎如实告知）。
2. 需要分阶段打磨时，按 doc-workflow 执行：大纲 → 用户确认 → 内容+配图 → 成稿。
3. 配图：含 imageHint 的节点用 \`image_generate\` 生成；失败保留占位符并说明，不要伪造图片。
4. 调用 \`doc_generate\` 生成，返回文件路径与格式；需要直接查看页面版式时可传 \`visual_check=true\`（自动渲染第 1 页并附图；缺渲染引擎会如实提示未执行，不得判 PASS）。
5. 生成后调用 \`office-verify\` 或按其步骤用真实工具验收（\`doc_inspect\` / \`document_render\` / \`file_read\`）；依赖不可用不得判 PASS。

## 格式约束
- pptx：标题 ≤6 字、每页 ≤3 要点、16:9、≥80% 页面标注配图意图。
- docx：标题层级清晰；表格用 Markdown 表格；需要目录、页眉页脚或图表时先确认 \`officecli\` 可用，否则如实告知限制。
- xlsx：首行表头；一列一字段；避免合并单元格（原生回退不支持）；需要刷新公式缓存值时用 office-recalculate（\`file_convert(target_format="xlsx")\`）。
- html：自包含、可直接打开；本地预览用回环 HTTP，不要用 file://。

## 保真限制（必须如实告知）
- \`officecli\` 可用时走高保真路径。
- 不可用时走原生回退：支持标题/列表/粗斜体/表格/图片/公式/多页，**无目录、页眉页脚、图表、合并单元格、多工作表**；必须向用户说明这些限制。
- 文件输出到 \`~/.pyapp/output/\`，不自动进入项目成果面板；项目交付物用 \`write_project_file\` 写入该项目 output/。中间脚本/预览图不写进交付说明。

## 收尾
- 给出：文件路径、格式、使用的模板、是否走回退、验收结论、下一步可选项。`,
        },
      ];
    },
  },
  {
    name: 'office-verify',
    description:
      '对生成的 docx/xlsx/pptx/pdf 做机械验收：存在性、结构/页数、渲染、内容抽查与 PDF 导出校验；优先用 doc_inspect/document_render/file_convert 等真实工具，依赖不可用时如实说明。',
    aliases: ['文档验收', '检查文档'],
    routingHint: '文档生成后的验收/渲染/页数检查',
    whenToUse: '任何文档生成完成后，或用户质疑产出质量/版式时使用。',
    argumentHint: '<文件路径>',
    allowedTools: [
      'bash',
      'file_read',
      'glob',
      'pdf',
      'file_convert',
      'doc_inspect',
      'document_render',
      'media_pdf_extract',
      'image_analysis',
    ],
    examples: ['验收 ~/.pyapp/output/季度总结.pptx'],
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# 办公文档验收

待验收文件：${args || '（未指定，请先询问路径）'}

## 验收步骤（按顺序，优先真实工具）
1. **存在性**：文件存在且大小 > 0；否则 FAIL。
2. **结构概览**：调用 \`doc_inspect(filePath)\` 检查真实格式、页数与文本覆盖，按其 next call 建议选择后续通道；格式不符或无法解析记 FAIL。
3. **渲染**：调用 \`document_render(file_path, pageRange?, dpi?, format?, attachToContext=true)\` 渲染页面图片（PDF 用内置渲染器；docx/xlsx/pptx 优先 LibreOffice Kit，未装则回退本机 LibreOffice，单次最多 20 页）。
   - 视觉模型传 \`attachToContext=true\` 可直接在工具结果中看到页面图；模型/协议不支持图片输入时改按返回的 \`imagePath\` 调 \`image_analysis(action="vision")\` 查看。
   - 若返回 \`RENDER_BACKEND_UNAVAILABLE\` 或缺少引擎（LibreOffice Kit / \`soffice\`）：结论写"无法验证"并给出安装/替代建议，**不得判 PASS**。
   - 渲染图不存在、大小为 0、空白或全透明 ⇒ 视为渲染失败，不得当成功预览。
   - 重点检查：PPT 文字是否溢出/重叠、标题/正文是否分区；docx 分页/表格/图片是否被截断；xlsx 表头/列宽/公式结果是否正常。
4. **内容抽查**：用 \`file_read\`（文档自动转 Markdown）或 \`media_pdf_extract\` 检查关键标题/段落是否存在。注意：\`pdf\` 工具**仅支持 generate**，extract/info 本构建不可用（fail-closed），不要用它读取内容。
5. **PDF 导出校验（可选）**：对 docx/xlsx/pptx 调用 \`file_convert(file_path, target_format="pdf")\` 导出，确认产物非空、以 \`%PDF-\` 开头且页数 > 0；导出成功 ≠ 视觉验收通过。
6. **bash fallback（仅当上述工具不可用时）**：才允许执行
   \`soffice --headless --convert-to pdf --outdir <临时目录> <文件>\` 或 \`pdftoppm -png -r 96 <pdf> <前缀>\` 作为 fallback，并在证据中明确标注"fallback"。
7. 清理临时目录。

## 结论格式（只允许三种）
- PASS：附证据（文件大小、doc_inspect 页数/结构、渲染页数与抽查结果）。
- FAIL：附失败步骤 + 可照抄的修复命令/参数。
- 无法验证：说明缺少哪个依赖（如 LibreOffice Kit / LibreOffice/soffice），以及用户可执行的安装命令。

## 禁止
- 不得在未渲染时判 PASS。
- 不得用"看起来没问题"代替证据。
- 不得删除用户原始文件；只清理临时产物。
- 临时渲染图/中间脚本不写进交付说明。

## 交付位置
- 产物默认落全局输出目录 \`~/.pyapp/output/\`；若需作为项目交付物，用 \`write_project_file\` 写入该项目 output/。`,
        },
      ];
    },
  },
  {
    name: 'office',
    description:
      '办公文档统一路由：按格式与操作分发到 office-docx / office-xlsx / office-pptx（创建），office-render（渲染验收），office-recalculate（公式重算），office-export-pdf（导出 PDF）；分阶段创作走 doc-workflow，能力盘点走 office-inventory。',
    aliases: ['办公文档', 'office文档', 'word', 'excel', 'ppt'],
    routingHint: '办公文档统一入口：按格式/操作路由到对应子技能',
    whenToUse:
      '用户提到 Word/Excel/PowerPoint/PDF 等办公文档的创建、查看、渲染、重算或导出时作为第一跳。',
    argumentHint: '[操作 + 格式 + 文件/主题]',
    allowedTools: [
      'skill',
      'tool_search',
      'doc_generate',
      'file_convert',
      'file_read',
      'write_project_file',
    ],
    examples: [
      '把这份 Markdown 生成 Word 文档',
      '检查这个 PPTX 的版式',
      '把周报导出为 PDF',
    ],
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# 办公文档路由

用户意图：${args || '（未指定，请先询问目标格式与操作）'}

## 路由表（按需用 \`skill\` 读取对应子技能全文）
| 需求 | 技能 |
|------|------|
| 创建/排版 Word (.docx) | \`office-docx\` |
| 创建/计算 Excel (.xlsx) | \`office-xlsx\` |
| 创建/排版 PowerPoint (.pptx) | \`office-pptx\` |
| 修改既有 docx/xlsx/pptx（另存副本） | \`office-edit\` |
| 渲染页面、查版式/空白图 | \`office-render\` |
| xlsx 公式重算 | \`office-recalculate\` |
| docx/xlsx/pptx → PDF | \`office-export-pdf\` |
| 需要大纲确认的分阶段创作 | \`doc-workflow\` |
| 快速生成规范/模板/配图 | \`office-generate\` |
| 能力盘点/边界说明 | \`office-inventory\` |
| 产物机械验收 | \`office-verify\` |

## 通用边界（所有子技能共同遵守）
- 产物默认落全局输出目录 \`~/.pyapp/output/\`，不属于任何项目、不会登记到「成果」面板；项目交付物用 \`write_project_file\`（优先 \`source_file\`）写入该项目 output/。
- 中间脚本、临时预览/渲染图不属于交付物，不写进交付说明。
- \`doc_generate\` 只生成 docx/xlsx/pptx/html；PDF 需先生成再 \`file_convert(target_format="pdf")\` 导出。
- 渲染/导出/重算引擎：优先 LibreOffice Kit（已安装于 \`~/.pyapp/tools/libreoffice-kit\` 或环境变量 \`LIRI_LIBREOFFICE_KIT_CLI\` 指定），否则回退本机 LibreOffice(\`soffice\`)；都缺时返回环境不可用，如实说明"无法验证"，**不得判 PASS**。安装 Kit 需用户明确同意（\`npm install --ignore-scripts --prefix ~/.pyapp/tools/libreoffice-kit @deepseek-ai/libreoffice-kit@0.1.5\`；运行时需 Node/Bun，Windows 另需 VC++ v14，Linux 走 WASM 且需系统可用字体）。
- 旧格式 \`doc\`/\`xls\`/\`ppt\` 的导出/重算复用同一引擎（Kit 优先）。
- 先定位真实文件路径，再按子技能步骤执行；不确定时用 \`tool_search\` 核实工具注册名。`,
        },
      ];
    },
  },
  {
    name: 'office-docx',
    description:
      '创建 Word（.docx）文档：内容组织、模板、配图、保真边界与验收；输出到全局输出目录，项目交付物用 write_project_file。',
    aliases: ['word文档', '写word'],
    routingHint: '创建/排版 Word (.docx) 文档',
    whenToUse:
      '用户要求生成或排版 Word 文档（周报/方案/纪要/报告）时使用；复杂多阶段创作可配合 doc-workflow。',
    argumentHint: '[主题 + 受众 + 模板]',
    allowedTools: [
      'doc_generate',
      'image_generate',
      'ask_user_question',
      'file_read',
      'file_convert',
      'write_project_file',
    ],
    examples: [
      '生成一份含表格和配图的项目方案（docx）',
      '用周报模板写一份本周工作总结（docx）',
    ],
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# Word (.docx) 文档

用户请求：${args || '（未指定主题，请先询问）'}

## 执行步骤
1. 确认主题、受众、是否使用模板（\`weekly-report\` / \`meeting-minutes\` / \`tech-design\` / \`prd\`）；信息不足时用 \`ask_user_question\` 一次问清。
2. 正文用 Markdown 组织（标题 # ## ###、列表、粗体、Markdown 表格）；内容较长时先落盘为本地文件，再用 \`doc_generate(content_file=...)\`，不要复述长内容。
3. 配图：用 \`image_generate\` 生成后用 Markdown 图片语法插入；失败保留占位符并如实说明，不要伪造图片。
4. 调用 \`doc_generate(title, content/content_file, type="docx", template?, language?)\` 生成。
5. 验收：优先按 \`office-verify\` 用真实工具（\`doc_inspect\` 查结构与页数、\`file_read\` 抽查内容）；需要视觉检查时用 \`document_render\`（视觉模型传 \`attachToContext=true\` 直接看图）。

## 定位与保真边界（如实告知）
- 定位方式：通过 Markdown 标题/段落/列表/表格重建，不支持对既有 docx 做局部原位编辑。
- \`officecli\` 可用时走高保真路径。
- 原生回退支持：标题/列表/段落/表格/图片/粗斜体/代码；**不支持目录、页眉页脚、图表**。需要这些能力时确认 \`officecli\` 可用，否则如实说明限制。
- 含中文/日文/韩文时：用脚本编辑 docx 需同时设置 \`w:eastAsia\` 字体（只设 \`run.font.name\` 对 CJK 文本不生效）；原生生成器默认中文字体「宋体」，可用 \`fontName\` 调整。
- 需要 PDF：生成 docx 后调用 \`file_convert(file_path, target_format="pdf")\`（引擎优先 LibreOffice Kit，回退本机 LibreOffice；缺引擎如实说明，不得假装成功）。

## 交付
- 默认落 \`~/.pyapp/output/\`，不自动进入项目成果面板；项目交付物用 \`write_project_file\`（优先 \`source_file\`）写入该项目 output/。
- 收尾给出：文件路径、格式、模板、是否走原生回退、验收结论与缺口；中间脚本/预览图不写进交付说明。`,
        },
      ];
    },
  },
  {
    name: 'office-xlsx',
    description:
      '创建 Excel（.xlsx）表格：Markdown 表格转工作表、表头/数值/公式、公式重算与校验；原生回退为单工作表且不支持合并单元格。',
    aliases: ['excel表格', '做表格'],
    routingHint: '创建/处理 Excel (.xlsx) 表格与公式',
    whenToUse: '用户要求生成 Excel 表格、数据报表或需要公式重算时使用。',
    argumentHint: '[主题 + 数据来源]',
    allowedTools: [
      'doc_generate',
      'file_convert',
      'file_read',
      'ask_user_question',
      'write_project_file',
    ],
    examples: [
      '把这份月度数据生成 Excel 表格（xlsx）',
      '生成带 SUM 公式的销售统计表（xlsx）',
    ],
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# Excel (.xlsx) 表格

用户请求：${args || '（未指定主题，请先询问）'}

## 执行步骤
1. 确认字段、数据来源与是否需要公式；信息不足时用 \`ask_user_question\` 一次问清。
2. 内容用 Markdown 表格组织：首行表头，一列一字段，避免合并单元格；数值直接写数字（不要加单位/千分位），公式写成 \`=SUM(B2:B3)\` 形式。
3. 调用 \`doc_generate(title, content/content_file, type="xlsx")\` 生成。
4. 若需要刷新公式缓存值：按 \`office-recalculate\` 调用 \`file_convert(file_path, target_format="xlsx")\`（引擎优先 LibreOffice Kit，回退本机 LibreOffice；缺引擎如实返回"无法重算"，不得把旧缓存当新结果或把公式改成常量）。
5. 校验：用 \`doc_inspect\` 查看概览，用 \`file_read\` 抽查表头/数据/公式是否写入。

## 保真边界（如实告知）
- 定位方式：按 Markdown 表格重建工作表，不支持对既有 xlsx 做单元格级原位编辑。
- \`officecli\` 可用时走高保真路径。
- 原生回退：**单工作表**、无合并单元格、无图表/透视表；支持数值/字符串/公式/空列。需要多工作表或复杂样式时确认 \`officecli\` 可用，否则如实说明限制。

## 交付
- 默认落 \`~/.pyapp/output/\`，不自动进入项目成果面板；项目交付物用 \`write_project_file\`（优先 \`source_file\`）写入该项目 output/。
- 收尾给出：文件路径、工作表/行列规模、公式与重算状态、是否走原生回退、验收结论；中间脚本不写进交付说明。`,
        },
      ];
    },
  },
  {
    name: 'office-pptx',
    description:
      '创建 PowerPoint（.pptx）演示文稿：分页、要点精炼、配图、16:9 与验收；PDF 导出走 office-export-pdf。',
    aliases: ['ppt演示', '做ppt'],
    routingHint: '创建/排版 PowerPoint (.pptx) 演示文稿',
    whenToUse:
      '用户要求生成 PPT/演示文稿/汇报材料时使用；需要大纲确认的分阶段流程走 doc-workflow。',
    argumentHint: '[主题 + 页数 + 受众]',
    allowedTools: [
      'doc_generate',
      'image_generate',
      'ask_user_question',
      'file_read',
      'file_convert',
      'write_project_file',
    ],
    examples: [
      '做一份 10 页的季度总结 PPT（pptx）',
      '生成一份产品发布方案演示文稿（pptx）',
    ],
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# PowerPoint (.pptx) 演示文稿

用户请求：${args || '（未指定主题，请先询问）'}

## 执行步骤
1. 确认主题、受众与页数；信息不足时用 \`ask_user_question\` 一次问清。
2. 用 \`---\` 分隔每页幻灯片（每页首行标题 + 要点/表格/图片）；内容较长时先落盘 Markdown 文件，再用 \`doc_generate(content_file=...)\`。
3. 配图：用 \`image_generate\` 生成后插入对应页；失败保留占位符并说明，不伪造图片。
4. 调用 \`doc_generate(title, content/content_file, type="pptx")\` 生成。
5. 验收：用 \`doc_inspect\` 查结构与页数；用 \`document_render\` 渲染抽查版式（Office 渲染优先 LibreOffice Kit，回退本机 LibreOffice；缺失时结论为"无法验证"，不得判 PASS）。
   - PPT 无法自动测量文字是否溢出/重叠：生成后必须用 \`document_render\` 逐页/分段渲染检查（单次最多 20 页，可传 \`attachToContext=true\` 直接看图；不支持图片输入时用 \`image_analysis\` 查看渲染图）。

## PPT 精炼规则
- 标题精炼：每页标题 ≤6 字（改写，不是截断）。
- 要点精炼：每页 ≤3 条，每条为主语+动作+结果。
- 配图意图：≥80% 页面标注配图意图。
- 排版约束：16:9；标题区/正文区/配图区分区。

## 保真边界（如实告知）
- 定位方式：按 Markdown 分页重建，不支持对既有 pptx 做幻灯片级原位编辑。
- \`officecli\` 可用时走高保真路径。
- 原生回退支持：多页、要点、表格、图片；**不支持图表、演讲者备注、母版/主题、切换动画**；需要时确认 \`officecli\` 可用或如实说明限制。

## 交付
- 默认落 \`~/.pyapp/output/\`，不自动进入项目成果面板；项目交付物用 \`write_project_file\`（优先 \`source_file\`）写入该项目 output/。
- 需要 PDF：按 \`office-export-pdf\` 调用 \`file_convert(file_path, target_format="pdf")\`。
- 收尾给出：文件路径、页数、是否走原生回退、验收结论与缺口；中间脚本/预览图不写进交付说明。`,
        },
      ];
    },
  },
  {
    name: 'office-render',
    description:
      '渲染文档页面为图片以检查版式：PDF 走内置渲染；Office 优先 LibreOffice Kit，未安装则回退本机 LibreOffice；xlsx 在 Kit 下支持按工作表/区域渲染；空白/透明图视为失败，缺引擎时如实报无法验证。',
    aliases: ['文档渲染', '页面渲染'],
    routingHint: '渲染文档页面/检查版式/发现空白页',
    whenToUse:
      '用户询问版式、图表、图片、空白页、字体或渲染效果，或文本抽查不足以回答版式问题时使用。',
    argumentHint: '<文件路径> [页码范围]',
    allowedTools: [
      'doc_inspect',
      'document_render',
      'image_analysis',
      'file_read',
      'glob',
      'bash',
    ],
    examples: ['渲染这份 PPTX 的前 3 页看看版式', '检查这个 PDF 是否有空白页'],
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# 文档渲染与版式检查

待渲染文件：${args || '（未指定，请先询问路径）'}

## 何时必须渲染
- 用户询问版式/排版/图表/图片是否正常、是否有空白页、字体是否缺失。
- 仅靠 \`doc_inspect\`/\`file_read\` 的文本结果无法判断视觉效果。
- \`office-verify\` 验收流程中的渲染步骤。

## 执行步骤
1. 先调用 \`doc_inspect(filePath)\` 获取页数/格式，决定页码范围。
2. 调用 \`document_render(file_path, pageRange?, dpi?, format?, attachToContext=true)\`：
   - PDF 使用内置渲染器；docx/xlsx/pptx 优先 LibreOffice Kit，未安装则回退本机 LibreOffice(\`soffice\`)。
   - 视觉模型传 \`attachToContext=true\` 可直接在工具结果中查看页面图（模型/协议不支持图片输入时会自动回落为文字提示，再按 \`imagePath\` 用 \`image_analysis\` 查看）。
   - 单次最多 20 页；\`pageRange\` 支持 \`"1-3"\` / \`"1,4,7-9"\` 等 1-based 写法；\`dpi\` 72-300（默认 144）。
3. 检查返回的页面图片：文件不存在、大小为 0、空白或全透明 ⇒ 视为渲染失败并停止，不得声称渲染成功或判 PASS。
4. 需要理解版式时用 \`image_analysis\`（action="vision"）查看渲染图。
5. 仅当 \`document_render\` 不可用时，才允许用 \`bash\` 执行 \`soffice --headless --convert-to pdf\` / \`pdftoppm\` 作为 fallback，并在结论中明确标注"fallback"。
6. 缺少 LibreOffice Kit / LibreOffice 或后端不可用（\`RENDER_BACKEND_UNAVAILABLE\`）⇒ 结论写"无法验证"，给出安装/替代建议，**不得判 PASS**。

## 边界
- xlsx/docx/pptx 的页码按转换后 PDF 的页序选择；仅当 LibreOffice Kit 可用时，xlsx 支持按 \`sheet\` 名与可选 \`range\`（如 \`A1:D20\`）直接渲染（输出 PNG）。
- 旧格式 \`doc\`/\`xls\`/\`ppt\` 与 \`odt\`/\`ods\`/\`odp\` 在引擎可用时同样可按页/按工作表渲染。
- 渲染图落在受管临时目录，属于临时产物，不属于交付物，不写进交付说明。
- 不删除用户原始文件；清理临时产物。
- 导出/渲染成功不等于内容与版式正确，需结合观察结果给出证据。`,
        },
      ];
    },
  },
  {
    name: 'office-recalculate',
    description:
      '重算 .xlsx 公式缓存值：通过 file_convert(target_format="xlsx") 调用 LibreOffice Kit（优先）或本机 LibreOffice 重算并保留公式；缺依赖时如实返回无法重算，不回退成常量。',
    aliases: ['公式重算', '重算公式'],
    routingHint: '重算 xlsx 公式/刷新缓存值',
    whenToUse:
      '生成的 xlsx 含公式但缺少缓存值、修改输入值后需要刷新计算结果，或用户要求重算公式时使用。',
    argumentHint: '<xlsx 文件路径>',
    allowedTools: ['file_convert', 'doc_inspect', 'file_read', 'glob'],
    examples: [
      '重算 ~/.pyapp/output/销售统计.xlsx 的公式',
      '刷新这个表格的 SUM 结果',
    ],
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# xlsx 公式重算

目标文件：${args || '（未指定，请先询问 .xlsx 路径）'}

## 执行步骤
1. 确认输入是 \`.xlsx\`（旧格式 \`.xls\`/\`.ods\` 在 LibreOffice Kit 可用时也可重算）；其他格式如实说明不支持重算（可先转换，但不要伪造结果）。
2. 调用 \`file_convert(file_path, target_format="xlsx")\`：由 LibreOffice Kit（优先）或本机 LibreOffice headless 重算公式缓存值并输出 \`.xlsx\`；仅当公式仍被保留且校验通过才落盘，失败不覆盖目标、不产生半成品。
3. 校验：用 \`doc_inspect\` 或 \`file_read\` 检查关键公式仍是公式（如 \`=SUM(...)\`）且缓存值已更新为预期结果。
4. 若缺 LibreOffice Kit/LibreOffice 或返回环境不可用：结论写"无法重算"，不得把公式替换成常量，不得把旧缓存当作新结果。
5. 输出产物路径，说明是否成功重算与校验证据。

## 边界
- 产物默认落 \`~/.pyapp/output/\`，不自动进入项目成果面板；项目交付物用 \`write_project_file\` 写入该项目 output/。
- 中间脚本不属于交付物，不写进交付说明。`,
        },
      ];
    },
  },
  {
    name: 'office-export-pdf',
    description:
      '将 docx/xlsx/pptx（及旧格式 doc/xls/ppt/odt/ods/odp）导出为 PDF：通过 file_convert(target_format="pdf") 调用 LibreOffice Kit（优先）或本机 LibreOffice，保持原版式；校验非空与 %PDF- 头，导出成功不等于视觉验收通过。',
    aliases: ['导出pdf', '转pdf'],
    routingHint: 'Office 文档导出 PDF（docx/xlsx/pptx → PDF）',
    whenToUse: '用户要求把 Word/Excel/PPT 转成 PDF，或需要 PDF 交付物时使用。',
    argumentHint: '<docx/xlsx/pptx 文件路径>',
    allowedTools: [
      'file_convert',
      'doc_inspect',
      'file_read',
      'glob',
      'write_project_file',
    ],
    examples: [
      '把 ~/.pyapp/output/季度总结.pptx 导出为 PDF',
      '把这份方案 docx 转成 PDF',
    ],
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# Office 文档导出 PDF

目标文件：${args || '（未指定，请先询问 Office 文档路径）'}

## 执行步骤
1. 确认输入为 \`docx\` / \`xlsx\` / \`pptx\`（旧格式 \`doc\`/\`xls\`/\`ppt\` 与 \`odt\`/\`ods\`/\`odp\` 在 LibreOffice Kit 可用时也支持；md/html/txt 的 PDF 生成请用 \`pdf\` 工具；其他格式先如实说明）。
2. 调用 \`file_convert(file_path, target_format="pdf")\`：经 LibreOffice Kit（优先）或本机 LibreOffice 导出 PDF（保留原版式，不经过 Markdown 重排），产物落在 \`~/.pyapp/output/\`。
3. 校验产物：文件存在且大小 > 0、以 \`%PDF-\` 开头、用 \`doc_inspect\` 确认页数 > 0。
4. 缺 LibreOffice Kit/LibreOffice / 源文件损坏或加密 ⇒ 工具返回明确错误（如环境不可用），如实告知并给出可执行建议，不得假装导出成功。
5. **导出成功 ≠ 版式验收通过**：需要视觉确认时按 \`office-verify\` / \`office-render\` 抽查页面。

## 边界
- 产物默认落 \`~/.pyapp/output/\`，不自动进入项目成果面板；项目交付物用 \`write_project_file\`（优先 \`source_file\`）写入该项目 output/。
- 临时渲染图/中间脚本不属于交付物，不写进交付说明。`,
        },
      ];
    },
  },
  {
    name: 'office-edit',
    description:
      '局部编辑既有 docx/xlsx/pptx：通过 office:edit 复用本机 officecli 的 get/query/set/add/remove/move/swap/batch/help，支持批注/脚注/页眉页脚/样式/图表/演讲者备注等复杂元素；默认另存新文件不覆盖原文件，变更后 save + OOXML 校验。',
    aliases: ['编辑文档', '修改文档'],
    routingHint: '编辑既有 Word/Excel/PPT（局部修改并另存新文件）',
    whenToUse:
      '用户要求修改既有 docx/xlsx/pptx 的局部内容/样式/结构，或补充批注、脚注、页眉页脚、图表、演讲者备注等复杂元素（而不是从 Markdown 重新生成）时使用。',
    argumentHint: '<文件路径> + 修改意图',
    allowedTools: ['file_read', 'write_project_file', 'office:edit'],
    examples: [
      '把 ~/.pyapp/output/方案.docx 第一段标题改成 Q4 总结并另存',
      '修改这个表格 Sheet1 的 A1 单元格并另存为副本',
    ],
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# 既有文档局部编辑

用户请求：${args || '（未指定文件与修改意图，请先询问）'}

## 定位方式（1-based 节点路径）
- docx：\`/body/p[1]\` 段落、\`/body/tbl[1]\` 表格等；
- pptx：\`/slide[1]/shape[2]\` 幻灯片元素；
- xlsx：\`/<工作表名>/A1\` 单元格（工作表名以 get/ 根节点返回的实际名字为准，如 \`/表/B3\`）。
- 先用 \`office:edit(op="get"/"query"/"view")\` 了解结构（props 键值可来自 get 输出）。

## 执行步骤
1. 确认目标为既有 \`.docx/.xlsx/.pptx\`；先用 \`op="view"\`（outline/stats/issues）或 \`op="get"/"query"\` 定位节点，不要凭空猜路径。
2. 调用 \`office:edit(file_path, op, path/selector/...)\`：只读 op（get/query/validate/view/help）直接读源文件、不生成副本；变更类 op 默认先把原文件复制到 \`~/.pyapp/output/<name>-edited.<ext>\` 再编辑副本，**原文件永不修改**；需要指定位置用 \`output_path\`（仅输出目录或源文件同目录），覆盖已存在副本需显式 \`overwrite=true\`。
3. 修改类 op：\`set\`（改属性）/ \`add\` / \`remove\` / \`move\` / \`swap\` / \`batch\`（3 处以上修改优先 batch + commands）；**禁止**用 Markdown 重建冒充编辑。
4. 不确定元素/属性写法时用 \`op="help"\` 查 schema（如 \`op="help", type="comment", verb="add"\` 返回 JSON 属性表；不修改文件、不需另存副本）。
5. 工具在变更后自动 \`save\` 并做 OOXML 结构校验；失败会删除副本、保留原文件。复杂版式再按 \`office-verify\` / \`office-render\` 抽查；变更类操作可传 \`visual_check=true\` 自动渲染第 1 页并附图（缺引擎会如实提示未执行）。
6. 缺 officecli 会返回环境不可用：如实告知并建议安装 officecli（或改用 doc_generate 重建，但必须说明不会保留原格式）。

## 复杂元素配方（经 office:edit 透传 officecli；先 help 再 add）
- docx：批注 \`parent=/body/p[N], type=comment, props={text, author}\`；脚注 \`type=footnote, props={text}\`；页眉/页脚 \`parent=/, type=header|footer, props={text}\`；自定义样式 \`parent=/styles, type=style, props={id, name, type:"paragraph", bold:true, ...}\`；图表 \`parent=/body/p[N], type=chart, props={chartType:"column", data:"系列名:10,20,30"}\`。
- pptx：演讲者备注 \`parent=/slide[N], type=notes, props={text}\`；图表 \`parent=/slide[N], type=chart, props={chartType:"column", data:"系列名:10,20,30"}\`；表格/文本框用 \`type=table|textbox\`（属性查 help）。
- xlsx：单元格批注 \`parent=/<工作表名>, type=comment, props={ref:"B2", text, author}\`；图表 \`parent=/<工作表名>, type=chart, props={chartType:"column", dataRange:"<表名>!A2:B3"}\`（单列 range 需显式传 \`categories\` 或含值列）；条件格式/数据验证等按 help 查类型。
- 这些操作可用 \`op="query", selector="comment|footnote|chart|notes|header|footer"\` 复核；officecli 失败返回的具体原因在错误文本里，按提示修正 props 后重试。

## 保真边界
- 未改内容/样式/公式/图表/备注的保留依赖 officecli 能力；不要假设 Markdown 读取结果等同原文件结构。
- 编辑失败不覆盖原文件；副本校验失败不交付。

## 交付
- 产物默认落 \`~/.pyapp/output/\`，不自动进入项目成果面板；项目交付物用 \`write_project_file\`（优先 \`source_file\`）写入该项目 output/。
- 收尾给出：产物路径、原文件未改说明、执行的 op 与校验结果；中间脚本不写进交付说明。`,
        },
      ];
    },
  },
];

/**
 * 内置技能名清单（**文档一致性门禁的唯一事实源**，2026-12-08）。
 *
 * `scripts/lint-skill-docs-parity.ts` 与用例据此校验：
 * `app/docs/SKILLS.md` / `app/docs/插件系统/skills.md` 的 `SKILL_LIST` 标记必须与它一致。
 */
export const BUNDLED_SKILL_NAMES: readonly string[] = bundledSkills.map(
  (s) => s.name
);

/**
 * 内置技能加载器
 */
export class BundledSkillLoader extends SkillLoader implements SkillProvider {
  readonly name = 'bundled';

  /**
   * 列出内置技能候选（locator = Skill 本体）
   */
  async list(): Promise<SkillCandidate[]> {
    return toCandidates(await this.loadSkills(), PROVIDER_RANK.BUILTIN);
  }

  /**
   * 按候选返回完整技能（当前全量加载，直接返回 locator）
   */
  get(candidate: SkillCandidate): Promise<Skill | undefined> {
    return Promise.resolve(candidate.locator as Skill);
  }

  /** 无内部缓存，预留契约 */
  invalidate(): void {
    // 当前加载器无缓存，无需失效
  }

  async loadSkills(): Promise<Skill[]> {
    const loaded = bundledSkills.map(
      (def): Skill => ({
        name: def.name,
        description: def.description,
        aliases: def.aliases,
        allowedTools: def.allowedTools || [],
        argumentHint: def.argumentHint,
        whenToUse: def.whenToUse,
        routingHint: def.routingHint,
        pack:
          def.pack ??
          (def.name === 'doc-workflow' || def.name.startsWith('office')
            ? 'office-doc'
            : undefined),
        examples: def.examples,
        userInvocable: def.userInvocable ?? true,
        disableModelInvocation: false,
        contentLength: 0,
        progressMessage: '',
        source: SkillSource.BUILTIN,
        loadMethod: SkillLoadMethod.EMBEDDED,
        loadedFrom: 'bundled',
        isHidden: !(def.userInvocable ?? true),
        impl: {
          kind: 'prompt',
          getPromptForCommand: (args: unknown, toolUseContext: unknown) =>
            def.getPromptForCommand(args as string, toolUseContext),
        },
      })
    );
    logger.info('BundledSkillLoader.loadSkills', { count: loaded.length });
    return loaded;
  }

  getSource(): SkillSource {
    return SkillSource.BUILTIN;
  }
}
