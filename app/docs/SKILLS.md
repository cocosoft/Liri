# Liri 技能系统帮助文档

本文档介绍 Liri 中技能系统的来源、内置技能清单和使用方法。

---

## 技能系统概述

技能（Skill）是预定义的提示词指令模板，指导 Agent 完成特定任务。技能内容仅作为提示词注入 LLM 上下文，**不执行系统命令**。

技能有三个来源，物理目录隔离：

| 来源 | 位置 | 说明 |
|------|------|------|
| **内置** | 程序化定义（BundledSkillLoader） | 系统预定义 14 个核心技能，不可删除（以 `BUNDLED_SKILL_NAMES` 为准） |
| **用户** | `~/.pyapp/skills/<name>/SKILL.md` | 用户手工创建的自定义技能 |
| **第三方** | `~/.pyapp/skills/vendor/<name>/` | 从 ClawHub 市场安装的技能 |

### 技能管理命令

```bash
# 查看技能列表
/skill list

# 查看技能详情
/skill info <skill_name>

# 启用/禁用技能
/skill enable <skill_name>
/skill disable <skill_name>

# 重新加载技能
/skill reload
```

---

## 内置技能详解（14 个）

<!-- SKILL_LIST: debug,loop,simplify,remember,verify,batch,stuck,update-config,skillify,skill-creator,doc-workflow,office-inventory,office-generate,office-verify -->

### 1. debug - 调试诊断

**描述**: 开启会话调试日志并帮助诊断问题。

**使用场景**: 当需要分析调试日志或错误信息时使用。

**示例**:
```bash
/skill debug "TypeError: Cannot read property 'name' of undefined"
```

---

### 2. loop - 定时循环

**描述**: 按固定间隔重复执行提示词或斜杠命令（如 `/loop 5m /foo`）。

**使用场景**: 当需要轮询状态、定时重复执行任务时使用。

**示例**:
```bash
/skill loop "每隔5分钟检查一次服务状态"
```

---

### 3. simplify - 代码简化

**描述**: 简化并解释复杂代码。

**使用场景**: 当需要理解或简化复杂代码时使用。

**示例**:
```bash
/skill simplify "const result = items.filter(i => i.active).map(i => i.value).reduce((a, b) => a + b, 0);"
```

---

### 4. remember - 信息记忆

**描述**: 记住信息供后续引用。

**使用场景**: 当需要存储关键信息用于后续任务时使用。

**示例**:
```bash
/skill remember "用户认证模块使用 JWT，密钥存储在环境变量中"
```

---

### 5. verify - 代码验证（LLM 指导）

**描述**: 验证代码变更并给出改进建议。

**说明**: 作为内置技能时，它是指导 LLM 审查代码的提示词模板；项目级的机械验证（编译检查、测试运行）由内置工具函数执行，不属于技能范畴。

**示例**:
```bash
/skill verify "审查这段代码的正确性和改进空间"
```

---

### 6. batch - 批量处理

**描述**: 批量处理多个文件或任务。

**使用场景**: 当需要对多个相似目标执行相同操作时使用。

**示例**:
```bash
/skill batch "将 project 目录下所有 .ts 文件的 console.log 替换为 logger.info"
```

---

### 7. stuck - 卡住求助

**描述**: 卡住时提供解决思路和下一步行动建议。

**使用场景**: 当遇到问题卡住、不确定如何继续时使用。

**示例**:
```bash
/skill stuck "我的代码报错 'Cannot find module'，不知道怎么解决"
```

---

### 8. update-config - 配置管理

**描述**: 用自然语言管理配置——权限、环境变量、hooks 等。

**使用场景**: 当需要修改应用配置时使用。

**示例**:
```bash
/skill update-config "将日志级别调整为 DEBUG"
```

---

### 9. skillify - 技能沉淀

**描述**: 把当前会话中的可复用流程沉淀为可复用技能。别名：capture / makeskill / 创建技能。

**使用场景**: 当完成了一个可重复的流程、想保存为技能时使用。

**示例**:
```bash
/skill skillify "把'新建 TypeScript 项目并初始化配置'的流程保存为技能"
```

---

### 10. skill-creator - 技能设计方法论

**描述**: 创建、编辑、改进、审查或重构 SKILL.md 文件，遵循经过验证的技能设计方法论。

**使用场景**: 当需要创建新技能、或希望按专业方法论设计/重构技能结构时使用。

**说明**: 提供技能设计核心原则（简洁优先 / 自由度匹配 / 渐进披露）、技能结构（SKILL.md + references + assets）、命名规范与完整创建流程。技能在 Liri 中仅作提示词注入，不执行 shell/Python 脚本；创建的用户技能写入 `~/.pyapp/skills/<name>/SKILL.md` 自动注册。

**示例**:
```bash
/skill skill-creator "帮我设计一个每周生成项目周报的技能"
```

---

### 11. doc-workflow - 分阶段文档工作流

**描述**: 按「大纲 → 内容+配图 → 成稿」三阶段生成图文混编文档，支持 docx/pptx/html/pdf。

**使用场景**: 做周报、PPT、方案、会议纪要等职场文档。

**说明**: 阶段①必须等待用户确认大纲；阶段②用 `image_generate` 处理配图占位；阶段③调用 `doc_generate` 成稿。PPT 额外约束：标题 ≤6 字、每页 ≤3 要点、16:9。

**示例**:
```bash
/skill doc-workflow "做一份 2026 年 Q4 项目周报，docx"
```

---

### 12. office-inventory - 办公能力盘点

**描述**: 盘点 Liri 办公能力（生成/转换/PDF/画布/邮件/日历），输出工具、边界与推荐路径。

**使用场景**: 用户问"你能做什么办公能力/办公模块现状/如何优化/与 DSH 对比"。

**说明**: 硬约束 ≤5 次工具调用、≤2k tokens；只读 `app/docs/SKILLS.md` 与 `packages/tool-office/src/tool-office/index.ts` 两个事实源，禁止逐目录翻代码；必须列出未实现项。

**示例**:
```bash
/skill office-inventory "盘点文档生成与格式转换能力"
```

---

### 13. office-generate - 办公文档生成规范

**描述**: 按格式规范生成 docx/xlsx/pptx/html，包含模板、配图、保真限制说明与收尾验收。

**使用场景**: 用户要求生成周报/PPT/方案/纪要/报告。

**说明**: 需要分阶段打磨时复用 `doc-workflow`；配图失败保留占位符并说明；`officecli` 不可用时走原生回退，必须如实告知"无目录/页眉页脚/图表/图片/复杂表格"的限制。

**示例**:
```bash
/skill office-generate "做一份技术方案 pptx，面向管理层"
```

---

### 14. office-verify - 文档机械验收

**描述**: 对生成的 docx/pptx/pdf 做机械验收：存在、可渲染、页数/非空、可选截图抽查。

**使用场景**: 任何文档生成完成后，或用户质疑版式/产出质量时。

**说明**: 尝试 `soffice --headless --convert-to pdf`；依赖不可用时结论只能是"无法验证"，**不得判 PASS**。结论仅允许 PASS / FAIL / 无法验证，并附证据与可照抄的修复命令。

**示例**:
```bash
/skill office-verify "output/项目周报.docx"
```

---

## 创建自定义技能

### 用户技能

在 `~/.pyapp/skills/<name>/SKILL.md` 创建 Markdown 文件（含 YAML front matter）：

```markdown
---
name: my-skill
description: 我的自定义技能
platform: all
user-invocable: true
---

# 技能指令...

1. 第一步...
2. 第二步...
```

写盘后应用**自动注册**（无需重启），删除文件自动移除。

### 第三方技能

从 ClawHub 市场安装的技能自动存储到 `~/.pyapp/skills/vendor/`，与用户技能物理隔离。安装/更新/卸载通过技能市场界面完成。

### 可执行技能包（默认关闭）

独立目录 `~/.pyapp/skills-executable/<name>/skill.json`，与提示词技能物理隔离（不注册进提示词技能列表）。开启方式：`EXECUTABLE_SKILLS=true`（或设置页功能开关）；清单查询：`GET /v1/skills/executable`。

开启后由 `skill_run` 工具在平台沙箱内执行入口脚本：风险档 `shell`（每次调用需审批）、cwd 固定为包根目录、只透传白名单环境变量、输出截断、超时强杀（默认 120s）。默认关闭时工具不注册。

```json
{
  "name": "office-render",
  "version": "1.0.0",
  "description": "渲染办公文档",
  "entry": "main.js",
  "runtime": "node",
  "permissions": ["file-write"],
  "assets": ["assets"]
}
```

校验规则：`name` 仅字母数字与 `.` `_` `-`；`entry`/`assets` 必须位于包目录内（含符号链接真实路径复核）；`runtime` 仅 `node` / `bun`（`.ts` 缺省为 `bun`）。

---

## 技能安全说明

- **技能不执行系统命令**：提示词技能仅作为提示词注入，Shell 执行永久禁用；可执行技能包只能经 `skill_run` 在平台沙箱内运行（默认关，逐次审批）
- **敏感技能需审批**：声明 `file-write` / `command` / `host-access` 等敏感能力的技能导入后默认"未启用"，需你显式审批
- **危险能力需确认**：技能含 shell / paths / allowed-tools / hooks 任一能力时，执行前必须经你确认
- **下载安全**：远程技能下载经过 SSRF 校验，拦截内网/元数据地址访问

---

**文档版本**: v2.1  
**最后更新**: 2026-12-08  
**适用版本**: Liri v7.10+
