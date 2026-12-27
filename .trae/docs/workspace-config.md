# 工作区（项目）配置契约（Phase 3.2 / 3.5）

> 事实源：
> - 目录名唯一常量：`packages/infra/src/environment/paths.ts` → `WORKSPACE_CONFIG_DIR_NAME`（`.liri`）
> - 路径/文件清单/JSON 读取：`app/src/workspace/WorkspaceConfigContract.ts`
> - 配置读写管理：`app/src/workspace/LiriConfigManager.ts`
> - 工作树环境执行：`packages/workspaces/src/workspaces/WorktreeEnvironment.ts`
> - 控制面写保护：`packages/infra/src/permission/filesystem.ts`（`DANGEROUS_DIRECTORIES` 含 `.liri`）

## 1. 目录布局

工作区根目录下 `.liri/` 是工作区控制面，统一由 `WorkspaceConfigContract` 登记：

| 路径 | 用途 | 状态 |
|---|---|---|
| `.liri/config.json` | 工作区偏好（名称/描述/模型偏好/AI 策略等） | 现行；`LiriConfigManager` 读写；JSON 多余键忽略 |
| `.liri/rules.md` | 工作区级规则文本（旧工作区上下文来源） | 兼容读取；`LiriConfigManager` 读写 |
| `.liri/knowledge.json` | 关联知识库配置 | 现行（LiriConfigManager） |
| `.liri/tools.json` | 工作区级 MCP/Skill/禁用工具配置 | 现行（LiriConfigManager） |
| `.liri/memory.json` | 工作区级记忆条目 | 现行（LiriConfigManager） |
| `.liri/environments/worktree.json` | 工作树 setup/cleanup 环境契约 | 现行（Phase 1.4） |
| `.liri/workflows/` `.liri/agents/` `.liri/projects/` `.liri/teams/` `.liri/memory/` `.liri/environments/` | 默认子目录 | 由 `LiriConfigManager.init()` 创建（已存在则跳过） |

JSON 读取统一使用 `readWorkspaceJsonConfig(root, key)`：
- 文件缺失 ⇒ `{ ok: true, value: null }`
- 合法 JSON ⇒ `{ ok: true, value }`
- 非法 JSON ⇒ `{ ok: false, error }`（fail-loud，不静默回退为空配置）

## 2. 工作树环境契约（`.liri/environments/worktree.json`）

选 JSON 而非 TOML：零新增依赖、Node 原生解析、可提交共享。最小结构：

```json
{
  "setup": "npm install",
  "cleanup": "npm run clean",
  "actions": { "test": "npm test" },
  "retainWorktrees": false,
  "timeoutMs": 300000
}
```

- `setup` / `cleanup` 可为字符串，或 `{ "posix": "...", "windows": "..." }` 做平台覆盖；
- `actions` 为命名动作集合（名称限 `[A-Za-z0-9_-]+`），按需调用 `runWorktreeEnvironmentAction` 执行（不自动运行）；
- `retainWorktrees: true` 为永久保留标记：清理工作树请求会被拒绝并保留工作树；非法配置同样 fail-closed 保留；
- 每次实际执行后写入运行期数据目录 `<data>/worktree-environments/<sha1(规范化 workspaceRoot)>.last-run.json`（v2 按 worktreePath 保留最近一条，最多 20 个工作树；兼容读取旧单条格式），记录 phase/action、ok、reason、exitCode、finishedAt，供工作树面板按工作树展示；旧 `<workspaceRoot>/.liri/environments/last-run.json` 仅只读兼容，避免运行时状态污染仓库；
- 脚本在 `worktreePath` 内执行，注入 `LIRI_WORKTREE_PATH` / `LIRI_WORKTREE_PHASE`；
- 输出上限 64KB，默认超时 300000ms（可由 `timeoutMs` 覆盖）；
- **信任门禁**：仅受信工作区（`permission.trustedWorkspaces` 的 `work` / `development` 档，或全局默认信任档）才自动执行；未受信返回 skipped 且不产生副作用；
- `setup` 在 `EnterWorktreeTool` 创建并切换 cwd 后执行，失败时工具返回失败并保留 `worktree_path`/`branch`；
- `cleanup` 在 `exitWorktree` 移除前执行；配置非法、脚本失败或超时都会中止移除并保留工作树；
- 非法配置（JSON 解析失败/字段类型错误）fail-loud，不静默忽略。

## 3. 指令与规则发现（Phase 3.1）

- `AGENTS.md` / `TOOLS.md`：按工作区根 → 会话 cwd 的目录层级合并（根在前，cwd 覆盖在后）；cwd 在工作区外时不越过根读取外部文件。
- `.liri/rules.md`：工作区级兼容规则文件；与 AGENTS/TOOLS 并行存在，不替代其层级合并。
- 控制面写保护：模型写工具对 `.liri/**` 与 `.git`/`.vscode`/`.idea` 同地板（拒绝/需显式审批）；用户经设置/项目面板的写入不受影响。

## 4. 相关 API / 实现

- 工作区只读文件：`GET /v1/sessions/:id/workspace-files/{stat|read|read-bytes|list|search|changes}`（根 = 会话 effectiveCwd，见 `.trae/docs/api-spec.md`）
- 项目资料面板：`/v1/projects/:id/artifacts`（上传/列表/删除项目 input/output 成果记录）与 `workspace-files/*` **职责分离**：资料面板管理项目成果条目，不冒充通用工作区文件服务，也不提供目录浏览/任意文件读取（Phase 2.5）。
- 项目工作项：`/v1/projects/:id/items`（项目沙箱 `.liri/workitems`）；旧 `/v1/workspaces/*` 仅迁移期兼容并带 `Deprecation` / `Link` 响应头。
- 项目目录：`/v1/projects`（`ProjectStore` 持久化 `data/projects/<id>/project.json`）
- 工作树：`EnterWorktreeTool` / `ExitWorktreeTool`（`enter` / `exit` + `handoff` / `setup` / `cleanup` / `actions`）；项目工作树面板可通过 `POST /v1/projects/:id/worktrees/remove`（可选 `snapshot: true`）快照清理，`retainWorktrees` 标记会拒绝清理；`POST /v1/projects/:id/worktrees/actions`（body `{path, action}`）按受信门禁执行已配置 actions，面板工作树行提供执行按钮。

## 5. 变更约定

- 新增 `.liri` 配置文件/子目录必须先在 `WorkspaceConfigContract.ts` 登记，再接入读取方；
- 配置读取失败必须显式返回/记录错误，不得伪装为空配置；
- 环境脚本执行必须显式传入信任判断，未受信不得自动运行。
