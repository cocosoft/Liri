# 会话系统对标 Codex/DSH 四十阶段 sidechat 标签持久化方案

**Goal:** 修复 Issue #67：Phase 38 新增的 sidechat 标签条仅存在内存，刷新后丢失；对标 DSH 已保存 tab 在重新加载后重新打开的行为。

**Architecture:**
- `sessionTabsModel` 增加版本化持久化解析/序列化：`SESSION_TABS_STORAGE_KEY=liri.session-tabs.v1`，校验字段、去重、过滤非法项、上限 20；
- `sessionTabsStore` 初始化从 localStorage 恢复，upsert/ensure/close/setTabs 均写回；localStorage 不可用/损坏时安全回退空标签；
- 现有 SessionTabBar 行为不变（切换/关闭/父标签回退）。

## Tasks

### Task 1：Issue #67 sidechat 标签条持久化
- [x] 写 RED 测试：合法项恢复、损坏/非法过滤、去重与上限、store 每次变更写回并可读取恢复。
- [x] 实现解析/序列化与 store 持久化（含 localStorage 异常安全回退）。
- [x] GREEN：14 tests（sessionTabsModel + sessionTabBar + sessionVisibility + i18n）通过；client typecheck + build 通过。

## 执行记录

| 任务 | 状态 | 提交 | 验证 |
|---|---|---|---|
| Task 1（#67） | done | 见紧随提交 | sessionTabsModel 5 pass + sessionTabBar 2 pass；i18n/sessionVisibility 回归通过；client typecheck/build 通过 |
| 交付 | done | — | 推送 origin/main；关闭 GitHub issue #67；运行 worktree 同步并重启 daemon 验证 health 200 |
