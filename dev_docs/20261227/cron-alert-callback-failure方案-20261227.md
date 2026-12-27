# 告警回调失败不占用冷却方案

- Issue: [#969](https://github.com/cocosoft/Liri/issues/969) `[bug] CronAlertService 告警回调抛错仍记录冷却，1 小时内重试不再告警`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronAlertService.ts`、`app/tests/tasks/cron/cronAlertServiceFailure.test.ts`

## 目标

`onAlert` 回调抛错时本次告警视为未发送：不写入 `lastAlertAt`，下一次失败检查仍可重试；回调成功后写入冷却，冷却期内继续抑制重复告警。

## 方案

### Task 1（TDD）：成功后设置冷却

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronAlertService.ts`
- Test: 新建 `app/tests/tasks/cron/cronAlertServiceFailure.test.ts`

**行为：**
- `check`：
  - 先判断阈值与冷却；
  - `try { this.onAlert(...); this.lastAlertAt.set(job.id, now); logger.info(...); } catch (err) { handleError(...); }`；
  - 回调抛错不写冷却。
- `resetCooldown`/阈值逻辑不变。

**Steps:**
- [x] **Step 1: 写失败测试**：after=1/cooldown=1h；回调首次抛错 → 第二次 check 再次调用回调；关闭抛错后第二次成功；第三次 check 冷却期内不调用。
- [x] **Step 2: 验证失败**：当前第二次 check 因冷却直接 return，回调调用次数仍为 1。
- [x] **Step 3: 最小实现**：把 lastAlertAt.set 移到回调成功后。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 回调抛错时 handleError 记录、不设置冷却、下一次可重试；
- 回调成功后写入冷却，冷却期内不再调用；
- resetCooldown、阈值 includeSkipped 等逻辑不回归；
- 回调抛错不向外传播；
- cron 全量测试通过。

## Review Focus

- lastAlertAt.set 放在 onAlert 成功之后（logger 前/后均可，但失败不写）；
- 保持 catch 内部 handleError；
- 不改变 reason 文案/冷却判断；
- 测试用短 job 对象不依赖调度器；
- 保持 Map 清理 resetCooldown 不变。
