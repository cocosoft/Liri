# kernel InboundGatewayService 路由转发修复方案

- Issue: [#519](https://github.com/cocosoft/Liri/issues/519) `[bug][kernel] InboundGatewayService 转发代理 route 忽略已注册实现与 envelope，注册后仍恒返回未注册拒绝`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/spi/InboundGatewayService.ts`
  - `packages/kernel/tests/InboundGatewayService.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 注册 `registerInboundGatewaySpi` 后实现从不被调用 | `_proxy.route` 是固定桩，直接 `Promise.resolve({ accepted:false, reason:'inbound gateway not registered' })`，未检查 `_service` |
| 入站 `envelope` 未传递 | 代理未声明/转发 `envelope` 形参 |
| 入站管线注册后仍恒被拒绝 | 同上：注册对行为无影响，属于静默失效（违反端口「注册后生效」契约） |

**成功标准**：未注册时 `route(envelope)` 仍返回未注册裁决 `{ accepted:false, reason:'inbound gateway not registered' }`；注册后 `route(envelope)` 调用已注册实现并原样转发 `envelope`，返回实现的裁决。

## 2. 实施原则

- 只修正 `_proxy.route` 为延迟绑定转发，不改端口契约/注册函数签名。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增回归测试

新增 `packages/kernel/tests/InboundGatewayService.test.ts`：

1. 未注册时调用 `resolveInboundGateway().route(envelope)`，断言返回 `{ accepted:false, reason:'inbound gateway not registered' }`；
2. 调用 `registerInboundGatewaySpi(container, fakeImpl)` 注册记录入参的假实现；
3. 调用 `resolveInboundGateway().route(envelope)`，断言假实现被调用、收到的 `envelope` 与传入对象深等、返回值透传实现裁决（`{ accepted:true, sessionId }`）。

先运行 `cd packages/kernel && bun test tests/InboundGatewayService.test.ts` 确认 RED。

### Task 2（GREEN）：延迟绑定转发

修改 `packages/kernel/src/core/spi/InboundGatewayService.ts`：

```ts
const _proxy: IInboundGatewayPort = {
  route: (envelope) =>
    _service
      ? _service.route(envelope)
      : Promise.resolve({
          accepted: false,
          reason: 'inbound gateway not registered',
        }),
};
```

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #519`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖未注册降级与注册后 envelope 转发/裁决透传；
- 内核既有 155 条测试不回归；
- 不改动其他 SPI 文件与通道侧实现。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 模块当前标记为 UW（预留端口，生产中暂无消费者） | 端口契约与注册函数已公开，修复后未来接线无需再排查；无消费者 ⇒ 零运行时行为回归 |
| 测试写入模块级 `_service` 影响同进程后续测试 | 其他内核测试不消费 `resolveInboundGateway()`；用例内先测未注册分支再注册假实现 |

## 6. 明确不做

- 不改动 `setupChannels` / `InboundGatewayPortAdapter` 等上层实现与接线；
- 不修正 `route` 之外的契约设计。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/spi/InboundGatewayService.ts`：`_proxy.route` 改为 `_service` 存在时转发 `envelope` 并返回实现结果，未注册时保留未注册裁决。
- 回归测试（`packages/kernel/tests/InboundGatewayService.test.ts`）新增 1 例，覆盖未注册降级 + 注册后入参转发与裁决透传。
- 修复前 RED：注册假实现后仍返回 `{ accepted:false, reason:'inbound gateway not registered' }`，假实现未被调用。
- 修复后验证：
  - `cd packages/kernel && bun test`：156 pass / 0 fail（19 files）
  - `cd packages/kernel && bun run typecheck`：通过
