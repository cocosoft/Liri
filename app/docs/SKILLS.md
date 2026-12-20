# Liri 技能系统帮助文档

本文档介绍 Liri 中技能系统的来源、内置技能清单和使用方法。

---

## 技能系统概述

技能（Skill）是预定义的提示词指令模板，指导 Agent 完成特定任务。技能内容仅作为提示词注入 LLM 上下文，**不执行系统命令**。

技能有三个来源，物理目录隔离：

| 来源 | 位置 | 说明 |
|------|------|------|
| **内置** | 程序化定义（BundledSkillLoader） | 系统预定义 22 个核心技能，不可删除（以 `BUNDLED_SKILL_NAMES` 为准） |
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

## 内置技能详解（22 个）

<!-- SKILL_LIST: debug,loop,simplify,remember,verify,batch,stuck,update-config,skillify,skill-creator,doc-workflow,office-inventory,office-generate,office-verify,office,office-docx,office-xlsx,office-pptx,office-render,office-recalculate,office-export-pdf,office-edit -->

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

**描述**: 按「大纲 → 内容+配图 → 成稿 → 验收」四阶段生成图文混编文档，支持 docx/pptx/html；需要 PDF 时先成稿再经 `file_convert(target_format="pdf")` 导出。

**使用场景**: 做周报、PPT、方案、会议纪要等职场文档。

**说明**: 阶段①必须等待用户确认大纲；阶段②用 `image_generate` 处理配图占位；阶段③调用 `doc_generate` 成稿；阶段④调用 `office-verify` 或按其步骤用真实工具验收。PPT 额外约束：标题 ≤6 字、每页 ≤3 要点、16:9。

**示例**:
```bash
/skill doc-workflow "做一份 2026 年 Q4 项目周报，docx"
```

---

### 12. office-inventory - 办公能力盘点

**描述**: 盘点 Liri 办公能力（生成/转换/渲染/PDF 导出/重算/画布/邮件/日历），输出工具、边界与推荐路径。

**使用场景**: 用户问"你能做什么办公能力/办公模块现状/如何优化/与 DSH 对比"。

**说明**: 硬约束 ≤5 次工具调用、≤2k tokens；只读 `app/docs/SKILLS.md` 与 `packages/tool-office/src/tool-office/index.ts` 两个事实源，禁止逐目录翻代码；必须列出未实现项。注意 `pdf` 工具仅支持生成（extract/info 本构建不可用），读取 PDF 用 `doc_inspect` / `media_pdf_extract` / `file_read`。

**示例**:
```bash
/skill office-inventory "盘点文档生成与格式转换能力"
```

---

### 13. office-generate - 办公文档生成规范

**描述**: 按格式规范生成 docx/xlsx/pptx/html，包含模板、配图、保真限制说明与收尾验收；PDF 需生成后经 `file_convert` 导出。

**使用场景**: 用户要求生成周报/PPT/方案/纪要/报告。

**说明**: 需要分阶段打磨时复用 `doc-workflow`；配图失败保留占位符并说明；`officecli` 不可用时走原生回退（支持标题/列表/粗斜体/表格/图片/公式/多页，不支持目录/页眉页脚/图表/合并单元格/多工作表），必须如实告知限制。产物默认落 `~/.pyapp/output/`，项目交付物用 `write_project_file`。

**示例**:
```bash
/skill office-generate "做一份技术方案 pptx，面向管理层"
```

---

### 14. office-verify - 文档机械验收

**描述**: 对生成的 docx/xlsx/pptx/pdf 做机械验收：存在性、结构/页数、渲染、内容抽查与 PDF 导出校验。

**使用场景**: 任何文档生成完成后，或用户质疑版式/产出质量时。

**说明**: 优先用真实工具：`doc_inspect` 查结构/页数、`document_render` 渲染抽查、`file_read` 抽查内容、`file_convert(target_format="pdf")` 校验导出；仅当工具不可用时才用 `bash` 的 `soffice`/`pdftoppm` 作为 fallback 并标注。依赖不可用时结论只能是"无法验证"，**不得判 PASS**。结论仅允许 PASS / FAIL / 无法验证，并附证据与可照抄的修复命令。

**示例**:
```bash
/skill office-verify "output/项目周报.docx"
```

---

### 15. office - 办公文档路由

**描述**: 办公文档统一入口：按格式与操作路由到 `office-docx` / `office-xlsx` / `office-pptx` / `office-render` / `office-recalculate` / `office-export-pdf`，并指向 `doc-workflow`、`office-generate`、`office-inventory`、`office-verify`。

**使用场景**: 用户提到 Word/Excel/PowerPoint/PDF 等办公文档的创建、渲染、重算或导出时作为第一跳。

**说明**: 统一交付边界：产物默认落 `~/.pyapp/output/`、不自动进入项目成果面板，项目交付物用 `write_project_file`；中间脚本/临时预览图不进交付说明；渲染/导出/重算引擎优先 LibreOffice Kit（已安装于 `~/.pyapp/tools/libreoffice-kit` 或环境变量 `LIRI_LIBREOFFICE_KIT_CLI` 指定），否则回退本机 LibreOffice（`soffice`），都缺时不得判 PASS。安装 Kit 需用户明确同意（`npm install --ignore-scripts --prefix ~/.pyapp/tools/libreoffice-kit @deepseek-ai/libreoffice-kit@0.1.5`；运行时需 Node/Bun，Windows 另需 VC++ v14，Linux 走 WASM 且需系统可用字体）。

**示例**:
```bash
/skill office "把这个 Markdown 转成 Word 并导出 PDF"
```

---

### 16. office-docx - Word 文档

**描述**: 创建 Word（.docx）文档：内容组织、模板、配图、保真边界与验收。

**使用场景**: 生成或排版 Word 文档（周报/方案/纪要/报告）。

**说明**: 用 Markdown 组织内容并调用 `doc_generate(type="docx")`；内容长时用 `content_file`；原生回退支持标题/列表/粗斜体/表格/图片，不支持目录/页眉页脚/图表；需要 PDF 用 `office-export-pdf`。

**示例**:
```bash
/skill office-docx "生成一份含表格和配图的项目方案"
```

---

### 17. office-xlsx - Excel 表格

**描述**: 创建 Excel（.xlsx）表格：Markdown 表格转工作表、表头/数值/公式、公式重算与校验。

**使用场景**: 生成 Excel 数据报表或需要公式重算。

**说明**: 首行表头、一列一字段、避免合并单元格；公式写成 `=SUM(...)`；需要缓存值时用 `office-recalculate`（`file_convert(target_format="xlsx")`）。原生回退为单工作表且无合并单元格。

**示例**:
```bash
/skill office-xlsx "生成带 SUM 公式的销售统计表"
```

---

### 18. office-pptx - PowerPoint 演示文稿

**描述**: 创建 PowerPoint（.pptx）演示文稿：分页、要点精炼、配图、16:9 与验收。

**使用场景**: 生成 PPT/演示文稿/汇报材料。

**说明**: 用 `---` 分页并调用 `doc_generate(type="pptx")`；标题 ≤6 字、每页 ≤3 要点、≥80% 配图意图；用 `document_render` 抽查版式（Office 优先 LibreOffice Kit，回退本机 LibreOffice）；原生回退不支持图表/备注/母版/切换动画。

**示例**:
```bash
/skill office-pptx "做一份 10 页的季度总结 PPT"
```

---

### 19. office-render - 文档渲染

**描述**: 渲染文档页面为图片以检查版式：PDF 走内置渲染；Office 优先 LibreOffice Kit，未安装则回退本机 LibreOffice。

**使用场景**: 用户询问版式、图表、图片、空白页、字体，或文本不足以回答版式问题时。

**说明**: 调用 `document_render`（单次最多 20 页，dpi 72-300）；xlsx/docx/pptx 的页码按转换后 PDF 的页序选择；仅当 LibreOffice Kit 可用时，xlsx 支持按 `sheet` 名与可选 `range`（如 A1:D20）直接渲染 PNG；旧格式 doc/xls/ppt 与 odt/ods/odp 在引擎可用时同样可渲染；空白/全透明渲染图视为失败并停止，不得声称渲染成功；缺 LibreOffice Kit/LibreOffice 返回"无法验证"，不得 PASS；渲染图是临时产物，不进入交付说明。

**示例**:
```bash
/skill office-render "渲染这份 PPTX 的前 3 页"
```

---

### 20. office-recalculate - xlsx 公式重算

**描述**: 重算 .xlsx 公式缓存值：通过 `file_convert(target_format="xlsx")` 调用 LibreOffice Kit（优先）或本机 LibreOffice 重算并保留公式。

**使用场景**: 生成的 xlsx 含公式但缺少缓存值，或修改输入后需要刷新计算结果。

**说明**: `.xls/.ods` 在 LibreOffice Kit 可用时也可重算；缺 LibreOffice Kit/LibreOffice 时如实返回"无法重算"，不得把公式替换成常量或把旧缓存当新结果；失败不覆盖目标、不产生半成品。

**示例**:
```bash
/skill office-recalculate "重算 ~/.pyapp/output/销售统计.xlsx 的公式"
```

---

### 21. office-export-pdf - Office 导出 PDF

**描述**: 将 docx/xlsx/pptx（及旧格式 doc/xls/ppt/odt/ods/odp）导出为 PDF：通过 `file_convert(target_format="pdf")` 调用 LibreOffice Kit（优先）或本机 LibreOffice，保持原版式。

**使用场景**: 把 Word/Excel/PPT 转成 PDF 或需要 PDF 交付物。

**说明**: 校验产物非空、以 `%PDF-` 开头且页数 > 0；缺 LibreOffice Kit/LibreOffice/损坏/加密时返回明确错误；**导出成功 ≠ 视觉验收通过**，需结合 `office-verify` / `office-render` 抽查版式。

**示例**:
```bash
/skill office-export-pdf "把 ~/.pyapp/output/季度总结.pptx 导出为 PDF"
```

---

### 22. office-edit - 既有文档局部编辑

**描述**: 局部编辑既有 docx/xlsx/pptx：通过 `office:edit` 复用本机 officecli 的 get/query/set/add/remove/move/swap/batch，默认另存新文件不覆盖原文件。

**使用场景**: 用户要求修改既有文档的局部内容/样式/结构，而非从 Markdown 重新生成。

**说明**: 定位使用 1-based 节点路径（docx `/body/p[1]`、pptx `/slide[1]/shape[2]`、xlsx `/<工作表名>/A1`，工作表名以实际根节点为准）；默认复制原文件到 `~/.pyapp/output/<name>-edited.<ext>` 仅编辑副本，原文件永不修改；变更后自动 save + OOXML 校验，失败删除副本；缺 officecli 返回 `env_unavailable`，禁止用 Markdown 重建冒充编辑。

**示例**:
```bash
/skill office-edit "把 ~/.pyapp/output/方案.docx 第一段标题改成 Q4 总结并另存"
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
  "name": "demo-render",
  "version": "1.0.0",
  "description": "示例可执行技能包（与内置提示词技能 office-render 不同名）",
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
