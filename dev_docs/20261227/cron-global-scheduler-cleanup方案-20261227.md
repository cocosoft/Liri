# GlobalCronScheduler 资源清理方案

- Issue: [#1156](https://github.com/cocosoft/Liri/issues/1156) `[bug] stopGlobalCronScheduler 未关闭 CronRunLog 连接，启动失败遗留半初始化单例`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/GlobalCronScheduler.ts`、`app/tests/tasks/cronGlobalSchedulerCleanup.test.ts`

## 目标

`stopGlobalCronScheduler()` 关闭本次 ensure 创建的 CronRunLog、store 并清空 instance/runLog/store/initialized；ensure 的 start 抛错时不残留半初始化实例/连接且可重新 ensure。

## 方案

### Task 1（TDD）：runLog 模块级引用与 start 失败清理

**Files:**
- Modify: `packages/tasks/src/tasks/cron/GlobalCronScheduler.ts`
- Test: 新建 `app/tests/tasks/cronGlobalSchedulerCleanup.test.ts`

**行为：**
- 新增 `let runLog: CronRunLog | null = null;`；
- ensure：
  - `const rl = new CronRunLog(resolveDbPath()); await rl.init(); runLog = rl;`
  - `instance = new CronScheduler(..., rl, ...)`；
  - `try { await instance.start(); } catch (err) { instance?.stop(); instance = null; if (runLog) { await runLog.close().catch(()=>{}); runLog = null; } if (store) { await store.close().catch(()=>{}); store = null; } throw err; }`（错误处理按项目 handleError/logger 规范，不吞原错误）；
- stop：
  - stop instance/null；
  - 若 runLog：try close（失败 logger.warn/handleError）并置 null；
  - 若 store：await close 并置 null；
  - initialized=false。
- 重复 stop 幂等安全。

**Steps:**
- [x] **Step 1: 写失败测试**：隔离 LIRI_DATA_DIR；spyOn(CronRunLog.prototype,'close')；ensure 成功后 stop，断言 close 调用次数增加、getGlobalCronScheduler()=null、isGlobalCronSchedulerStarted()=false。
- [x] **Step 2: 验证失败**：当前 stop 不调用 runLog.close（spy 0）。
- [x] **Step 3: 最小实现**：模块级 runLog + stop 关闭 + start 失败清理。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- stop 关闭 CronRunLog 连接并清空引用；
- stop 后 getGlobalCronScheduler() 为 null、isGlobalCronSchedulerStarted() false；
- 重复 stop 不抛错；
- ensure start 失败清理 instance/runLog/store 后可再次 ensure；
- 不影响 selfWake 晚接线测试；
- cron 全量测试通过。

## Review Focus

- 关闭 runLog 失败不阻断 store 清理/后续 stop（记录错误）；
- start 失败清理后 rethrow 原错误；
- 不在已 instance 时覆盖 runLog；
- stop 顺序 instance -> runLog -> store；
- 测试隔离数据目录并在 afterAll 恢复 env/删除临时目录。
