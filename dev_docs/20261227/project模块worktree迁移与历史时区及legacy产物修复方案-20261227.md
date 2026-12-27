# project 模块 worktree 迁移与历史时区及 legacy 产物修复方案

- Issue:
  - [#1021](https://github.com/cocosoft/Liri/issues/1021) `[bug][project] MigrationService.migrateWorktrees 未先校验 id：穿越 id 误命中项目且不安全 id 重复创建`
  - [#1022](https://github.com/cocosoft/Liri/issues/1022) `[bug][project] ImplicitEngineHook legacy artifacts.json 损坏时被静默覆盖且非原子写盘`
  - [#1023](https://github.com/cocosoft/Liri/issues/1023) `[bug][project] ProjectHistoryStore.read(since) 用字典序比较时间戳，带时区偏移 ISO 过滤错误`
- 日期：2026-12-27
- 关联文件：
  - `packages/project/src/project/MigrationService.ts`
  - `packages/project/src/project/ImplicitEngineHook.ts`
  - `packages/project/src/project/ProjectHistoryStore.ts`
  - `app/tests/project/migrationWorktreesUnsafeId.test.ts`
  - `app/tests/project/implicitEngineLegacyArtifactsBackup.test.ts`
  - `app/tests/project/projectHistoryStoreSince.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 不安全 id 重复迁移重复建项目；穿越形态 id 误命中已有项目 | `migrateWorktrees()` 先用原始 `wt.id` 调 `store.get()`（参与 `join` 路径），再清洗并退化为 `undefined` 随机生成新 id，导致路径穿越查询与幂等失效 |
| legacy artifacts.json 损坏被覆盖/非数组抛错 | `ImplicitEngineHook.persist()` legacy 分支独立 JSON.parse catch 返回空数组并 `writeFileSync` 覆盖，未接入第 2 轮的损坏备份/原子写约定 |
| `read(since)` 时区过滤错误 | 用字符串字典序比较 UTC `entry.ts` 与任意 `since`（如 `+08:00` 偏移 ISO），字典序与真实时间顺序不一致 |

**成功标准**：
- #1021：先校验/派生安全 id 再 `store.get/create`；合法 id 原样保留；不安全/缺失 id 用确定性 `migrated_<sha1>`；重复迁移幂等；穿越 id 不误命中。
- #1022：legacy artifacts.json 非法 JSON/非数组先备份 `.corrupt-<ts>.bak`，备份失败抛错避免覆盖；写盘 `.tmp`+rename。
- #1023：可解析 `since` 按 `Date.parse` 毫秒比较（时区偏移正确）；日期文件预过滤按本地日期；不可解析保留字典序兜底。

## 2. 实施原则

- `isSafeWorktreeProjectId` 校验空/点/路径分隔符/`..`/盘符/空字符/首尾空白；不安全时 seed 为原 id（非空）或 `name\0path`，sha1 前 12 位派生稳定 id；
- legacy artifacts 读取/备份抽为 `readLegacyArtifacts()` helper，保持读取失败容错且降低 persist 复杂度；
- `ProjectHistoryStore` 抽出 `formatLocalDate()` 统一 todayFile 与 since 文件日期预过滤；entry 比较优先毫秒时间戳。

## 3. 任务分解

### Task 1（RED）：新增三组回归测试

- `migrationWorktreesUnsafeId.test.ts`：不安全 id 二次迁移 skipped=1；`x/../proj_existing` 不误命中已有 `proj_existing`。
- `implicitEngineLegacyArtifactsBackup.test.ts`：非法 JSON 与非数组 JSON 均备份原始字节并保存新构件。
- `projectHistoryStoreSince.test.ts`：`since='2026-12-27T20:00:00+08:00'` 返回 mid/late；纯日期返回全部；非法 since 返回空。

先运行 `cd app && bun test tests/project/migrationWorktreesUnsafeId.test.ts tests/project/implicitEngineLegacyArtifactsBackup.test.ts tests/project/projectHistoryStoreSince.test.ts` 确认 RED（5 fail）。

### Task 2（GREEN）：实现修复

- `MigrationService`：新增 `isSafeWorktreeProjectId` / `resolveWorktreeProjectId`，先算 id 再查询；
- `ImplicitEngineHook`：新增 `LegacyArtifactEntry` 与 `readLegacyArtifacts` 损坏备份 helper，写盘原子化；
- `ProjectHistoryStore`：`formatLocalDate` + 毫秒时间比较与本地日期文件预过滤。

### Task 3：验证与收尾

- `cd app && bun test tests/project`（全部 12 files）
- `cd packages/project && bun run typecheck`
- `cd app && bun run lint:project`
- 回填本方案「实施结果」，提交修复并关闭 3 个 Issue。

## 4. 质量保证

- 新增 5 个用例先 RED 后 GREEN；`tests/project` 共 26 例全过（含既有 21 例）；
- persist complexity 随 helper 抽取下降，`lint:project` 达到 0 errors / 0 warnings；
- 合法 worktree id、日期纯日期 since 等既有行为保持。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| sha1 派生 id 与其他项目 id 碰撞 | 前缀 `migrated_` + 12 位 hash，碰撞概率极低 |
| 不安全 id 改变原 id 关联 | 原实现已丢弃不安全 id 生成随机值，现改为确定性派生可提升幂等与关联能力 |
| 备份失败时覆盖损坏文件 | `readLegacyArtifacts` 备份失败抛错，persist 外层 catch 不执行写入 |
| 时区偏移/非法 since | 可解析用毫秒，不可解析保持旧字典序；文件预过滤按本地日期 |

## 6. 明确不做

- 不改变合法 `wt.id` 的保留语义；
- 不重写历史文件命名格式；
- 不增加 since 参数校验错误码。

## 实施结果（2026-12-27）

- `MigrationService.ts`：`migrateWorktrees` 先 `resolveWorktreeProjectId` 再 `get/create`；不安全/缺失 id 使用确定性 `migrated_<hash>`，穿越 id 不再参与路径拼接；重复迁移 skipped=1。
- `ImplicitEngineHook.ts`：抽出 `readLegacyArtifacts()` 处理损坏/非数组备份并抛错保护；legacy artifacts 写盘改为 `.tmp` + rename；`persist` complexity 回落。
- `ProjectHistoryStore.ts`：`formatLocalDate()` 统一本地日期；`read(since)` 按 `Date.parse` 毫秒比较并正确换算时区偏移，非法 since 保留字典序兜底。
- 修复前 RED：新增 5 例全部失败（重复创建、误跳过、无备份、非数组 deliverables=0、since 返回空）。
- 修复后验证：
  - `cd app && bun test tests/project`：26 pass / 0 fail（12 files）
  - `cd packages/project && bun run typecheck`：通过
  - `cd app && bun run lint:project`：0 errors / 0 warnings
