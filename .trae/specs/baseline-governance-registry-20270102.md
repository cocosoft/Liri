# 基线/例外 owner·到期治理登记（#2955，2027-01-02）

- 状态：🚧 进行中（已完成全部 53 个 baseline/allowlist/exceptions 的 owner/reviewBy/reason 登记与硬过期门禁；warning→阻断与逐域基线只减不增继续按域推进）
- 关联：Issue #2955（父 #2939）；相关 #2957 / #2963 / #2953 / #2961 / #2967
- owner：core-skeleton-governance；复审：2027-06-30
- 事实源：`.trae/architecture/baseline-governance-registry.json`

## 1. 现状与问题

- `.trae/architecture` 下存在 40+ baseline/allowlist/exception 文件，大量缺少 owner / 复核到期；部分骨架级问题曾以 warning 或可刷新基线存在。
- 本轮已为事件总线、feature flag、deprecated 标记、状态机豁免、重复导出类等补齐逐项/登记 owner/到期与 fail-closed 门禁（见各自 registry 与测试）。

## 2. 本轮改动

- 新增 `.trae/architecture/baseline-governance-registry.json`（version 1 / owner / reviewBy=2027-06-30）：
  - 覆盖 `.trae/architecture` 下全部匹配 `*baseline*.json` / `*allowlist*.json` / `*exceptions*.json` 的文件，以及 `scripts/layer-exceptions.json`、`scripts/state-machine-allowlist.json`，共 **53** 项；
  - 每项登记 `owner`、`reviewBy`、`reason`；若文件本身已有更早的 `reviewBy`/`expiresAt`/`expiresOn`（如 `dynamic-cross-layer-baseline.json` 2027-01-31、`architecture-health-baseline.json` / `eslint-legacy-baseline.json` 2027-03-31），保留更早到期，不延长。
- 新增 `app/tests/gates/baselineGovernance.test.ts`：
  - 真实仓库扫描所有上述基线/例外文件，必须登记且 `owner`/`reason` 非空、`reviewBy` 合法且未过期；登记表不得引用不存在或未纳入扫描的陈旧文件；
  - 负向自证：未登记、缺 owner、复核过期均报违规。
- 现有各域硬门禁保持：
  - `lint:feature-flags`（dead flag owner/到期）、`lint:deprecated`（存量标记 owner/到期）、`lint:state-ratchet` + allowlist core（owner/到期）、`duplicateExportClasses`、`eventBusRegistry`、`doc-drift rules` 等；基线刷新仍需 `--reason` 且受登记/棘轮约束。

## 3. 验证

- `bun test tests/gates/baselineGovernance.test.ts` → **2 pass / 0 fail**（12 expects）。
- 既有门禁测试保持通过（featureFlags 28、deprecatedGate 10、state 19、duplicate 2、eventBus 2、ruleRefs 5 等）。
- typecheck：`bun run typecheck:scripts`（脚本改动无）；测试文件 ESLint 0 error。

## 4. 仍需推进（本 issue 未关闭部分）

- **warning → 阻断**：`lint:arch` 剩余 warning（如 `<10` 行微小文件）与各域 warning 级骨架问题需按切片升级为 error；本轮未改变既有 warning 语义（避免与并行会话冲突）。
- **逐域基线只减不增**：通用 registry 保证所有基线有 owner/到期，但各域 baseline 的 count 棘轮仍由各自门禁实现；`--update --reason` 仍可刷新基线（带理由、可见 diff），需逐域继续收紧为禁止扩张或双人复核。
- **基线数量下降**：feature flag 181→142、状态机豁免 188→153、deprecated 基线持续下调等已在各子 issue 记录；剩余基线待各域 owner 在 2027-06-30 前按计划压缩。
