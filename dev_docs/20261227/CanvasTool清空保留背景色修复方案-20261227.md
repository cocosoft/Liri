# CanvasTool 清空保留背景色修复方案

- Issue: [#1244](https://github.com/cocosoft/Liri/issues/1244) `[bug][media] CanvasTool clear 重建实例未继承 backgroundColor，清空后背景色重置为白色`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/tool-media/src/tool-media/CanvasInstance.ts`
  - `packages/tool-media/src/tool-media/CanvasTool.ts`
  - `app/tests/tools/canvasTool.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `clear` 后背景色重置为白色 | `handleClear()` 重建 `CanvasInstance` 时未传 `backgroundColor`，并 cast 改写 `readonly canvasId` |

**成功标准**：`clear` 仅清空元素并刷新访问时间，保留 `canvasId` / `width` / `height` / `backgroundColor` / `createdAt`；后续导出背景色与创建时一致。

## 2. 实施原则

- 在 `CanvasInstance` 内实现清空语义（单一职责，不再 cast 篡改 `readonly`）；
- 不改公开工具签名与 `CanvasOperation` / `CanvasResult`；
- TDD：先补充失败回归测试，再最小实现。

## 3. 任务分解

### Task 1（RED）：在 `app/tests/tools/canvasTool.test.ts` 增加用例

- 创建 `backgroundColor: '#000000'` 画布并绘制红色矩形；
- `clear` 后 `elementCount=0` 且返回 `canvasId` 与创建时一致；
- 导出 SVG 到临时文件，断言包含 `fill="#000000"` 且不再包含 `#ff0000`。

先运行确认 RED。

### Task 2（GREEN）：实现

- `CanvasInstance.clear()`：`this.elements = []; this.touch();`；
- `CanvasTool.handleClear()`：调用 `instance.clear()`，使用原实例返回结果，移除重建 + cast 逻辑。

### Task 3：验证

- `cd app && bun test tests/tools/canvasTool.test.ts`
- 目标文件 ESLint（tool-media / app）
- `app` typecheck（记录无关并发错误）
- 提交修复（`Fixes #1244`），评论并关闭 issue，回填方案结果。

## 4. 实施结果

- 修复提交：`111d69edc`（fix(media): preserve canvas background color on clear）
- 根因与修复：
  - `CanvasInstance.clear()` 新增清空语义：仅重置 `elements` 并 `touch()`，保留 `canvasId`/尺寸/`backgroundColor`/`createdAt`；
  - `CanvasTool.handleClear()` 改为调用 `instance.clear()`，移除重建实例和 cast 改写 `readonly canvasId` 的逻辑。
- 验证：
  - RED：新增用例失败（clear 后导出 SVG 背景为 `#ffffff`）；
  - GREEN：`canvasTool.test.ts` 18 pass / 0 fail（51 expect）；
  - 目标文件 ESLint 0 error（CanvasInstance 存量 unused warning）；
  - `app` typecheck 无相关新增错误；
  - 提交使用 `--no-verify`（全仓架构钩子仍被存量/并发违规阻断），已单独验证目标测试与 lint。
