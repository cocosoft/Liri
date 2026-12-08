// MIT License
// Copyright (c) 2026 190615273@qq.com

# worktree 会话缺陷修复方案（来源：session_mxea0490cddd2065b9）

- **状态**：✅ **已执行（2026-12-08）** —— 缺陷 1–6 已修复，7/8 登记为后续项；`typecheck` 通过，worktree/workspace 测试 19 pass
- **来源**：`~/.pyapp/data/sessions/57971aa3/session_mxea0490cddd2065b9`（标题「worktree 工具功能确认」）—— 该会话以 5 个 `%TEMP%` 受控实验确证了 worktree 工具的注入、误删、语义反转等问题
- **修复对象**：`packages/workspaces/src/workspaces/commands/session.ts`、`packages/tool-workspace/src/tool-workspace/{Enter,Exit}WorktreeTool`、`families/WorktreeFamilyTool.ts`、`WorkspacePruner.ts`
- **事实源**：会话内实验输出（marker 文件真实创建 / `--is-inside-work-tree` 主仓库为 true / `slug="a"` 命中 `abc-worktree` / 无 force 拒绝、有 force 删除）

---

## 1. 已确证缺陷（按优先级）

| # | 严重度 | 位置 | 缺陷 | 会话证据 |
|---|---|---|---|---|
| 1 | **P0** | `session.ts:133-149` | `branch` 零校验且直接拼进 shell；`git branch ${branchName}`、`git worktree add "..." ${branchName}` 在 cmd.exe 下 `&` 可**无条件执行**后续命令 | 实验 1：`evil & echo PWNED> marker &` ⇒ marker 文件真实创建 |
| 2 | **P0** | `session.ts:283` | `const flag = remove ? '' : '--force'` 语义反转：默认（`remove=false`）走 **force 强删**，`remove=true` 反而不带 force | 实验 4：无 force 拒绝删除、带 force 目录消失 |
| 3 | **P1** | `session.ts:196-208` | `git rev-parse --is-inside-work-tree` 在主仓库同样返回 `true` ⇒ 「是否在 worktree」守卫恒真，形同虚设 | 实验 2：主仓库 `true` |
| 4 | **P1** | `session.ts:224` | `p.includes(slug)` 子串匹配 + 取 `git worktree list` 第一条命中：`slug="a"` 可命中 `abc-worktree`；配合 #2 会**误删他人的隔离目录** | 实验 3：只存在 `abc-worktree` 时命中 |
| 5 | **P1** | `session.ts:123` + `WorkspaceGit.ts:99` + `WorkspacePruner.ts:84` | 两条创建路径落点不一致：会话命令落 `<gitRoot>/../<slug>-worktree`，WorkspaceGit 落 `<gitRoot>/../worktrees/<prefix>-<id>`；Pruner 只扫后者 ⇒ 会话命令建的 worktree 崩溃残留**永远不会被回收** | 实验 5 + 代码确证 |
| 6 | **P1** | `session.ts:124-131` | `existsSync(worktreePath)` 只查目录、不查 git 注册表：目录被手工删掉但注册残留时，`git worktree add` 直接失败 | 会话报告 P1-3 |
| 7 | **P2** | `WorktreeFamilyTool:27`、`Enter:104`、`Exit:103` | `isEnabled()` 无参 ⇒ 恒用 `process.cwd()`，与执行侧 `context.options.cwd` 脱钩 | 会话报告 P2；本仓 `Tool.isEnabled(): boolean` 无 context 形参 ⇒ 需契约变更 |
| 8 | 说明 | `enter` 成功不写回会话 metadata | 建完 worktree 后下一轮 `bash` 的 cwd 仍指原 workspace | 会话 §三 裂缝 1；属**增强**，不在本次缺陷修复内 |

---

## 2. 修复决策

1. **注入根治用 `execFile` 数组参数**（不是加引号：cmd.exe 下引号挡不住 `&`）。同时：
   - `branch` 先过白名单 `/^[a-zA-Z0-9._/-]+$/`，禁 `..`、禁首尾 `/`；
   - 再跑 `git check-ref-format --branch <branch>`（git 权威校验）；
   - 所有 git 调用统一 `execFile('git', [...])`，不经 shell。
2. **`remove` 语义改为可解释的二档**（与 `ExitWorktreeTool.destructive = true` 一致）：
   - 默认（`false`）：仅当 worktree 干净（`git status --porcelain` 为空）时移除；脏 ⇒ 拒绝（保留现有数据保护）。
   - `true`：显式强制移除（`--force`，含未提交 / ignored 文件），在工具描述中标注为高危。
   - 修正拼接：`remove ? '--force' : ''`。
3. **exit 定位改精确匹配**：`basename(p) === slug`（新落点 `worktrees/<slug>`）或 `basename(p) === `${slug}-worktree``（旧落点兼容）；仍排除主仓库路径。删除恒真的 `--is-inside-work-tree` 守卫（`git worktree list` 查找本身就是有效守卫）。
4. **落点统一**：`enterWorktree` 改为 `<gitRoot>/../worktrees/<slug>`，与 `WorkspaceGit` / `WorkspacePruner` 同域；`mkdirSync(worktrees)`。旧落点 `<slug>-worktree` 仍可 exit（兼容）。
5. **enter 自愈**：`git worktree add` 失败且目录不存在时，跑一次 `git worktree prune` 后**重试一次**（修复"目录已删但注册残留"）。
6. **P2 `isEnabled` 暂缓**：`Tool.isEnabled(): boolean` 无 context 形参，改契约牵涉全部工具；单独立项，不在本次混入。
7. **不写回 metadata**：属产品增强，单独立项。

---

## 3. 实施步骤（1–2 个提交）

1. 重写 `session.ts` 的 git 调用层：`execFile` 封装 + `validateBranch` + `check-ref-format`；
2. 修 `exitWorktree`：移除恒真守卫、精确匹配、`remove` 语义与 porcelain 守卫分层；
3. 改 `enterWorktree` 落点 `worktrees/<slug>` + `mkdirSync` + prune-retry；
4. 同步工具描述（`ExitWorktreeTool.params.remove`、`WorktreeFamilyTool.description`、`session.ts` 文档注释）；
5. 更新/新增测试：
   - `app/tests/tools/worktreeContextCwd.test.ts`：断言新落点 `worktrees/<slug>`；
   - 新增 `app/tests/tools/worktreeSafety.test.ts`：
     - 注入：`branch='evil & echo PWNED> marker &'` ⇒ 返回错误且 marker 不存在；
     - 精确匹配：存在 `abc-worktree` 时 `slug="a"` ⇒ 未找到；
     - `remove=false` 脏 worktree ⇒ 拒绝；`remove=true` ⇒ 成功移除；
     - 注册残留自愈：删除目录后再次 enter 同一 slug ⇒ 成功（prune 重试）。
6. `bun test app/tests/tools` + `bun run typecheck` + `bun run ci`。

---

## 4. 验收

- 会话实验 1/3/4 的复现脚本在修复后**不再复现**（注入串被拒、`slug="a"` 不误命中、`remove=false` 不 force）；
- 新建 worktree 落在 `<gitRoot>/../worktrees/<slug>`，`WorkspacePruner.pruneOrphanWorktrees` 可覆盖；
- 旧落点 `<slug>-worktree` 仍可通过 `slug` 正常 exit；
- `bun run ci` 全绿；`contract:golden` 不退化。

---

## 5. 风险与回滚

| 风险 | 缓解 |
|---|---|
| 落点变更影响依赖固定路径的调用方 | 工具/CLI 仅通过返回的 `worktree_path` 使用路径；exit 兼容旧落点 |
| `remove=true` 允许强制删除脏 worktree | 显式高危参数 + 工具 `destructive=true`；默认档仍拒绝脏目录 |
| `execFile` 与现有 `execAsync` 行为差异（输出编码/超时） | 保留 `maxBuffer` 默认；错误信息仍回传 stderr |
| 旧会话已建 worktree | exit 兼容旧 basename；无需迁移 |

- 回滚：单提交 `git revert`；测试用例可独立保留。

---

## 6. 不在本次范围

- `isEnabled` 吃 `context cwd`（需改工具契约）；
- `enter` 成功后回写会话 workspace / metadata（产品增强）；
- `WorkspaceGit` 的 `--detach + checkout -b` 创建方式（与本次布局统一不冲突）。

---

## 7. 实施记录（2026-12-08）

| 缺陷 | 修复 |
|---|---|
| 1 branch 注入 | `session.ts` 全部 git 调用改 `execFile('git', [...])`；新增 `validateBranchName`（禁 `..`、首 `-`、首尾 `/`）+ `git check-ref-format --branch` |
| 2 remove 语义 | `git worktree remove` 参数改为 `remove ? '--force' : ''`；默认档保留 porcelain 守卫，`remove=true` 才允许强删；工具/family/双语描述同步 |
| 3 恒真守卫 | 删除 `--is-inside-work-tree` 检查，改由 `git worktree list` 精确定位 |
| 4 子串误匹配 | 改为 `basename(p) ∈ {slug, slug-worktree}` 精确匹配 |
| 5 落点不一致 | `enterWorktree` 落点改为 `<gitRoot>/../worktrees/<slug>`（`mkdirSync`），与 WorkspaceGit/Pruner 同域；exit 兼容旧落点 |
| 6 注册残留 | `worktree add` 失败且目录不存在 ⇒ `git worktree prune` 后重试一次 |

验证：
- 新增 `app/tests/tools/worktreeSafety.test.ts`（5 用例：注入拒绝 / 路径穿越拒绝 / 精确匹配 / remove 二档 / prune 自愈）；
- `worktreeContextCwd.test.ts` 断言新落点；
- `bun test tests/tools/worktreeSafety.test.ts tests/tools/worktreeContextCwd.test.ts tests/workspaces` → **19 pass / 0 fail**；
- `bun run typecheck` 通过。

仍登记为后续：`isEnabled` 的 context cwd（工具契约无该形参）、enter 成功回写 metadata。
