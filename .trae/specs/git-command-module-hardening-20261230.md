# git 工具 / 命令模块治理修复方案

> **状态**：✅ **已完成**（证据 id：`GIT-CMD-MODULE-20261230`，见 `.trae/architecture/fix-evidence-registry.json`）
> **Issue**：#1878
> **日期**：2026-12-30
> **范围**：`app/src/commands/builtin/git/`、`packages/infra/src/security/git/gitSafety.ts`、`packages/infra/src/security/commandSemantics.ts`、`packages/docs/src/docs/ContextHelp.ts`
> **事实源**：状态以 `.trae/architecture/fix-evidence-registry.json` 为准（本文件复选框仅为计划形态）

---

## 1. 实施原则

1. **安全边界优先**：所有 git 子进程调用改用 `execFile('git', args[])` 数组参数、`shell: false`，用户输入先做数值 / ref 名 / stash 索引校验。
2. **单一事实源（CS01）**：`commandSemantics.isReadOnlyGitCommand` 复用 `readOnlyCommands.isGitReadOnlyCommand`，不保留第二套宽松前缀判定。
3. **无共享可变状态**：移除单例 `GitCommand.gitRoot`，每次调用携带 `cwd` / `gitRoot`，避免并发串仓库。
4. **错误如实归因（TG05 / CS06）**：git 非零退出码保留 `ok/exitCode/stderr`，调用方按 `ok` 判定，不把失败显示为成功。
5. **外科手术**：只修 `/git` 与 git 安全策略相关缺陷，不改其它命令模块与无关未提交改动；不新增降级开关。
6. **测试先行**：先写复现用例（含真实临时 git 仓库 + 纯函数用例），修后定向测试、typecheck、lint、lint:arch 全部通过。

---

## 2. 任务分解

### T1 `/git` 执行链安全化与状态隔离（`app/src/commands/builtin/git/Git.ts`、`index.ts`）

- **T1-1**：`execGit(args: string[], cwd)` 改为 `promisify(execFile)('git', args, { cwd, timeout: 30000, encoding: 'utf-8', maxBuffer, windowsHide: true })`，返回 `{ ok, exitCode, stdout, stderr }`；不经过 shell。
- **T1-2**：所有调用点改为数组参数：
  - status：`symbolic-ref --quiet --short HEAD` 判 detached；`status --porcelain`；`log -1 --format=%H`；`rev-list --left-right --count HEAD...@{upstream}`（失败按 0/0）。
  - log：`-n <limit>`（正整数校验）、`--stat`、`--graph --all --decorate`、`--format=<format>`、`-- <file>`。
  - diff：`--cached`、`--stat`、`-- <file>`。
  - stash：`push -m <message>` / `pop` / `apply stash@{N}` / `drop stash@{N}`（N 必须为非负整数）。
  - remote / worktree / submodule / tag / info 全部数组参数；tag 删除仍先过 `isSafeRefName`。
- **T1-3**：删除 `GitCommand.gitRoot` 实例字段，`call()` 将 `gitRoot` 显式传给各私有方法；`findGitRoot` 用 `existsSync(join(dir, '.git'))` 上溯，不再对预期缺失目录调用 `handleError`。
- **T1-4**：`index.ts` 的 `isEnabled` 改用 `execFile('git', ['--version'])`。

### T2 `/git` 解析与子命令补齐（`Git.ts`、`packages/docs/src/docs/ContextHelp.ts`）

- **T2-1**：重写 `parseArgs`：支持 `--key=value`、`--key value`、`-k value`、`-k` 布尔、`--` 后位置参数与引号包裹值；返回 `{ subcommand, options, positionals }`。
- **T2-2**：修复 `case ' submodule':` 为 `case 'submodule':`；`handleSubmodule` 支持 status / init / update / sync。
- **T2-3**：`showLog` 校验 `-n`（正整数）、`showDiff` 支持 `--file=`、`showTags` 支持 `tag -d <name>` / `--delete <name>` / `--tag <name>`；`handleStash` 的 `--save` 值不是 `'true'` 时作为消息。
- **T2-4**：同步 `showHelp()` 与 `ContextHelp.ts` 的选项/示例/子命令说明（含 `/git tag -d <tag>`、stash、submodule）。

### T3 `gitSafety` 策略可达与解析修正（`packages/infra/src/security/git/gitSafety.ts`）

- **T3-1**：`parseGitCommand` 跳过 git 全局选项及其值（`-C` / `-c` / `--git-dir` / `--work-tree` / `--namespace` / `--super-prefix` / `--config-env` 及 `=` 形式），再取子命令；`push` 解析 `remote = positionals[0]`、`targetBranch = refspec 目标分支`（去 `+`、取 `:` 后、去 `refs/heads/`）；clone/pull/fetch `remoteUrl = positionals[0]`。
- **T3-2**：`hasForceFlag` 识别 `--force*`（含 `--force-with-lease`）与短选项合写中的 `f`（`-fu`）；clean 的 `-d`/`-x` 同样识别合写；`--hard`。
- **T3-3**：将 force-push / protected-branch / hard-reset / clean / rebase / filter-branch / admin 校验拆出网络/写子命令限制，使 push/rebase 分支可达。
- **T3-4**：`denySubcommands` 命中即 `severity: 'critical'`、`behavior: 'deny'`（新增 issue type `'denied-subcommand'`），先于未知子命令早返回；`askSubcommands` 对已知子命令也强制 `ask`（新增 `'explicit-ask'`）；`riskLevel` / `behavior` 汇总保持 critical > high > medium。
- **T3-5**：`isGitSafeSubcommand` 收紧为结构判定：`branch` / `tag` / `remote` / `config` / `reflog` 的写形态返回 false，只读形态（`branch --list`、`tag --list`、`remote -v/show/get-url`、`config --get*` 等）返回 true。

### T4 只读判定去重（`packages/infra/src/security/commandSemantics.ts`）

- **T4-1**：`isReadOnlyGitCommand` 不再 `startsWith` 前缀匹配，改为委托 `isGitReadOnlyCommand`（复用 `readOnlyCommands.ts` 单一事实源）。
- **T4-2**：更新 `getReadOnlyGitCommands` 注释或保留最小只读清单，避免与 `GIT_READ_ONLY_PATTERN` 漂移。

### T5 测试与交付

- **T5-1**：新增 `app/tests/commands/gitCommand.test.ts`：
  - 解析：`--file=src/index.ts`、`-n 20`、`tag -d v1`、`stash --save "msg with space"`。
  - 安全：`/git log --file="x; echo pwned"` 不执行注入且返回错误/无副作用。
  - 真实临时仓：`status`（attach 与 detached）、`branch -a`、`log -n 2`、`diff --file=`、`submodule`、`tag -d`、`stash`、并发两个不同仓库 `GitCommand` 不串仓库。
- **T5-2**：新增 `app/tests/security/gitSafety.test.ts`：
  - `git push --force origin main` 报 force-push + protected-branch；`--force-with-lease`、`-fu` 同样识别；`git -C /tmp status` 解析 subcommand=status。
  - `git reset --hard main`、`git clean -fdx`、`git rebase -i HEAD~2` 触发对应策略。
  - `denySubcommands: ['status']` ⇒ `behavior:'deny'`；`askSubcommands: ['status']` ⇒ ask；`isGitSafeSubcommand('git branch -D feat')` ⇒ false；`git branch --list` ⇒ true；`commandSemantics.isReadOnlyGitCommand('git branch -D x')` ⇒ false。
- **T5-3**：运行定向测试、`bun run typecheck`、`bun run lint` / `lint:packages`、`bun run lint:arch`；回填证据登记表与方案状态头；提交（引用 `Fixes #1878`）并关闭 issue。

---

## 3. 质量保证

- 每个缺陷先有失败用例（复现见 issue #1878），修复后同用例转绿；真实 git 子进程测试使用 `mkdtemp` + `git init`，结束后清理。
- 禁止使用 Mock 数据替代真实 git 行为（CS04）；仅对纯函数做输入/输出断言。
- 所有 git 调用统一走 `execFile` 数组参数，测试断言注入字符串不会被 shell 解释。
- 改动文件必须通过 ESLint 零 warning、TypeScript 零错误、`lint:arch` 零 error。
- 方案状态头、复选框状态与 `.trae/architecture/fix-evidence-registry.json` 的 `GIT-CMD-MODULE-20261230` 条目保持一致（§2.16）。

---

## 4. 风险评估

| 风险 | 影响 | 缓解 |
|---|---|---|
| `exec` → `execFile` 后 Windows 下 git 输出编码/换行差异 | 输出解析变化 | 以 `trim()` + `split(/\r?\n/)` 处理；真实临时仓测试覆盖 Windows |
| 用户在命令参数中依赖 shell 展开（如通配符） | 该能力不再可用（安全所需） | 文档帮助明确 `/git` 参数为字面量；不提供 shell 回退 |
| `gitSafety` 收紧后原有调用方行为变化 | 潜在回归 | 全局搜索确认 `gitSafety` 当前无生产调用方；仅导出接口，按 issue 验收补测试 |
| 解析 `push` refspec 覆盖不全（`HEAD:refs/heads/main`、`--delete`） | 保护分支判断遗漏 | 实现 `+`/`refs/heads/`/`:` 归一，测试覆盖关键形态 |
| 单例改为显式传参涉及多处私有方法签名 | 类型错误/漏传 | TypeScript 编译期穷举参数；测试覆盖全部子命令 |

---

## 5. 复查补强（2026-12-30 第二轮）

独立复查与代码审计追加确认并修复：

- **只读判定绕过**：`-c` 配置注入（含 `-cfoo=bar` 贴写）、`git config -ef` 合并短选项、`archive`、`grep`（含 `-O`）不再被判只读；`validateGitCommand` 对只读子命令的写/危险形态返回 `unsafe-invocation`（不再 `allow`）。
- **push 策略**：`+refspec` 识别为强制推送；多 refspec、`--all`/`--mirror`、`--delete` 纳入受保护分支检查。
- **解析与策略**：补 `--attr-source` 带值全局选项；`rebase --interactive`/`-ri`、`filter-branch` 触发历史重写；`clean --forc` 生效且 dry-run 不误报。
- **错误归因**：`/git` 列表类子命令统一按 `result.ok` 判定失败，不再因部分 stdout 把非零退出报成功。
- **命令体验**：修复 `/git branch -r` 远程分支展示、引号内 Windows 反斜杠保留、`stash --save ""` 空消息保存。
- **收敛清理**：`/git` 复用 `GitFilesystem.isSafeRefName`；`commandSemantics.getReadOnlyGitCommands` 移除可写子命令；并发测试改为锁定 ahead/behind，能在旧共享状态实现上失败；证据登记去除重复归档指针。
- **验证**：定向测试 37 条、相关安全回归 165 条（含只读快车道）全绿；typecheck / ESLint / `lint:arch` / `lint:fix-evidence` 通过。

