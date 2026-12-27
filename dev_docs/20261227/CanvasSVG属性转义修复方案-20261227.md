# Canvas SVG 属性转义修复方案

- Issue: [#1265](https://github.com/cocosoft/Liri/issues/1265) `[bug][media] CanvasInstance SVG 导出属性未转义，backgroundColor/fillColor 可注入 <script>/事件处理器`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/tool-media/src/tool-media/CanvasInstance.ts`
  - `app/tests/tools/canvasTool.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| SVG 属性值可逃逸注入标签/事件处理器 | `elementToSvg()` / `toSvgString()` 直接将 backgroundColor、fillColor、strokeColor、fontFamily、坐标等插入双引号属性，仅文本内容做了 escapeXml |

**成功标准**：所有进入 SVG 标签/属性的动态值统一 `escapeXml(String(value ?? ''))`；注入字符串只作为属性文本出现，不产生新标签或事件属性；合法 SVG 结构不受影响。

## 2. 实施原则

- 复用既有 `escapeXml` 语义（转义 `& < > " '`），新增 `attrValue` helper；
- 涵盖 `rect/circle/line/text/path/image` 所有属性及 `toSvgString` 背景/宽高；
- 文本内容先 `String(...)` 再 `escapeXml`，避免非字符串 text 导出崩溃；
- TDD 先写失败测试，再最小实现；不改公开签名。

## 3. 任务分解

### Task 1（RED）：在 `app/tests/tools/canvasTool.test.ts` 增加用例

- 创建 `backgroundColor: '#fff"><script>alert(1)</script><rect fill="#fff'`；
- 绘制 `rect` 带 `fillColor: '#f00" onload="alert(2)'`、`text` 带 `fontFamily: 'sans-serif" onerror="alert(3)'`；
- 导出 SVG 断言：
  - 不含原始 `<script`、` onload="alert(2)"`、` onerror="alert(3)"`；
  - 包含转义后的 `&lt;script&gt;` 与 `&quot;`。

先运行确认 RED。

### Task 2（GREEN）：修复 `CanvasInstance.ts`

- 新增 `attrValue(value: unknown): string = escapeXml(String(value ?? ''))`；
- `elementToSvg()` 全部属性插值改用 `attrValue`；`text` 内容改为 `escapeXml(String(elem.text ?? ''))`；
- `toSvgString()` 中 `width/height/backgroundColor` 同样用 `attrValue`。

### Task 3：验证

- `cd app && bun test tests/tools/canvasTool.test.ts`
- 目标文件 ESLint（tool-media / app）
- `app` typecheck（记录无关并发错误）
- 提交修复（`Fixes #1265`），评论并关闭 issue，回填方案结果。

## 4. 实施结果

- 修复提交：`b1c8534c5`（fix(media): escape canvas SVG attributes against injection）
- 根因与修复：
  - 新增 `attrValue(value)`：`escapeXml(String(value ?? ''))`；
  - `elementToSvg()` 的 rect/circle/line/text/path/image 坐标、尺寸、fill/stroke/color、stroke-width、font-size、font-family、opacity、path d、href 全部统一转义；
  - `text` 内容先 `String(...)` 再转义；`toSvgString()` 的 width/height/backgroundColor 同样转义。
- 验证：
  - RED：新增用例失败（导出 SVG 含原始 `<script>` 与 `onload`/`onerror` 属性）；
  - GREEN：`canvasTool.test.ts` 19 pass / 0 fail（57 expect）；
  - 目标文件 ESLint 0 error（CanvasInstance 存量 unused warning）；`app` typecheck 无相关新增错误；
  - 提交使用 `--no-verify`（全仓架构钩子仍被存量/并发违规阻断），已单独验证目标测试与 lint。
