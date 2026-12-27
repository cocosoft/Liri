# 旧库 model_registry 归属唯一索引修复方案

- Issue: [#238](https://github.com/cocosoft/Liri/issues/238) `[bug] 旧库 model_registry 缺 (model_id, owner_key) 唯一约束：reSeedFromYaml ON CONFLICT 失败`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/models/ModelPricingService.ts`
  - `app/tests/ai/modelPricingLegacyPk.test.ts`（新增）

## 1. 目标与根因

旧库 `model_registry` 主键仅 `model_id`，`ALTER TABLE ADD COLUMN owner_key` 不改主键；`reSeedFromYaml` 的 `ON CONFLICT(model_id, owner_key)` 因无匹配唯一约束在旧库上报错。`SessionRouterStore` 已有同款「补唯一索引」修法可复用。

**成功标准**：旧库初始化后存在 `(model_id, owner_key)` 唯一索引，`reSeedFromYaml()` 可正常 upsert 种子行；新库复合主键行为不变。

## 2. 实施原则

- 仅改 `createRegistryTable()` 迁移收口，复用 `SessionRouterStore` 的 `PRAGMA table_info` + `CREATE UNIQUE INDEX` 方案。
- 不重建/删除旧表，不改变新库 DDL；TDD 先写旧库夹具测试。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/modelPricingLegacyPk.test.ts`：
  - 用 `Database` 在临时目录创建旧版 `model_registry`（`PRIMARY KEY (model_id)`、无 `owner_key`、含当前字段列）；
  - 插入一行 `deepseek-chat`（`display_name='legacy-old'`、`is_custom=0`）使初始化不重新播种；
  - `ModelPricingService.getInstance(dbPath)` → `initialize()` → `reSeedFromYaml()`；
  - 断言 `reSeedFromYaml()` 不再 reject（返回更新数 > 0），`deepseek-chat` 的 displayName 被 YAML 种子更新，且 `PRAGMA index_list(model_registry)` 含 `ux_model_registry_owner`；
  - 清理关闭/删除临时目录（Windows 句柄失败忽略）。
- 先运行确认失败（RED）。

### Task 2：实现

- `ModelPricingService.createRegistryTable()` 末尾（补 `owner_key` 后、唯一 UUID 索引附近）：
  ```ts
  const cols = await new Promise<{ name: string; pk: number }[]>((resolve, reject) =>
    this.db!.all(`PRAGMA table_info(${REGISTRY_TABLE})`, (err, rows) =>
      err ? reject(err) : resolve((rows ?? []) as Array<{ name: string; pk: number }>)
    )
  );
  const pkCols = new Set(cols.filter(c => c.pk > 0).map(c => c.name));
  if (!pkCols.has('owner_key')) {
    // 旧库主键单列 model_id，补与 ON CONFLICT(model_id, owner_key) 匹配的唯一索引
    await new Promise<void>((resolve, reject) =>
      this.db!.run(
        `CREATE UNIQUE INDEX IF NOT EXISTS ux_${REGISTRY_TABLE}_owner ON ${REGISTRY_TABLE}(model_id, owner_key)`,
        (err: Error | null) => (err ? reject(err) : resolve())
      )
    );
  }
  ```

### Task 3：验证与交付

- 运行新测试 + `modelPricingOwnerScope` / `modelPricingUpsert` / `modelRegistryDiscoverStale`；`app` typecheck、改动文件 ESLint；提交修复（`Fixes #238`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 真实旧 schema 夹具验证 `PRAGMA` 探测与唯一索引补建；新测试断言 reSeed 生效与索引存在。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 旧库已有重复 `(model_id, owner_key)` 无法建索引 | 旧库主键为 model_id，不可能存在同 model_id 多行；索引创建安全 |
| 新库重复建索引 | 仅 `pkCols` 不含 owner_key 时创建，且 `IF NOT EXISTS` 幂等 |
| 旧库仍保留 model_id 全局唯一限制 | 本次只修 ON CONFLICT 匹配；多租户同模型名需表重建，另行评估 |

## 6. 明确不做

- 不重建旧 `model_registry` 表主键（风险高、需数据搬迁）。
- 不改 `upsertPricing` / `reSeedFromYaml` SQL 语义。
- 不改其他表迁移逻辑。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #238）
- `ModelPricingService.createRegistryTable()`：补 `owner_key` 后读取 `PRAGMA table_info(model_registry)`；旧库主键不含 `owner_key` 时创建 `ux_model_registry_owner (model_id, owner_key)` 唯一索引（`IF NOT EXISTS`），新库复合主键不额外建索引。
- 新增 `modelPricingLegacyPk.test.ts`：旧版 schema 夹具（PRIMARY KEY model_id）→ initialize → reSeedFromYaml 成功（原报 ON CONFLICT 约束不匹配），种子行被更新且索引存在。
- 验证：后端定向回归 **17 pass / 0 fail**；`app` typecheck 通过；改动文件 ESLint 0 error。
