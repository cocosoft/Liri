---
alwaysApply: false
description: README 中英双语维护规则（同步、单一事实源、版本/数字/链接与门禁，防文档漂移）
---
# README 维护规则 / README Maintenance Rules

> 规则格式：`[RM-ID] [强制级别] 描述`。强制级别：**MUST**（违反即阻断）/ **SHOULD**（需说明理由）。
>
> 适用范围：仓库根目录 `README.md`（默认英文）与 `README.zh-CN.md`（中文）；模块级 `README.md` 与 `app/docs/` 的分工见 [architecture.md §4.4](./architecture.md)。

---

## §1 双文件契约

**RM01 [MUST] 语言分工与语言切换**

- `README.md` 是 GitHub 首页默认展示的**英文版**；`README.zh-CN.md` 是**中文版**；两份都必须入库。
- `.gitignore` 的 `/*.md` 规则下必须保留 `!/README.md` 与 `!/README.zh-CN.md` 两个例外；若调整忽略规则导致其中一份被忽略，门禁与 CI 都无法阻止漂移。
- 两份文件顶部同一位置保留语言切换行，格式固定：
  - `README.md`：`English | [简体中文](README.zh-CN.md)`
  - `README.zh-CN.md`：`[English](README.md) | 简体中文`
- 禁止只存在其中一份，或在另一份里删除语言切换入口。

**RM02 [MUST] 同提交同步修改（内容一致）**

任何一份 README 的内容变更，必须在**同一次提交**中同步另一份；不允许只改一份。

两份文件必须保持一致的内容包括：

- 章节顺序与标题层级；
- 段落结构、列表条目、表格数量与行列数；
- 代码块数量、位置与语言标记（`bash` / `text` / `ts` 等），以及命令、路径、配置示例；
- 图片与本地链接目标（路径、锚点指向各自语言的对应标题）；
- 所有数字（工具 / 通道 / 模块 / 文档 / 评测语料数量、版本号、阈值、默认值）；
- 默认安全声明、能力状态、已知限制、版本更新摘要等事实性表述。

允许不同的只有：自然语言译文、语言切换链接本身。译文不得增删事实、限定词或免责声明。

**RM03 [MUST] 结构指纹门禁**

`app/scripts/check-readme-links.ts` 除检查本地链接外，还比对两份 README 的结构指纹：

- 标题层级序列（`#` 数量序列，按出现顺序）；
- 表格行数；
- 代码块语言标记序列；
- 本地链接目标集合（排序后；排除语言切换链接）。

任一不一致即退出码 1 并列出差异。新增/删除章节、表格行、代码块、链接时，必须同步另一份文件。

---

## §2 单一事实源（禁止双源维护）

**RM04 [MUST] 事实来源分工**

| 内容 | 权威事实源 | README 应写什么 |
|------|-----------|----------------|
| 工具 / 通道 / 模块 / 文档 / 评测语料计数 | `STATUS.md`（`cd app && bun run gen:status` 生成） | 只引用 `STATUS.md`，不手工维护第二份数字 |
| 完整版本历史 | `CHANGELOG.md` | 只保留最新版本摘要 + 指向 `CHANGELOG.md` 的链接 |
| 安装、部署、工具、渠道、协议等使用细节 | `app/docs/**` | 概览摘要 + 链接，不整段复制 |
| 版本管理 / 发布流程 | [versioning.md](./versioning.md) | 当前版本号 + 语义化版本摘要 |
| 默认开关 / 安全默认值 / 阈值 / 已知限制 | 对应源码、`.env.example`、`STATUS.md` 等可核对源 | 与事实源逐项对照后更新，禁止凭记忆修改 |

禁止：

- 把 `CHANGELOG.md` 完整历史复制进 README（双源必然漂移）；
- 在 README 手写与 `STATUS.md` 冲突的工具 / 通道 / 模块 / 文档数量；
- 把 `app/docs/**` 的长篇内容重复复制到 README 后只维护其中一处。

**RM05 [MUST] 模块计数口径（packages）**

- packages 模块数使用口径 **M-B**（被 `@modules/*` 别名指向的包），唯一计算入口为 `scripts/lib/packageCounts.ts`；
- `app/scripts/check-readme-counts.ts` 会同时校验中英文 README 的标题行数字、紧随其后的包名清单条目数，以及 `STATUS.md` 的 `<!-- PKG-COUNT-MB:N -->` 区块；
- 修改 packages 结构或模块清单后：先重跑 `cd app && bun run gen:status` 更新 `STATUS.md`，再同步两份 README 的模块计数与清单；
- 工具 / 通道 / 文档等其它计数：先重跑 `gen:status`，再同步 `STATUS.md` 与两份 README 中的引用文字。

---

## §3 常见修改场景

**RM06 [MUST] 版本发布**

1. 按 [versioning.md §四](./versioning.md) 升级版本并追加 `CHANGELOG.md` 本版段落；
2. 运行 `bun run scripts/sync-version.ts`：脚本会同时更新两份 README 的 badge 版本号与当前版本（`Current version: **vX.Y.Z**` / `当前版本：**vX.Y.Z**`）；
3. 手动同步两份 README 的「Release notes / 版本更新记录」：**只保留最新一版摘要**并指向 `CHANGELOG.md`，两份都要改；
4. 运行 `bun run version:check` 与 §4 的 README 门禁。

**RM07 [MUST] 能力、默认值、限制变化**

- 修复某条「Known limitations / 已知限制」或调整默认开关 / 安全默认表时，同一提交更新两份 README 的对应表格与条目；禁止一份已删旧值、另一份仍保留；
- 「Secure by default / 默认安全」表格中的每项默认值必须与代码、`.env.example` 等事实源可核对；无法稳定在 README 维护的细节改为链接到事实源，不保留易过期的复述；
- 评测、性能、语料数量等数字变化时先更新事实源，再同步两份 README，禁止只改一侧。

**RM08 [MUST] 文档移动、重命名与链接**

- 移动、重命名、删除 `app/docs/**` 或其他被 README 引用的文件时，同一提交更新两份 README 中的路径与链接文本；
- 本地链接必须指向仓库内真实存在的文件或目录；外链与纯锚点除外；
- 标题变化时同步本文件内导航锚点（导航只使用本文件内的锚点）。

---

## §4 验证门禁（提交前必须全绿）

```bash
cd app
bun run scripts/check-readme-counts.ts
bun run scripts/check-readme-links.ts
bun run lint:doc-code
bun run lint:doc-alias
cd ..
node scripts/check-version-consistency.js
```

- `check-readme-links.ts`：中英文 README 本地链接 0 断链 + 结构指纹一致；
- `check-readme-counts.ts`：中英文 README 的 packages 模块口径与 `STATUS.md` 一致；
- `lint:doc-code`：文档代码引用与事实一致性检查；
- `check-version-consistency.js`：两份 README 的 badge / 当前版本与版本文件一致；
- `check-readme-counts` / `check-readme-links` / `lint:doc-code` / `lint:doc-alias` 由 `.github/workflows/doc-gate.yml` 在 CI 执行，`check-version-consistency.js` 由 `.github/workflows/ci.yml` 执行；失败必须修复根因，**禁止跳过、豁免或只改一份文件绕过**（AR-3）；
- 若修改了上述校验脚本自身，还需运行对应单测（如 `cd app && bun test tests/scripts/readmeLinks.test.ts`）并同步 `AGENTS.md` 的规则文件计数。

---

## §5 高发漂移场景对照

| ❌ 禁止 | ✅ 正确做法 |
|---------|-----------|
| 只改 `README.md`，忘记 `README.zh-CN.md` | 同一次提交同步两份，并跑 `check-readme-links.ts` 校验结构一致 |
| 直接在 README 改工具 / 通道 / 模块数字 | 先 `gen:status` 更新 `STATUS.md`，再同步两份 README 引用 |
| 把 `CHANGELOG.md` 全史复制到 README | README 只留最新版摘要 + 链接 |
| 修了限制 / 默认值但 README 仍写旧值 | 同提交更新两份 README，并对照代码 / `.env.example` |
| 文档改名后只改一种语言的链接 | 两份同时更新并跑链接门禁 |
| 新增双语 README 但 `.gitignore` 拦住其中一份 | 检查 `.gitignore` 保留两份例外，确认 `git ls-files` 可追踪 |
| 为了通过门禁手动删表格行 / 代码块只改一份 | 同步另一份相同结构；门禁只校验结构一致，事实一致性仍需人工核对事实源 |

---

## §6 与现有规则的关系

| 现有资产 | 关系 |
|---------|------|
| [versioning.md](./versioning.md) | 版本发布流程与版本号同步；本规则补齐双语 README 的同步与事实源约束 |
| [architecture.md §4.4](./architecture.md) | 模块级 `README.md` 与 `app/docs/` 的分工；本规则只管仓库根目录双语 README |
| `app/scripts/check-readme-links.ts` | 本地链接 + 结构指纹门禁 |
| `app/scripts/check-readme-counts.ts` | packages 模块计数与清单口径门禁 |
| `scripts/sync-version.ts` / `scripts/check-version-consistency.js` | 中英文 README 版本号自动同步与校验 |
| `.github/workflows/doc-gate.yml` | 文档门禁 CI 入口 |
