# 日历刷新请求竞态防护方案

- Issue: [#1031](https://github.com/cocosoft/Liri/issues/1031) `[bug] 日历范围快速切换时旧请求晚返回覆盖当前视图，显示错月/错范围日程`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/office/OfficeCalendarPage.tsx`
- 测试：`client/src/components/views/office/__tests__/OfficeCalendarPage.dragEdit.test.tsx`

## 目标

快速切换月份/视图时，只有最新一次 `refreshMerged()` 请求可以更新 `mergedCalendar`、`calendarEvents`、`error` 与 `calendarLoading`；过期响应（成功或失败）一律丢弃。

## 方案

- 新增 `refreshSeqRef = useRef(0)`；`refreshMerged()` 入口 `const seq = ++refreshSeqRef.current;`；
- 在 `await getCalendarStatus()` 之后、`await getCalendarMerged()` 之后检查 `seq !== refreshSeqRef.current` 则直接 return；
- catch 中同样丢弃过期异常；finally 仅当 `seq === refreshSeqRef.current` 才结束 loading；
- 测试：deferred promise 挂起初始请求，切下月并让第二请求返回 `ev-2`，再 resolve 旧请求（返回 `ev-1`）⇒ store 中 `mergedCalendar` 仍为 `ev-2`。

## 实施结果（2026-12-27）

- 已修复；`OfficeCalendarPage.dragEdit.test.tsx` 8 pass；client ESLint 0 error（仅既有 exhaustive-deps warnings）。
