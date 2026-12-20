---
description: 版本管理规范。适用于版本号规划、发布流程、版本升级等场景。
---

# 版本管理规范 / Versioning Management

> 基于语义化版本（SemVer）原则，适配 Liri 多语言多包的实际结构。
> 每次发布严格按此规则执行，非经协商不得越级跳版本。

## 一、版本号格式

```
v<主版本>.<次版本>.<修订号>
```

由三段非负整数组成，例如 `v0.1.0`、`v0.1.23`、`v0.2.0`、`v1.0.0`。

## 二、版本升级规则

### 2.1 阶段定义

当前处于 **v0.x 快速迭代阶段**（正式发布 API 稳定版之前）。

| 阶段 | 版本范围 | 策略 |
|------|---------|------|
| 快速迭代 | v0.x.y | 每月升次版本，按需升修订号 |
| 稳定版 | v1.x.y | 严格遵循语义化版本 |

### 2.2 升级触发条件

| 版本位 | 何时升级 | 示例 |
|--------|---------|------|
| **修订号** | Bug 修复、文档更新、小重构、日常合并 | `0.4.1` → `0.4.2` |
| **次版本** | 每月迭代发版、新增功能、新通道接入、架构重构 | `0.4.1` → `0.5.0` |
| **主版本** | Plugin SDK 不兼容、ACP 协议破坏性变更、配置/数据格式破坏性变更 | `0.x.x` → `1.0.0` |

### 2.3 发版节奏

```
修订号 — 按需升，每次发版 +1
次版本 — 每月/每迭代 +1（修订号归零）
主版本 — 达到 v1.0.0 标准时一次性从 0.x.x 跳到 1.0.0
```

### 2.4 禁止行为

- ❌ 不要每次 commit 改版本号 — 只在发版时改
- ❌ 不要靠堆修订号来进位次版本 — 有功能迭代就主动升次版本
- ❌ 不要用次版本号堆到 10 来进位主版本 — 主版本只代表兼容性断裂

## 三、版本文件清单

所有组件版本号必须保持一致，每次升级统一更新以下 **6 个版本文件 + 2 个 Rust 锁文件的根包版本**，并**强制同步双语 README（`README.md` 英文默认 + `README.zh-CN.md` 中文）**（不得只改其一；维护规则见 [readme-maintenance.md](./readme-maintenance.md)）：

| 组件 | 版本文件 | 版本字段 |
|------|---------|---------|
| 后端核心 | `app/package.json` | `version` |
| 后端原生模块 | `app/native/package.json` | `version` |
| 后端 Rust 模块 | `app/native/Cargo.toml` | `[package] version` |
| 后端 Rust 锁文件 | `app/native/Cargo.lock` | 根包 `liri-native` 的 `version` |
| 前端客户端 | `client/package.json` | `version` |
| Tauri 配置 | `client/src-tauri/tauri.conf.json` | `version` |
| Tauri Rust 模块 | `client/src-tauri/Cargo.toml` | `[package] version` |
| Tauri Rust 锁文件 | `client/src-tauri/Cargo.lock` | 根包 `liri_client` 的 `version` |
| 项目主页（英文默认） | `README.md` | **三处必须同步**：① badge URL 版本号（`badge/version-X.Y.Z-blue`）；②「Version」下的「Current version: **vX.Y.Z**」；③「Release notes」**仅保留最新一版摘要**并指向 `CHANGELOG.md` |
| 项目主页（中文） | `README.zh-CN.md` | 与英文版保持内容一致，**同样三处同步**：① badge URL 版本号（`badge/version-X.Y.Z-blue`）；②「📋 版本」下的「当前版本：**vX.Y.Z**」；③「🚀 版本更新记录」**仅保留最新一版摘要**并指向 `CHANGELOG.md` |
| 更新日志 | `CHANGELOG.md` | **版本变更的完整历史（单一事实源）**：每次发版**追加**本版段落（最新在上）；历史条目为 2026-10-05 由 README 原「版本更新记录」17 条**逐字迁移**，不改写；**补录条目须带「（git 历史补录）」标记**（约定见下方） |

> **强制要求（2026-10-04 用户明确）**：版本升级时**必须同步双语 README（`README.md` / `README.zh-CN.md`）** —— 两份各自的 badge / 当前版本 / 最新版摘要**三处缺一不可**（v0.4.58 起执行；2026-12-20 起覆盖中英双语）。
>
> **单一事实源分工（2026-10-05 用户裁定）**：`CHANGELOG.md` 为**完整历史**的权威落点；两份 README 的版本更新记录**只留最新一版 + 指向链接** ⇒ **不得两处重复维护同一份条目**（避免双源漂移，CS01；双语规范见 [readme-maintenance.md](./readme-maintenance.md)）。
> ⚠️ 本文 §四 原引用的 `RELEASE.md` **在仓内不存在**（该链接指向旧目录 `E:/PY/CODES/Liri/`）⇒ 已改为以本文件 §四 为准。

### 3.1 「（git 历史补录）」标记约定（2026-10-06 用户要求）

**背景**：`v0.4.62` 时本文件仅覆盖 18 个版本 tag（`v0.2.0` + `v0.4.37` 起），大量旧版本（自 `v0.1`）当年未记录 ⇒ 需按 **tag 区间的真实提交** 补录。补录条目与「逐字迁移」条目**来源不同**，必须可区分。

1. **正常发版条目**：沿用 README 原写法（`#### vX.Y.Z (日期)` + 摘要 + `- ✅` 列表），**不得**加补录标记。
2. **历史补录条目** 三条**同时**满足：
   - 标题后缀「**（git 历史补录）**」；
   - 段落首行给出**事实统计** `> 实质提交 **N** 条：feat x · fix y · …` —— N 与各类型计数由 `git log --no-merges --pretty=%s <prev>..<tag>` 统计，**非估计、非编造**；
   - 文件头部（`## [未发布]` 上方）存在**补录说明段**：来源（tag 区间的真实提交）、归纳口径、与「逐字迁移」条目的**来源区分**声明、本次补录的**版本数与提交总数**。
3. **红线（CS04/CS06）**：要点**必须取自真实 commit subject**（允许去噪、去重、截断、排序）—— ❌ 禁止改写为发布文案、❌ 禁止编造或"补全"当时并不存在的功能。
4. **顺序**：全文件统一按**版本号降序**（最新在上）；版本号数值相等时视**更具体者更大**（`v0.1.0 > v0.1`）。
5. **异常如实**：tag 日期与版本号倒挂（如 `v0.1.0` 日期晚于 `v0.1.1`）**必须在说明段标注**，❌ 禁止擅自"修正"顺序或日期。
6. **工具**：生成脚本为**一次性工具**，❌ 不得入库（置仓库外，或提交前删除）；❌ 不得用脚本**改动/覆盖既有条目**（只追加缺失版本）。
7. **粒度**：精炼版每版最多 **6** 条要点，超出部分以 `- …（另有 N 条实质提交，详见 \`git log <prev>..<tag>\`）` 指引代替；如需全录须另立专项并评估文件规模影响。

## 四、发布流程

```bash
# 1. 改版本号：app/package.json 的 version = "X.Y.Z"
# 2. 同步到所有版本文件（6 个版本文件 + 2 个 Rust 锁文件根包 = 8 处；推荐 `bun run scripts/sync-version.ts`）
#    —— 该脚本同时写入中英文 README 的 ① badge 与 ②「当前版本 / Current version」，故这两处无需手改
# 3. 写 CHANGELOG.md：在「## [未发布]」之后**新增本版段落**（最新在上）   ← 完整历史（单一事实源）
# 4. 同步中英文 README（README.md / README.zh-CN.md）的版本更新记录：**只留最新一版摘要**（旧条目不再在 README 累积；完整历史看 CHANGELOG.md）
# 4.1 跑 README 门禁：`check-readme-counts` / `check-readme-links` / `check-version-consistency`（规则见 readme-maintenance.md）
# 5. 校验：`bun run version:check`（6 个 JSON/TOML 版本文件必须一致）
# 6. git commit -m "chore: bump version to vX.Y.Z"
# 7. git tag -a "vX.Y.Z" -m "Release vX.Y.Z"
# 8. git push && git push origin vX.Y.Z
# 9. GitHub Actions 自动构建 Release
```

> 详细操作以**本文**为准；原引用的 `RELEASE.md` 在仓内**不存在**（链接指向旧目录 `E:/PY/CODES/Liri/`）。
>
> **发布说明固定项**：每个 tag 的发布说明必须包含「默认安全演练 + 评测摘要」（固定格式，P2）—— 在 `app/` 下运行 `bun run release:notes`（现场执行 `security:demo` 并读取最近一份 `dev_docs/evals/eval-*.json`；无报告时如实写「未运行」，不编造数据），把输出原样粘贴到 Release 正文；也可 `--eval-report=<path>` 指定报告、`--out=<path>` 落盘。安全演练失败或缺少结果行时脚本非零退出，不输出假摘要。

## 五、v0 → v1 的退出条件

满足以下任一条件时升主版本到 1.0.0：

- Plugin SDK 有外部使用者
- ACP 协议被外部项目集成
- 配置格式连续 3 个月无破坏性变更
- 项目正式对外发布

## 六、版本号查看

```bash
# 查看当前版本
node -e "console.log(require('./app/package.json').version)"

# 查看所有 tags（按版本排序）
git tag --sort=-version:refname

# 查看两个版本间的提交
git log --oneline --no-decorate v0.1.0..HEAD
```
