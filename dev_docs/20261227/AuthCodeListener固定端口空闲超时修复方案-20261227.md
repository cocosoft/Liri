# AuthCodeListener 固定端口空闲超时修复方案

- Issue: [#1130](https://github.com/cocosoft/Liri/issues/1130) `[bug][auth] AuthCodeListener.start(固定端口) 分支未启动 10 分钟空闲超时，文档契约失效且端口可能长期占用（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/system/auth/auth-code-listener.ts`、`app/tests/oauth/authCodeListenerIdleTimer.test.ts`（新增）

## 目标

start(port) 固定端口绑定成功后启动空闲超时 timer；绑定失败不启动；既有 preferredPort/范围扫描保持。

## 方案

### Task 1（TDD）：固定端口分支启动 timer

**Files:**
- Modify: `packages/infra/src/system/auth/auth-code-listener.ts`
- Test: 新建 `app/tests/oauth/authCodeListenerIdleTimer.test.ts`

**Interfaces:**
- `start(port?)`：
  ```ts
  // 指定了固定端口，直接绑定
  if (port) {
    const bound = await this.tryBind(port);
    this.preferredPort = port;
    this.startIdleTimer();
    return bound;
  }
  ```
  - tryBind 失败时异常直接抛出，不启动 timer。

**Steps:**
- [x] **Step 1: 写失败测试**：
  - 获取空闲端口；`const listener = new AuthCodeListener('/callback', port); await listener.start(port);`
  - 断言 `(listener as unknown as { idleTimer: unknown }).idleTimer` 非 null（当前固定端口分支未启动 timer 失败）；`listener.close()` 后 idleTimer 已清（clearTimeout；可置 null 更好）；
  - 既有状态校验/回调测试（authCodeListenerStateCompare）回归。
- [x] **Step 2: 验证失败**：idleTimer 为 null。
- [x] **Step 3: 最小实现**：分支绑定成功设置 preferredPort + startIdleTimer。
- [x] **Step 4: 验证通过**：新测试 + authCodeListenerStateCompare + 认证回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 固定端口 start 成功后 idleTimer 已建立；close 清理 timer 并停止监听；
- preferredPort/范围扫描既有实现不受影响；
- 既有测试全部通过。

## Review Focus

- close() 目前仅 clearTimeout 未置 null；可在 close 中 `this.idleTimer=null` 便于测试/避免悬挂引用（行为不变）；
- 测试通过私有 cast 检查 timer 并确保 finally close，避免真实 10 分钟等待；
- 绑定失败路径不启动 timer；
- 不改变 IDLE_TIMEOUT_MS 常量值。
