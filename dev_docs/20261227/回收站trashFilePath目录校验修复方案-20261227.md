# 回收站 trashFilePath 目录校验修复方案

- Issue: [#1685](https://github.com/cocosoft/Liri/issues/1685) `[bug][notes] 回收站 meta 校验允许 trashFilePath 指向 .trash 根目录/目录，恢复可能移动整个回收站目录`
- 日期：2026-12-27
- 状态：已完成
- 关联文件：
  - `app/src/infrastructure/http/handlers/notebook-store.ts`
  - `app/src/infrastructure/http/handlers/notebook-handlers.ts`
  - `app/tests/http/notebookTrashFilePathDirectoryValidation.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| trashFilePath 可为 `.trash` 根目录或目录，恢复可能移动目录 | isPathWithin(parent,parent) 返回 true 且未校验直接子路径/普通文件 |

**成功标准**：meta 仅接受 `.trash` 直接子文件路径（非根目录/非更深层）；恢复前校验 stat.isFile()，非文件返回 400 不产生移动副作用。

## 2. 实施原则

- `parseTrashNoteMeta`：
  - `resolvedTrashRoot = path.resolve(trashRoot())`；
  - `resolvedTrashFile = path.resolve(record.trashFilePath)`；
  - 要求 isPathWithin、`resolvedTrashFile !== resolvedTrashRoot`、`path.dirname(resolvedTrashFile) === resolvedTrashRoot`；
- `handleRestoreNotebookTrash`：exists 检查后 `(await stat(meta.trashFilePath)).isFile()` 否则 400；
- TDD：先写失败测试。

## 3. 任务分解

### Task 1（RED）：新增 `notebookTrashFilePathDirectoryValidation.test.ts`

- trashFilePath 为 `.trash` 根目录 → 恢复 4xx，originalPath 不存在，`.trash` 仍在；
- trashFilePath 为 `.trash` 内目录 → 恢复 4xx，目标不存在，目录仍在。

### Task 2（GREEN）：直接子路径 + isFile 校验

修改 notebook-store.ts 与 notebook-handlers.ts。

### Task 3：验证

- `cd app && bun test tests/http/notebookTrashFilePathDirectoryValidation.test.ts tests/http/notebookTrashMetadata.test.ts tests/http/notebookTrashNotebookPathValidation.test.ts tests/http/notebookTrashMarkdownPathValidation.test.ts`
- 全量笔记测试 / 目标文件 ESLint / app typecheck 改动文件无错误
- 提交修复（`Fixes #1685`），关闭 Issue，回填「实施结果」。

## 4. 质量保证

- 覆盖根目录/目录篡改与现有回收站校验；
- 现有回收站测试全部通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 合法 meta 被误拒 | 正常 moveToTrash 生成 `.trash/<trashId><ext>` 直接子文件，满足校验 |

## 6. 明确不做

- 不改 trashId 生成规则；
- 不改回收站 API 形状。

## 7. 实施结果

- 方案提交：`e052b2e32 docs(notes): add fix plan for issue 1685`
- 修复提交：`a676e4a09 fix(notes): validate direct trash file paths and reject directories`（`Fixes #1685`）
- 变更文件：
  - `app/src/infrastructure/http/handlers/notebook-store.ts`：parseTrashNoteMeta 要求 trashFilePath 为 .trash 直接子路径且不等于根；
  - `app/src/infrastructure/http/handlers/notebook-handlers.ts`：恢复前 stat.isFile 校验，非文件 400；
  - `app/tests/http/notebookTrashFilePathDirectoryValidation.test.ts`：新增 2 个回归测试（根目录/目录条目不移动、不删 meta）。
- 测试（先 RED 后 GREEN）：RED 2 fail（目录被移动）；GREEN 2 pass；全量笔记 app 测试 65 文件 183 pass / 0 fail；client 39 文件 73 pass（本轮未改客户端）。
- 验证：目标文件 ESLint 0 error；app typecheck 改动文件无错误。
- Issue 已关闭。
