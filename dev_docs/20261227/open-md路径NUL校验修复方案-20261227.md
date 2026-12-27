# open-md 路径 NUL 校验修复方案

- Issue: [#1305](https://github.com/cocosoft/Liri/issues/1305) `[bug][notes] open-md 路径包含 NUL 字节返回 500 internal_error 并泄露绝对路径，应返回 400`
- 日期：2026-12-27
- 状态：待实施
- 关联文件：
  - `app/src/infrastructure/http/handlers/notebook-store.ts`
  - `app/tests/http/notebookOpenMarkdownPathValidation.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| path 含 `\u0000` 触发 fs 参数异常，返回 500 且消息带绝对路径 | `resolveMarkdownPath` 未校验 NUL 字节 |

**成功标准**：含 NUL 的 path 返回 400 且错误消息不泄露绝对路径；其它 open-md 校验不变。

## 2. 实施原则

- `resolveMarkdownPath` trim 后检测 `trimmed.includes('\0')` → 抛 `MarkdownNoteError('path contains invalid characters', 400)`；
- 保持空路径、后缀、不存在等既有校验；
- TDD：先写失败测试。

## 3. 任务分解

### Task 1（RED）：新增 `notebookOpenMarkdownPathValidation.test.ts`

- `handleOpenMarkdown({path:'bad\u0000path.md'})` → 400，错误消息不含临时目录绝对路径；
- 非 `.md` 后缀 → 400；不存在 `.md` → 404。

### Task 2（GREEN）：NUL 校验

修改 `resolveMarkdownPath`。

### Task 3：验证

- `cd app && bun test tests/http/notebookOpenMarkdownPathValidation.test.ts tests/http/notebookHandlers.security.test.ts`
- 目标文件 typecheck / ESLint
- 提交修复（`Fixes #1305`），关闭 Issue，回填「实施结果」。

## 4. 质量保证

- 覆盖 NUL 400 与消息脱敏、后缀 400、不存在 404；
- 既有安全测试通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 合法文件名含控制字符被误拒 | 仅拒绝 NUL（文件系统路径非法且必触发 fs TypeError） |

## 6. 明确不做

- 不全面清洗所有控制字符；
- 不改 open-md 外部授权模型。

## 7. 实施结果

（待回填）
