# 已发送标签页搜索结果显示修复方案

- Issue: [#749](https://github.com/cocosoft/Liri/issues/749) `[bug] 已发送标签页搜索邮件时结果写入 mailList 却渲染 mailSentList，界面无任何搜索结果`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/office/OfficeMailPage.tsx`
- 测试：`client/src/components/views/office/__tests__/OfficeMailPage.status.test.tsx`

## 目标

在「已发送」标签页输入搜索关键词后页面展示搜索结果（与写入的 `mailList` 数据源一致）；清空搜索恢复原标签页列表；搜索无结果时展示通用空态而非「暂无已发送邮件」。

## 方案

- `currentMails` 选择顺序改为：`debouncedSearch ? mailList : activeTab === "sent" ? mailSentList : mailList`；
- 空态文案判断增加 `|| debouncedSearch`，搜索无结果时使用「暂无邮件」；
- 测试：已配置并切到「已发送」后输入搜索词，断言 `searchMail` 被调用且页面展示匹配邮件。

## 实施结果（2026-12-27）

- 已修复；`OfficeMailPage.status.test.tsx` 7 pass；client ESLint 0 error（仅既有 exhaustive-deps warning）。
