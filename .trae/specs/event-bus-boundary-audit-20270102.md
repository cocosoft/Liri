# 事件总线多实例与桥接边界审计（#2967，2027-01-02）

- 状态：✅ 审计与登记收口（16 个运行时事件总线符号全部登记 owner/职责/清理方式；未登记第二事件源门禁落地）
- 关联：Issue #2967；父方案 [core-skeleton-independent-findings-hardening-20270101.md](core-skeleton-independent-findings-hardening-20270101.md) §6；规则 R01-001
- owner：core-skeleton-governance；复审：2027-06-30
- 事实源：`.trae/architecture/event-bus-registry.json`

## 1. 结论（分类边界）

- **统一事件总线**：仅 `EventBusImpl` / `globalEventBus` / `createEventBus`（kernel）；`TypedEventBus` 为新代码的类型安全变体。
- **领域桥接/包装（允许，已登记）**：
  - `UiEventBus` / `uiEventBus`：封装 `globalEventBus` 的 UI 领域帮助类，不是独立事件源。
  - `InternalEventBus`：旧 Agent 事件总线兼容包装（`@deprecated`，委托 `globalEventBus`），待旧调用方迁移后删除。
  - `SessionLifecycleEventBus` / `getGlobalEventBus` / `resetGlobalEventBus`：会话生命周期领域总线（继承 `EventBusImpl`；进程级单例由 accessor 持有）。
  - `VoiceEventBus`：语音会话领域总线（每 VoiceSession 一台；状态镜像留在领域层）。
  - `channelEventBus`：通道领域总线（懒加载代理；高频通道事件不污染全局，跨域事件经桥接泛洪）。
  - `getCalendarEventBus`：日历/定时任务领域总线（infra 单例；office/office-calendar 兼容出口引用同一实现，不是第二事实源）。
- **桥接（允许，已登记）**：
  - `setupEventBridges`：`channelEventBus → globalEventBus` 选择性桥接；`bridgeCleanups` 可释放；`destroyEventBridges` 用于清理。
  - `initEventBusOTelBridge`：`globalEventBus → OTel spans` 只读遥测桥，不改变广播语义。

## 2. 审计发现

- 原始信号（288 行/127 文件）包含大量消费方调用点与注释提及，不是 127 个独立总线；实际**运行时导出符号 16 个**（见 registry）。
- 没有发现第二套「业务事实源」事件总线：UI/Agent/Calendar/Voice/Session/Channel 均为领域总线或包装/桥接；持久化事实源仍是会话事件日志 `events.jsonl` / `SettlementOutbox`，不由 EventBus 承担。
- 旧 `InternalEventBus` 是兼容包装（委托 `globalEventBus`），列为本期登记的遗留项，不再新增同类第二实现。

## 3. 门禁与验证

- 新增 `.trae/architecture/event-bus-registry.json`（version 1，owner/reviewBy）登记全部 16 个符号：class / singleton / factory / wrapper / bridge / helper，含 owner、职责、作用域、生命周期与清理方式。
- 新增 `app/tests/gates/eventBusRegistry.test.ts`：
  - 扫描 `app/src`、`client/src`、`packages/*/src` 生产源码中导出的 `*EventBus*` / `*EventBridges*` 符号，必须与登记表 `name@file` 完全匹配（新增未登记即失败）；
  - 校验登记项 owner/role/file/cleanup 非空，bridge 必须声明 from/to；
  - 负向自证：新增 `NewGlobalEventBus@packages/x/src/new.ts` 必报。
- 验证：`bun test tests/gates/eventBusRegistry.test.ts` → **2 pass / 0 fail**（95 expect）；既有 EventBus 语义/桥接测试保持通过（`packages/kernel/tests/EventBus*`、`app/tests/session/SessionLifecycleEventBus.test.ts`、`app/tests/voice/VoiceEventBus.test.ts` 等）。

## 4. 遗留边界

- `InternalEventBus` 兼容包装仍需在旧调用方迁移完成后按 CD01–CD09 删除（owner：agent；reviewBy：2027-06-30）。
- `Office` 与 `office-calendar` 的 `CalendarEventBus` 文件是兼容 re-export（运行时共享 infra 单例），后续包收敛时一并评估删除。
- 本次冻结的是「不得新增未登记事件总线/第二事件源」；订阅/退订/错误隔离/重放语义由既有 `EventBusSemantics`/`EventBusHistory`/桥接测试覆盖。
