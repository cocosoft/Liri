# Liri MCP 领域实现迁移方案（内置能力 → MCP / 共享领域包）

> **日期**：2026-12-31
> **状态**：📝 方案落盘（待按阶段评审/执行；本阶段不删除现有 fallback）
> **前置方案**：
> - `.trae/specs/workbench-mcp-split-assessment-20261231.md`
> - `.trae/specs/mcp-split-completion-dsh-compat-20261231.md`
> - `.trae/specs/liri-mcp-bridge-optimization-20261231.md`
> **相关文档**：`docs/workbench-mcp/README.md`、`openliri/liri-mcp-contracts`

---

## 一、背景与当前基线

当前已完成“MCP 能力面拆仓”，但前端与领域实现仍主要留在 Liri：

```text
Liri 宿主
  ├─ 前端：client/src/components/views/office 等（留在 client）
  ├─ 领域实现/内置 fallback：packages/tool-browser、notebook、evals、office*、tool-* 等
  ├─ MCP 薄桥接：app/src/tools/packs/*McpBridge.ts
  └─ 宿主治理：权限、审批、凭据、沙箱、工作区、语言/会话
          │ MCP 协议 / 安装包 / devRoot
          ▼
openliri 独立仓库
  liri-office-mcp / liri-media-mcp / liri-browser-mcp
  liri-notebook-mcp / liri-evals-mcp / liri-mcp-http
  liri-mcp-contracts / liri-dsh-plugin
```

已确认事实：

- `office-mcp`、`media-mcp`、`mail-calendar-mcp`、`mcp-http`、`browser-mcp`、`notebook-mcp`、`evals-mcp` 的 MCP Server 源码已迁出 Liri；
- Liri 保留领域包、内置 fallback 和前端 UI；
- 独立仓库通过 `vendor/*.tgz` + `vendor/manifest.json` 消费部分 Liri 包快照；
- 已有 shared/vendor hash、`release-matrix.json`、真实 MCP-enabled E2E（6 类能力）、DSH Cordis plugin 真实挂载验证；
- 当前默认消费策略（已固化）：
  - 未配置/未安装/解析失败 → 内置 fallback；
  - 开发模式：`LIRI_MCP_DEV_ROOT`；
  - 发行模式：安装 `@openliri/*-mcp` 包；
  - 外部模式：`LIRI_*_MCP_COMMAND` / `LIRI_*_MCP_AUTOSTART`。

当前主要问题：

1. 领域实现与 MCP 仓库存在“双实现 / vendor 快照”漂移风险；
2. fallback 与 MCP 路径可能出现行为差异；
3. vendor tarball、shared hash、版本矩阵维护成本高；
4. 尚未决定领域实现的最终事实源与 fallback 退役节奏。

---

## 二、目标与非目标

### 目标

- 将适合的能力实现逐步收敛到**单一事实源**（共享领域包或 MCP 仓库自有实现）；
- MCP 仓库拥有清晰的工具面/协议/部署实现；
- Liri 保留宿主治理、前端 UI、桥接与可选 fallback；
- 每个能力按可验证、可回滚节奏从“内置 fallback 优先”过渡到“MCP canonical”；
- 避免产生第三份实现或扩大 vendor 快照。

### 非目标（本方案明确不做）

- **不拆前端**：`client/src/components/views/office`、Docx/Pptx/Xlsx 渲染器、编辑 UI、Workbench 路由继续留在 Liri client；
- **不搬宿主治理**：审批、权限、凭据、邮箱账号配置、工作区/沙箱、会话与聊天集成继续由 Liri 宿主负责；
- **不强制引入 Cordis/替换 kernel**；
- **不自动做 openliri 组织仓库迁移或 npm 公网发布**（发布机制另行评估）；
- **不在未经验证的情况下删除 fallback**；
- **不一次性大爆炸迁移**，按能力逐个收口。

---

## 三、已固化决策（按建议先行确定）

1. **单一事实源原则**
   - 每个能力的实现逻辑只允许一个上游事实源；
   - 默认推荐形态：**纯领域逻辑收口为可发布共享领域包**（可由 MCP 仓库或仓库内 package 提供），MCP 仓库负责工具协议/服务入口，Liri 负责宿主桥接/fallback/治理；
   - 若某能力实现与 MCP 强绑定（如浏览器驱动/SSRF 驱动策略），可直接归属对应 MCP 仓库；
   - **禁止把同一实现复制成“Liri + MCP + shared 副本”三份**。

2. **前端与宿主边界不变**
   - 前端仍留在 Liri client；
   - 前端 HTTP API / store / 渲染器契约保持稳定；
   - 后端能力迁移不得要求前端同步拆仓。

3. **发布与消费方式**
   - 过渡期继续沿用 GitHub Release tarball + `vendor/manifest.json` + contracts hash 门禁；
   - 领域共享包也通过同一发布/校验体系分发（不默认依赖 npm 公网发布）；
   - 版本/矩阵变化必须同步更新 `liri-mcp-contracts/contracts/release-matrix.json`。

4. **fallback 策略**
   - 每个能力迁移期间保留 fallback；
   - 至少经过一个发布周期的真实 MCP-enabled E2E + fallback 回归 + 失败降级验证后，才允许将对应 fallback 标为 legacy/仅离线；
   - 删除/禁用 fallback 必须按能力单独审批并保留回滚开关。

5. **默认路径**
   - 未配置 MCP 时继续自动 fallback（fail-safe）；
   - 已配置/已安装 MCP 时走 MCP canonical（保持现有 MCP 优先语义）；
   - 是否随 Liri 默认打包安装 MCP 包另行做发行决策，不在本方案中硬编码。

---

## 四、能力迁移优先级与边界

| 能力 | 当前 Liri 实现/包 | MCP 仓库 | 建议事实源 | 优先级 | 边界/备注 |
|---|---|---|---|---|---|
| browser | `packages/tool-browser`（PlaywrightDriver、BrowserTool/Vision） | `liri-browser-mcp` | 浏览器驱动可收口到 `browser-mcp` 或共享 `browser-driver` | P1 | URL/SSRF/策略与截图逻辑；前端浏览器交互仍归宿主/UI |
| media | `packages/tool-media`、`mediaPacks` | `liri-media-mcp` | 图像/视频/音频纯处理逻辑迁移为共享 `media-core` 或 MCP 自有 | P1 | 重依赖/ffmpeg/图像库隔离；保留 fallback 直到 MCP 稳定 |
| office-doc | `packages/office-doc`、`tool-office`、`tool-media` 文档工具 | `liri-office-mcp` | 文档生成/转换/PDF/编辑/渲染实现收口到共享 `office-core` 或 office-mcp | P1-P2 | LibreOffice/officecli sidecar 差异大；Liri HTTP/编辑 UI 保持 |
| mail-calendar | `packages/office-mail`、`packages/office-calendar` | `liri-office-mcp` | 工具域逻辑与 adapter 契约收口；账号/凭据/审批留宿主 | P1 | `mailCalendarMcpBridge` in-process adapter 仅宿主侧；凭据绝不迁出 |
| notebook | `packages/notebook`、`NotebookToolAdapter` | `liri-notebook-mcp` | 校验/转换纯函数可迁；多 action 适配留宿主 | P2 | 与 Notebook UI 状态/多 action 强耦合，不强行对齐单文件 MCP 工具 |
| evals | `packages/evals`、宿主评测流程 | `liri-evals-mcp` | 套件扫描/校验/报告纯逻辑可迁；模型调用/基线/凭据留宿主 | P2 | `eval_run_suite` 的模型凭据仍由宿主注入 |
| mcp-http / shared | 已拆入独立仓库 | contracts/mcp-http | 已在一期拆分完成 | — | 不再回迁 |

> 说明：这里“迁移到 MCP”不等于把所有代码塞进 MCP 仓库；最终以“单一事实源 + MCP 仓库提供工具面 + Liri 宿主通过安装包/共享包消费”为准。

---

## 五、分阶段演进路线

### Phase 0：盘点与事实源冻结（准备阶段，不改行为）

- [ ] 输出能力级依赖清单：
  - 文件/包 → 符号/工具函数 → 当前消费者（Liri fallback、MCP 仓库、vendor 快照）；
- [ ] 确认每个能力的“最终事实源”归属：
  - 共享领域包路径/包名；
  - 或直接归属 MCP 仓库；
- [ ] 冻结当前 MCP 工具名/schema/contracts 与 Liri 前端 HTTP API 契约；
- [ ] 明确 sidecar/外部依赖矩阵（LibreOffice、officecli、Playwright、ffmpeg 等）；
- [ ] 建立迁移前基线：
  - 6 类真实 MCP E2E；
  - bridge/fallback 回归；
  - `contracts` / `vendor` / `shared` hash 门禁；
  - 8 仓库 CI + DSH plugin 挂载测试。

**验收**：每个能力都有明确事实源与消费者图；基线全部通过。

### Phase 1：抽取纯领域包，消除 vendor 快照依赖（优先低耦合能力）

- [ ] 先选一个低耦合能力试点（建议 browser 驱动或 media 纯处理）：
  - 将纯逻辑从 Liri 领域包抽为共享领域包（package），不搬宿主治理/UI；
  - MCP 仓库改为依赖该共享包（替换 vendor 快照中对应部分）；
  - Liri fallback 改为消费同一共享包；
- [ ] 更新包依赖图/架构边界门禁（`lint:infra`、`lint:arch`、typecheck coverage）；
- [ ] 更新 contracts/vendor manifest/release matrix；
- [ ] 增加共享包版本一致性校验与跨仓 CI；
- [ ] 验证 MCP 仓库 typecheck/test/contracts/smoke + Liri 回归。

**验收**：试点能力只有一个实现事实源；MCP 与 Liri fallback 均通过测试；无新增循环依赖。

### Phase 2：MCP 仓库拥有能力工具面，Liri 改为消费方

- [ ] 对试点能力及后续能力，把工具注册/协议入口留在 MCP 仓库；
- [ ] Liri 桥接只保留：
  - config/env/server 解析；
  - MCP 工具适配；
  - fallback 动态加载（引用共享包/已安装包）；
- [ ] 增加失败场景真实 E2E：
  - MCP 未安装；
  - MCP 启动失败/超时；
  - MCP 执行错误；
  - sidecar 缺失；
  - workspace 越界/审批拒绝；
- [ ] 输出可观测性：`backend=mcp|builtin`、`degradedReason`、解析来源日志；
- [ ] 同步更新文档三种消费模式与迁移状态。

**验收**：MCP canonical 路径与 fallback 路径均可重复验证；前端 API/页面行为无回归。

### Phase 3：默认路径切换与 fallback legacy 标记

- [ ] 对每个能力确认默认安装/启动策略（随 Liri 打包、可选安装、外部配置）；
- [ ] 满足门槛后，将对应能力的内置 fallback 标记为 `legacy` / 仅离线：
  - 一个发布周期真实 MCP E2E 绿；
  - 审批/权限/凭据/workspace 边界验证通过；
  - 文档明确默认路径与降级路径；
- [ ] 保留回滚开关（`LIRI_*_MCP_COMMAND` / `AUTOSTART` / feature flag）；
- [ ] 更新 `docs/workbench-mcp/README.md` 的 fallback 退出条件与版本矩阵。

**验收**：每项能力有独立 legacy 决策记录，非一次性全量切换。

### Phase 4：清理退役（按能力审批后执行）

- [ ] 确认该能力无外部消费者依赖 Liri 领域包旧副本；
- [ ] 删除/迁移 Liri 内置实现（保留必要离线最小实现时需登记原因）；
- [ ] 清理对应 vendor 快照/旧 contracts 入口/死测试；
- [ ] 更新架构边界、release matrix、文档与回滚说明；
- [ ] 再次跑 8 仓库 CI、Liri 全量 MCP/pack 测试、DSH 挂载测试与桌面/Web E2E。

**验收**：删除后无红测试；回滚路径明确；无悬空包/文档引用。

---

## 六、推荐迁移顺序（小步试点 → 推广）

1. **browser 驱动/共享领域包**（边界清晰、前端交互独立）；
2. **media 纯处理**（可独立处理重依赖）；
3. **mail-calendar 工具逻辑**（凭据/配置明确留宿主）；
4. **office-doc 文档实现**（sidecar 最多，最后迁或仅迁纯逻辑）；
5. **notebook / evals 纯函数**（UI/评测宿主耦合最深，后置）；
6. 每项完成 Phase 3/4 门禁后再决定是否删除对应 fallback。

---

## 七、风险与回滚

| 风险 | 缓解 |
|---|---|
| 出现第三份实现 | Phase 0 事实源矩阵 + Phase 1 单源头检查；禁止复制实现，只允许引用同包/同仓库 |
| vendor 快照/共享包版本漂移 | 保留 `verify-contracts`、shared/vendor hash、release matrix、跨仓 workflow |
| MCP 启动失败导致前端不可用 | 保留 fallback；真实失败 E2E；`backend/degradedReason` 可观测；回滚 env |
| sidecar 差异（LibreOffice/officecli/Playwright） | 能力级依赖矩阵与 sidecar 缺失测试；文档明确降级行为 |
| 包依赖图/循环依赖 | 先抽纯领域包；跑 `lint:infra` / `lint:arch` / `lint:package-graph`；避免宿主 kernel 依赖 |
| 构建变体裁剪（DROP_*） | 共享包按需动态 import；验证 core/personal/standard/full 变体 |
| 版本/发布不同步 | release-matrix + bump 工具 + 发布 checklist；发布前跑全矩阵 |
| 并行任务冲突 | 迁移在独立分支/worktree 逐能力提交；不修改并行未提交文件 |

回滚原则：

- 每阶段可独立回滚到上一提交/版本；
- Liri 保留 `LIRI_*_MCP_COMMAND` / `AUTOSTART` 与 fallback 开关；
- MCP 仓库发布 tag 与 vendor manifest 保留历史；
- 不在未验证前删除旧实现或旧 vendor tarball。

---

## 八、总验收门禁

- Liri：
  - `bun run typecheck:baseline`
  - 相关 `lint:infra` / `lint:arch` / 包图门禁
  - 6 类能力真实 MCP-enabled E2E + fallback 回归
  - 前端 Office/Media/Browser/Notebook/Evals 相关测试不回归
- 8 个生态仓：
  - CI / Contracts Gate / MCP HTTP Smoke / Release 全绿
  - release matrix / vendor manifest / shared hash 一致
- DSH：
  - `openliri/liri-dsh-plugin` 真实 Cordis + `dsh-mcp-manager` 挂载测试通过
- 文档：
  - 能力迁移状态表、事实源归属、默认/开发/外部三种消费模式、fallback 退出条件同步更新

---

## 九、执行记录（待填充）

| 日期 | 阶段 | 能力 | 结果/提交 | 备注 |
|---|---|---|---|---|
| 2026-12-31 | 方案落盘 | — | 本文档 | 尚未开始代码迁移 |
