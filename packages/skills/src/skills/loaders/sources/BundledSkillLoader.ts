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
      '分阶段生成图文混编文档（周报/PPT/方案/纪要）。按「大纲→内容+配图→成稿」三阶段执行，支持 docx/pptx/html/pdf。触发词：做份周报/做份PPT/生成方案/写文档/做报告。Generate documents in stages: outline → content+images → compose.',
    aliases: ['做文档', '做报告', '做PPT', '做周报', '生成文档'],
    routingHint:
      '做文档/做PPT/做周报/生成方案；办公能力盘点用 office-inventory',
    whenToUse:
      '用户要求生成图文混编文档时使用，特别是周报、PPT、方案、会议纪要等职场场景。当用户说"做份周报"、"做份PPT"、"生成方案"时触发。',
    allowedTools: ['doc_generate', 'image_generate', 'ask_user_question'],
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
1. 分析用户需求，确定文档格式（docx/pptx/html/pdf）和主题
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
3. 返回文件路径

### 阶段④：验收（2026-12-08）
1. 调用 \`office-verify\`（或至少执行其步骤）对产物做机械验收。
2. \`soffice\` 不可用时如实说明"无法验证"，**不得判 PASS**。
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

## 注意事项
- 流程级确认（大纲/图片）由本技能内部管理，不经过 DecisionGate
- 图片生成并发度建议 3-4，受 provider 速率限制
- 文件输出到 ~/.pyapp/output/ 目录`,
        },
      ];
    },
  },
  {
    name: 'office-inventory',
    description:
      '盘点 Liri 办公能力（生成/转换/PDF/画布/邮件/日历），给出工具、输入输出、边界与推荐路径。触发词：办公能力、能做什么、盘点、评估、office 模块现状。',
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
4. 必须单列"未实现/弱项"：既有文档读改、渲染验收、独立 xlsx/pptx 模块、邮件/日历是否注册为工具。
5. 结尾给出 3 条以内优化优先级（按影响/成本）。

## 已知事实（可直接引用，仍需用 tool_search 核实注册名）
- 生成：\`doc_generate\`（docx/xlsx/pptx/html，officecli 优先 + 原生回退）
- PDF：\`pdf\`（生成/提取）
- 转换：\`file_convert\`（docx/xlsx/xls/pptx/pdf/csv/epub/html/ipynb/outlook_msg/image/audio/rss/zip/plain_text）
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
      '按规范生成 docx/xlsx/pptx/html（周报/PPT/方案/纪要/报告），包含格式选择、模板、配图与保真限制说明。',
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
1. 明确格式（docx/xlsx/pptx/html/pdf）与受众；信息不足时用 \`ask_user_question\` 一次问清。
2. 需要分阶段打磨时，按 doc-workflow 执行：大纲 → 用户确认 → 内容+配图 → 成稿。
3. 配图：含 imageHint 的节点用 \`image_generate\` 生成；失败保留占位符并说明，不要伪造图片。
4. 调用 \`doc_generate\` 生成，返回文件路径与格式。
5. 生成后调用 \`office-verify\` 或至少执行其验收步骤。

## 格式约束
- pptx：标题 ≤6 字、每页 ≤3 要点、16:9、≥80% 页面标注配图意图。
- docx：标题层级清晰；表格用 Markdown 表格；不要依赖原生回退不支持的目录/页眉页脚/图表/图片。
- xlsx：首行表头；一列一字段；避免合并单元格（原生回退不支持）。
- html：自包含、可直接打开；本地预览用回环 HTTP，不要用 file://。

## 保真限制（必须如实告知）
- \`officecli\` 可用时走高保真路径。
- 不可用时走原生回退：**无目录、页眉页脚、图表、图片、复杂表格**；必须向用户说明这些限制。
- 文件输出到 \`~/.pyapp/output/\`。

## 收尾
- 给出：文件路径、格式、使用的模板、是否走回退、下一步可选项。`,
        },
      ];
    },
  },
  {
    name: 'office-verify',
    description:
      '对生成的 docx/pptx/pdf 做机械验收：文件存在、可渲染、页数/非空、可选截图抽查；无法验证时如实说明。',
    aliases: ['文档验收', '检查文档'],
    routingHint: '文档生成后的验收/渲染/页数检查',
    whenToUse: '任何文档生成完成后，或用户质疑产出质量/版式时使用。',
    argumentHint: '<文件路径>',
    allowedTools: ['bash', 'file_read', 'glob', 'pdf'],
    examples: ['验收 ~/.pyapp/output/季度总结.pptx'],
    userInvocable: true,
    async getPromptForCommand(args) {
      return [
        {
          type: 'text',
          text: `# 办公文档验收

待验收文件：${args || '（未指定，请先询问路径）'}

## 验收步骤（按顺序）
1. **存在性**：文件存在且大小 > 0；否则 FAIL。
2. **可渲染**：尝试
   \`soffice --headless --convert-to pdf --outdir <临时目录> <文件>\`
   - 若 \`soffice\` 不存在或转换失败：结论写"无法验证"并给出安装/替代建议，**不得判 PASS**。
3. **PDF 检查**：导出 PDF 存在、大小 > 0；能取页数时校验页数 > 0。
4. **可选抽查**：\`pdftoppm -png -r 96 <pdf> <前缀>\` 或用 ImageMagick 转 PNG，抽查图片非空/尺寸合理。
5. **内容抽查**：用 \`pdf\` 工具或 \`file_read\` 检查关键标题/段落是否存在。
6. 清理临时目录。

## 结论格式（只允许三种）
- PASS：附证据（文件大小、PDF 页数、抽查结果）。
- FAIL：附失败步骤 + 可照抄的修复命令/参数。
- 无法验证：说明缺少哪个依赖（如 soffice），以及用户可执行的安装命令。

## 禁止
- 不得在未渲染时判 PASS。
- 不得用"看起来没问题"代替证据。
- 不得删除用户原始文件；只清理临时产物。`,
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
