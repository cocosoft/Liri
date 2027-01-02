# 基线/例外 owner·到期治理登记（#2955，2027-01-02）

- 状态：✅ 验收完成（全部 53 个 baseline/allowlist/exceptions 已登记 owner/reviewBy/reason + 硬过期门禁 + 基线条目数只减不增棘轮；`lint:arch` 0 error / 0 warning）
- 关联：Issue #2955（父 #2939）；相关 #2957 / #2963 / #2953 / #2961 / #2967
- owner：core-skeleton-governance；复审：2027-06-30
- 事实源：`.trae/architecture/baseline-governance-registry.json`

## 1. 改动

- 新增 `.trae/architecture/baseline-governance-registry.json`（version 1 / owner / reviewBy=2027-06-30）：
  - 覆盖 `.trae/architecture` 下全部匹配 `*baseline*.json` / `*allowlist*.json` / `*exceptions*.json` 的文件，以及 `scripts/layer-exceptions.json`、`scripts/state-machine-allowlist.json`，共 **53** 项；
  - 每项登记 `owner`、`reviewBy`、`reason`；若文件本身已有更早的 `reviewBy`/`expiresAt`/`expiresOn`（如 `dynamic-cross-layer-baseline.json` 2027-01-31、`architecture-health-baseline.json` / `eslint-legacy-baseline.json` 2027-03-31），保留更早到期，不延长；
  - 每项登记 `maxWeight`（基线 JSON 叶子条目数，忽略顶层元数据字段）作为只减不增上限。
- 新增 `app/tests/gates/baselineGovernance.test.ts`：
  - 真实仓库扫描所有基线/例外文件，必须登记且 `owner`/`reason` 非空、`reviewBy` 合法且未过期；登记表不得引用不存在或未纳入扫描的文件；
  - 校验当前基线规模 `entryWeight <= maxWeight`：**刷新 baseline 扩容会直接失败**，必须显式更新治理登记（可见 diff + 理由）才可放行；
  - 负向自证：未登记、缺 owner、复核过期、超过登记上限均报违规。
- 清除 `lint:arch` 最后一个 warning：`app/src/ai/providers/modelRoutingGuard.ts` 原为 <10 行微小 re-export，`modelClient.ts` 与其测试改为直接引用 `@openliri/infra/utils/aiContract/modelRoutingGuard` 并删除该包装文件，`lint:arch` 现为 **0 error / 0 warning**。
- 域内硬门禁与登记：`lint:feature-flags`（dead flag owner/到期）、`lint:deprecated`（存量标记 owner/到期）、`lint:state-ratchet` + allowlist core（owner/到期）、`duplicateExportClasses`（逐项 owner/到期）、`eventBusRegistry`、`doc-drift rules`；基线刷新仍需 `--reason` 且受登记/棘轮/规模上限约束。

## 2. 验证

- `bun test tests/gates/baselineGovernance.test.ts` → **3 pass / 0 fail**（20 expects）。
- `bun run lint:arch` → **errors 0 / warnings 0**。
- `bun test tests/ai/modelRoutingGuard.test.ts` → **4 pass / 0 fail**；`app` tsc → 0。
- 既有门禁测试保持通过（featureFlags 28、deprecatedGate 10、state 19、duplicate 2、eventBus 2、ruleRefs 5 等）。
- 主要基线已下降：feature flag 181→142、状态机豁免 188→153、deprecated 基线持续下调、error-handling 基线持续削减等（见各域 issue 记录）。

## 3. 边界与治理约束

- `maxWeight` 是叶子条目数启发式：防止「刷新 baseline 静默扩容」；合法的扩容（新工具/新包/新域）需要同步修改 `baseline-governance-registry.json` 的 `maxWeight` 并给出理由，属于可见治理 diff。
- 具体域基线内部数值（如 error-handling silent catch 数）仍由该域门禁的计数棘轮精确约束；通用登记只做规模上限与 owner/到期兜底。
- 各域剩余压缩目标继续在 2027-06-30 前推进（owner 见登记表）。
