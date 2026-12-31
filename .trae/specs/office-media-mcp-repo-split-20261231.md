# Office / Media MCP Server 独立仓库拆分方案

> **状态**：📝 方案待评审（尚未执行代码迁移）
> **日期**：2026-12-31
> **范围**：`packages/office-mcp`、`packages/media-mcp`、`packages/mail-calendar-mcp`、共享 Streamable HTTP 传输层，以及上述包依赖的 Liri 内部 `@openliri/*` 包与 Liri 宿主侧薄适配。
> **目标**：先把 **MCP Server 执行面** 独立成可单独测试、构建、发布和部署的仓库（`openliri/liri-office-mcp` + `openliri/liri-media-mcp` + `openliri/liri-mcp-http` + `openliri/liri-mcp-contracts`（跨仓库契约与门禁））；Liri 继续持有权限/审批/凭据/UI 扩展/工作台集成；领域实现包（`office-*`、`tool-office`、`tool-media`）待 MCP 仓库稳定后再评估是否迁出。
> **基线**：`office/media` 能力包拆分、MCP 化、Streamable HTTP 远端传输、状态持久化均已落地（见 `office-media-mcp-capability-packs-20261230.md`）。

---

## 1. 结论与推荐路径

可以拆，但不建议一次性把 `office` / `office-doc` / `office-mail` / `office-calendar` / `tool-office` / `tool-media` 全部迁出。

**推荐路径：先拆 MCP Server 仓库，再按需拆领域库。**

| 阶段 | 内容 | 风险 | 推荐时机 |
|---|---|---|---|
| P0 决策冻结 | 发布渠道、包清单、版本策略、新仓库名 | 低 | 立即 |
| P1 发布准备（仍在 Liri 仓库） | 让 MCP Server 所需 `@openliri/*` 包可被跨仓库消费 | 中 | P0 后 |
| P2 新仓库落地 | 迁移 3 个 MCP Server + `mcp-http` 共享传输层 + CI/发布/部署 | 中 | P1 后 |
| P3 Liri 薄适配 | Liri 改为消费发布包或远程 URL；移除重复源码依赖 | 中 | P2 并行/收尾 |
| P4 领域库独立（可选） | 再评估 `tool-office` / `tool-media` / `office-*` 是否独立 | 高 | P2 稳定运行后 |

**不建议在 P2 直接迁领域实现包的原因：**

- `office-mcp` / `media-mcp` 的工具执行实际委托给 `@openliri/tool-office`、`@openliri/tool-media`、`@openliri/office`；只搬 MCP Server 而不解决这些包的跨仓库消费，新仓库无法独立构建；
- 领域包还依赖 Liri 平台层（`infra` / `kernel` / `service` / `mcp` / `tool-base` / `tool-runtime` / `tool-web` / `knowledge` / `notebook`）与 `vendor/xlsx-0.20.2.tgz`；
- Liri `app/src` 约 125 处、`app/tests` 约 338 处引用这些包，且工具治理、权限风险分类、构建变体裁剪、扩展 UI 均与当前仓库耦合；
- 先建立发布/契约边界，再迁领域库，可以避免“两个仓库同时改核心平台包”的长期分叉。

---

## 2. 现状依赖审计（2026-12-31 实测）

### 2.1 MCP Server 直接依赖

| 包 | 依赖 |
|---|---|
| `packages/office-mcp` | `@modelcontextprotocol/sdk`、`@openliri/infra`、`@openliri/mcp`、`@openliri/office`、`@openliri/tool-media`、`@openliri/tool-office` |
| `packages/media-mcp` | `@modelcontextprotocol/sdk`、`@openliri/infra`、`@openliri/mcp`、`@openliri/tool-media` |
| `packages/mail-calendar-mcp` | `@modelcontextprotocol/sdk`（工具执行依赖宿主注入 `MailCalendarAdapter`） |

### 2.2 领域与平台依赖（拆分前置）

- `office` / `office-doc` / `office-mail` → `infra`、`kernel`、`mcp`、`service`
- `office-calendar` → `infra`、`kernel`、`service`、`office-doc`
- `tool-office` → `infra`、`notebook`、`office-doc`、`service`、`tool-base`、`mammoth`、`xlsx(file:../../vendor/xlsx-0.20.2.tgz)`
- `tool-media` → `infra`、`kernel`、`knowledge`、`service`、`tool-base`、`tool-runtime`、`tool-web`
- 当前内部依赖均使用 `file:../xxx`，且 `app/tsconfig.json` 通过路径别名直接解析 `../../packages/*`；**这是跨仓库迁移的首要阻塞**。

### 2.3 Liri 宿主侧耦合面

- `app/src` 约 125 处引用（`DocModule`、`MailModule`、`CalendarModule`、`office*Handlers`、`officePacks.ts`、`mediaPacks.ts`、模板资源、图像输入路由、扩展 UI 等）；
- `app/tests` 约 338 处引用；
- 工具治理/风险/权限：`toolRiskClass.generated.ts`、`moduleToolGovernance`、`runtimeToolMeta`、工具名生成器；
- 构建变体：`DROP_OFFICE` / `DROP_MEDIA` 与 bundle 边界测试；
- 扩展 UI：`extensions/wb-office`、`extensions/wb-media`、`extensions/wb-voice`、`extensions/wb-image`、`extensions/wb-tts` 通过 HostBridge 调 MCP 工具；
- 文档与脚本：`app/scripts/smoke-office-media-mcp.ts`、`app/scripts/smoke-mcp-http.ts`、`docs/office-media-mcp/*`、`.github/workflows/*`。

---

## 3. 目标仓库结构（`liri-office-mcp`）

```text
liri-office-mcp/
├─ package.json                  # Bun workspaces
├─ bun.lock
├─ packages/
│  ├─ mcp-http/                  # 从 packages/mcp/src/mcp/httpServer.ts 抽出的共享 HTTP 传输层
│  │                              # Streamable HTTP + Bearer auth + /healthz + 会话清理
│  ├─ office-mcp/
│  ├─ media-mcp/
│  └─ mail-calendar-mcp/
├─ docs/office-media-mcp/        # README / remote-deployment / protocol
├─ deploy/mcp-http/Dockerfile
├─ app/scripts/                  # smoke-mcp-http.ts（或收拢到 scripts/）
└─ .github/workflows/
   ├─ ci.yml                     # typecheck + 单测 + stdio/http 冒烟 + Docker build
   ├─ mcp-http.yml               # 真实 HTTP 服务冒烟
   └─ release.yml                # npm 包 / Release 产物 / GHCR 镜像
```

### 3.1 跨仓库依赖方案

**推荐默认：发布到 GitHub Packages npm 私有 registry（或组织内部 npm registry）**，包名保持 `@openliri/*`，新仓库通过版本号消费；如果后续确定这些包适合公开，再切换公开 npm。

备选：

1. **GitHub Release tarball**：Liri 发布脚本生成经过 `package.json` 重写（内部 `file:` → 版本号）的 tarball，新仓库锁定 URL + SHA；适合暂不想维护 registry 的私有团队，但升级体验较弱；
2. **公开 npm**：体验最好，但 `@openliri/infra` / `kernel` / `tool-*` 等内部包一旦公开即成为事实 API，需额外兼容性审查；
3. **不推荐**：两个仓库继续用相对路径或 submodule 共享源码，版本漂移和工具链耦合风险最高。

### 3.2 必须保持的契约

- MCP 工具名不变：`office-mcp` 的 7 个工具（含 `doc_inspect`/`media_pdf_extract`）、`media-mcp` 三子域工具集、`mail-calendar-mcp` 的 `mail_send` 与 `calendar_*`；
- MCP 协议版本 `0.1.0` / schema 版本 1；
- workspace 边界：路径越界仍返回结构化 `workspace_escape`；不返回 base64、不返回凭据；
- HTTP 传输：`StreamableHTTPServerTransport`、`Authorization: Bearer MCP_HTTP_AUTH_TOKEN`、非 loopback 无 token fail-closed、`GET /healthz`；
- 宿主侧权限/审批/凭据/UI/扩展宿主永远留在 Liri，不进入独立仓库。

---

## 4. 分阶段任务清单

> 下列复选框当前均为未执行；每项完成后回填 commit 证据、测试结果与日期。

### T0：决策冻结与包清单

- [x] 确认新仓库名/归属组织：`openliri/liri-office-mcp`（已创建，bootstrap commit 见执行记录）；
- [ ] 确认发布渠道：默认 GitHub Packages；记录是否允许公开 npm；
- [ ] 确认首批迁移包清单：`office-mcp`、`media-mcp`、`mail-calendar-mcp`、`mcp-http`；
- [ ] 确认 `@openliri/*` 发布包清单与 semver 策略（建议先 `0.1.x`，工具契约变更走 `0.2.0`）；
- [ ] 确认 Liri 是否以 npm 依赖还是仅 devDependency/远程 HTTP 方式消费 MCP Server；
- [ ] 记录需要用户批准的公开包清单（尤其是 `infra`/`kernel`/`tool-office`/`tool-media`）。

**验收**：决策写入本文件「执行记录」；无未决高风险项。

### T1：共享 HTTP 传输层独立为 `@openliri/mcp-http`

- [x] 在 Liri 仓库新增 `packages/mcp-http`（或把 `httpServer.ts` 从 `packages/mcp` 拆出并保留兼容 re-export）；
- [x] 包导出：`startMcpHttpServer`、`HttpMcpServerOptions`、`HttpMcpServerHandle`；`office-mcp` / `media-mcp` 改依赖它；
- [x] 测试迁移至该包（或 Liri 集成测试保留）；确保无 `app/src` 导入；
- [x] 更新 `lint:package-graph` 与发布清单。

**验收**：`bun test app/tests/mcp/mcpHttpTransport.test.ts` 通过；包图无新增环/未声明依赖。

### T2：Liri 内部包可跨仓库消费

- [x] 将需要发布的 `@openliri/*` 内部依赖从 `file:../xxx` 规范为发布时版本依赖（`build-mcp-deps-bundle.ts` 打包时改写为 `0.1.0`）；
- [x] 处理 `vendor/xlsx-0.20.2.tgz`：改为公开等价依赖或随新仓库 vendor；
- [x] 增加“清洁消费测试”：在临时目录安装发布包产物并导入 `office-mcp`/`media-mcp`/`mail-calendar-mcp`，执行 stdio 与 HTTP 冒烟；
- [x] 增加发布工作流：`mcp-deps-bundle.yml` 构建 tarball artifact，可选 `OPENLIRI_RELEASE_TOKEN` 上传 Release；
- [x] 确认 `@openliri/office-mcp` 等内部 `@openliri/*` 依赖可被新仓库解析，不依赖 Liri `tsconfig` 路径别名（新仓库采用 vendor tarball + overrides 与本地 `@shared/*` 包）。

**验收**：临时目录无 Liri 源码路径时，安装产物可完成 `initialize → tools/list → tools/call`；CI 输出清洁消费测试结果。

### T3：初始化独立仓库并迁移 MCP Server

- [x] 创建 `liri-office-mcp` 仓库：workspace `package.json`、Bun 版本、license、CODEOWNERS、SECURITY、CONTRIBUTING；
- [x] 迁入 `office-mcp`、`media-mcp`、`mail-calendar-mcp`、`mcp-http`；
- [x] 将内部依赖改为版本依赖（消费 T2 产物，经根 overrides / vendor tarball）；
- [x] 迁移对应测试：新仓库独立 `officeMcp.test.ts`、`mediaMcp.test.ts`、`mailCalendarMcp.test.ts`、`mcpHttpTransport.test.ts`；
- [x] 迁移 `docs/office-media-mcp/*`、`scripts/smoke-*`、`deploy/mcp-http/Dockerfile`；
- [x] 新仓库 CI：typecheck、单测、stdio 冒烟、独立 HTTP 服务 + client 冒烟、Docker build（可只 build 不 push）；
- [x] 新仓库 release：`release.yml` 打包 workspace 包 + GitHub Release + 可选 GitHub Packages 发布；

**验收**：新仓库独立 clone 后无 Liri 目录即可通过全部 CI；工具清单与旧仓库逐项一致（快照 diff 为空）。

### T4：Liri 侧薄适配与去重

- [x] `officeMcpBridge` / `mediaMcpBridge` / `mailCalendarMcpBridge` 保持协议适配，不包含 Server 实现；
- [x] 处理桥接默认 server 路径：配置命令 > 已安装包 bin > 远程 URL（`mcpServerPath.ts` + `MCPServerManager`）；
- [x] 移除 Liri 中已迁移的 MCP Server 源码依赖与 `app/tsconfig.json` 路径条目（保留领域包 fallback 与扩展 UI）；
- [x] 更新 `officeMediaPackTrim`、`officeMediaPackBoundary`、`mcp` 相关测试和文档引用；
- [x] 更新 `.github/workflows/mcp-http.yml`（移交给新仓库；Liri 侧仅保留集成测试）；
- [ ] 增加 Liri 集成回归：安装新仓库发布包后，office/media pack 能 MCP 优先执行，MCP 不可用时回退内置 fallback 并带 `backend/degradedReason`。

**验收**：Liri CI 全绿；Liri 不再维护 MCP Server 实现副本；`lint:package-graph` / `lint:arch` 通过。

### T5：可选深化（不阻塞首批拆分）

- [ ] 评估是否迁出领域包：`office*`、`tool-office`、`tool-media`；
- [ ] 评估 Cloudflare Workers 专用 `WebStandardStreamableHTTPServerTransport` 入口；
- [ ] 评估多实例会话共享/无状态模式与 OAuth/网关鉴权；
- [ ] 评估将 MCP Server 镜像自动发布到 GHCR 与部署模板（Fly/Render/Cloud Run）。

---

## 5. 回滚与双轨策略

1. T1/T2 只做兼容新增，不删除 Liri 现有实现；出现回归可直接回退提交；
2. T3 新仓库通过 tag `v0.1.0` 发布；Liri 侧先以 `optionalDependencies`/版本依赖引入，保留本地 fallback；
3. T4 删除 Liri 源码前，连续一个发布周期保持：
   - 旧路径导入测试仍通过（或记录明确移除点）；
   - 新发布包集成测试通过；
   - 远端 HTTP 与本地 stdio 两种路径均有冒烟证据；
4. 若跨仓库消费失败：保留 Liri 内 `packages/office-mcp` 等源码在主线历史中的最后 tag，按 tag 恢复并暂停发布。

## 6. 安全与隐私要求

- 新仓库不包含 Liri 的凭据、数据库、用户数据；示例只使用环境变量/Secret；
- 发布包不得包含 `app/data`、日志、`.env`、API Key；
- `MCP_HTTP_AUTH_TOKEN` 不进镜像层、不进源码、不进 CI 日志；GitHub Actions 使用 Secret / 一次性 CI token；
- `mail-calendar-mcp` 的 `MailCalendarAdapter` 仍由宿主注入；远程 HTTP 模式没有适配器时继续返回结构化 `env_unavailable`，不得伪造成功；
- 发布流水线增加敏感字符串/大文件扫描（至少检查 `.env`、`node_modules`、`*.log`、`data/`）。

## 7. 验收矩阵

| 验证项 | 预期 |
|---|---|
| 新仓库无 Liri 源码路径 | `bun install --frozen-lockfile && bun test` 通过 |
| stdio 冒烟 | office 7 工具 / media image/video/audio / mail-calendar 5 工具清单一致 |
| HTTP 冒烟 | 鉴权 401、healthz 200、`initialize/tools/list/resources/list/prompts/list` 通过 |
| Liri 集成 | MCP 优先、fallback、`backend`/`degradedReason`、权限/审批/工作区边界不变 |
| 包边界 | 新仓库不 import `app/src` 或 `@modules/*`；Liri 不再重复维护 MCP Server 实现 |
| 发布物 | 清洁目录安装后可直接启动与调用；Docker 镜像无密钥/数据 |

## 8. 需要确认的开放决策

1. 新仓库名称与归属：默认 `openliri/liri-office-mcp`；
2. 发布渠道：默认 **GitHub Packages**；是否允许公开 npm？
3. 领域包是否在首批迁移：**方案默认不迁**，仅 MCP Server + `mcp-http`；
4. Liri 消费方式：**方案默认**版本化 npm 依赖（或远程 HTTP URL），不再复制源码；
5. `packages/mcp/src/mcp/httpServer.ts` 是否迁移到 `packages/mcp-http` 并在 Liri 保留兼容 re-export（推荐是）。

---

## 9. 执行记录（待填）

| 日期 | 任务 | 状态 | 提交 / 证据 |
|---|---|---|---|
| 2026-12-31 | T0 决策冻结 | 仓库已创建 | `https://github.com/openliri/liri-office-mcp`（bootstrap: docs: bootstrap liri-office-mcp repository） |
| 2026-12-31 | T1 mcp-http 独立 | 已落地 | `refactor(mcp-http): extract shared Streamable HTTP transport package (T1)` |
| 2026-12-31 | T2 发布准备 | 已落地 | `b75cba87d`；`v0.1.0-deps` release bundle；`app/scripts/build-mcp-deps-bundle.ts` |
| 2026-12-31 | T3 新仓库迁移 | 已落地 | `openliri/liri-office-mcp` `0854a74`（迁移 4 个包 + tests/scripts/docs/CI/release/Dockerfile + vendor bundle） |
| 2026-12-31 | T4 Liri 薄适配 | 已落地 | `492f7a408`；新仓库 `0854a74` + `b15628a`；Liri 删除 4 个 MCP Server 源包与重复测试/脚本，保留领域 fallback 与薄桥接 |
| 2026-12-31 | T5 独立 media 仓库 | 已落地 | `openliri/liri-media-mcp` `057f73f`；`openliri/liri-office-mcp` `ffcdd14`（移出 media-mcp，office/mail 独立仓库）；`openliri/liri-mcp-http` `8ddd02e`（共享传输层独立，office/media 仓库改为消费 vendor tarball） |







