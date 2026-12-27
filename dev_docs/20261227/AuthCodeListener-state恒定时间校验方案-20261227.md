# AuthCodeListener state 恒定时间校验方案

- Issue: [#1084](https://github.com/cocosoft/Liri/issues/1084) `[security][oauth] AuthCodeListener 回调 state 使用普通 !== 比较（非恒定时间），未复用 #202 恒定时间校验口径（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/system/auth/auth-code-listener.ts`、`app/tests/oauth/authCodeListenerStateCompare.test.ts`（新增）

## 目标

AuthCodeListener 回调 state 使用 SHA-256 摘要 + timingSafeEqual 恒定时间比较；错误/缺失 state 仍 400 + reject；正确 state 正常 resolve。

## 方案

### Task 1（TDD）：恒定时间 state 比较

**Files:**
- Modify: `packages/infra/src/system/auth/auth-code-listener.ts`
- Test: 新建 `app/tests/oauth/authCodeListenerStateCompare.test.ts`

**Interfaces:**
- import `{ createHash, timingSafeEqual } from 'node:crypto'`；
- 新增私有方法：
  ```ts
  private isStateValid(state: string | undefined): boolean {
    if (typeof state !== 'string' || this.expectedState === null) return false;
    const expectedDigest = createHash('sha256')
      .update(this.expectedState, 'utf8')
      .digest();
    const actualDigest = createHash('sha256').update(state, 'utf8').digest();
    return timingSafeEqual(expectedDigest, actualDigest);
  }
  ```
- `validateAndRespond`：`if (!this.isStateValid(state))` 分支保持 400 Invalid state + reject。

**Steps:**
- [ ] **Step 1: 写失败测试**：
  - 读取源码断言包含 `timingSafeEqual`（当前不含 → 失败）；
  - 行为测试：用随机空闲端口（先 listen(0) 获取空闲端口后关闭）启动 `new AuthCodeListener('/callback', port).start(port)`，`waitForAuthorization('state-abc', onReady)`；onReady 发起 HTTP GET `/callback?code=c&state=wrong`；断言 waitForAuthorization rejects 'Invalid state parameter'；随后 close；
  - 正确 state 测试（可新 listener）：GET `state=state-abc` ⇒ wait resolve 'c'；close。
- [ ] **Step 2: 验证失败**：源码不含 timingSafeEqual。
- [ ] **Step 3: 最小实现**：crypto 导入 + isStateValid。
- [ ] **Step 4: 验证通过**：新测试 + 认证/OAuth 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- state 校验使用 SHA-256 + timingSafeEqual（长度无关）；缺失/错误 state 400+reject；正确 state resolve code；
- 监听器端口/回调路径/空闲 timer/close 行为保持；
- 既有相关测试通过。

## Review Focus

- timingSafeEqual 两侧摘要均固定 32 字节，避免长度侧信道；
- expectedState 未设置/缺失 state 返回 false；
- 测试可靠关闭 listener/server，避免端口占用；
- 不改变成功/错误 HTTP 状态与文案。
