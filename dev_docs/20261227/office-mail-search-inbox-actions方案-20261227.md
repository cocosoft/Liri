# 已发送标签页搜索结果收件箱动作修复方案

- Issue: [#847](https://github.com/cocosoft/Liri/issues/847) `[bug] 已发送标签页打开收件箱搜索结果不标记已读且无删除操作`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/office/OfficeMailPage.tsx`
- 测试：`client/src/components/views/office/__tests__/OfficeMailPage.status.test.tsx`

## 目标

搜索结果仅来自 INBOX，因此无论当前标签页是收件箱还是已发送，打开搜索结果都应执行收件箱动作（标记已读、显示删除入口）。

## 方案

- 新增 `const isInboxResult = activeTab === "inbox" || Boolean(debouncedSearch);`；
- `handleOpenMail` 标记已读判断由 `activeTab !== "inbox"` 改为 `!isInboxResult`；
- 详情删除按钮与列表删除图标显示条件由 `activeTab === "inbox"` 改为 `isInboxResult`；
- 测试：已发送标签页搜索结果带 `uid: 42`，点击打开后断言 `patchMailRead('42', true)` 被调用且详情显示「删除」按钮。

## 实施结果（2026-12-27）

- 已修复；`OfficeMailPage.status.test.tsx` 7 pass；client ESLint 0 error（仅既有 exhaustive-deps warning）。
