# project 模块 relocate 同路径判定修复方案

- Issue:
  - [#1445](https://github.com/cocosoft/Liri/issues/1445) `[bug][project] ProjectStore.relocate 同目录不同写法（尾分隔符/大小写）未判定 noop`
- 日期：2026-12-27
- 关联文件：
  - `app/src/workspace/ProjectStore.ts`
  - `app/tests/project/projectStoreTemplatesAndStatus.test.ts`

## 1. 目标与根因

`ProjectStore.relocate()` 的“同路径 ⇒ noop”仅用 `nextSandboxPath === previousPath` 字符串全等；同一目录的尾部分隔符写法（`/dir/` vs `/dir`）或 Windows 大小写差异被误判为换目录：返回 noop=false、刷新 updatedAt 并重写路径，handler 还会跟随会话并广播事件，违反幂等契约。

**成功标准**：新增 `isSameSandboxPath` 使用 `resolve()` 归一化（Windows 忽略大小写），尾部分隔符等价路径返回 noop 且不写盘；不同目录仍正常校验/保存；补回归测试。

## 2. 实施原则

- 路径归一化对比复用 Node path.resolve；Windows 下转小写比较（与 handler 层 samePath 口径一致）；
- 空路径保持原字符串相等语义；
- 真正换目录逻辑不变。

## 3. 任务分解

### Task 1（RED）：补测试

`projectStoreTemplatesAndStatus.test.ts`：创建 sandbox 目录 dir 与 other；create 项目后 relocate 到 `dir + sep` 期望 noop=true 且 sandboxPath 仍为 dir；relocate(other) 期望 noop=false 且保存 other。

先运行 `cd app && bun test tests/project/projectStoreTemplatesAndStatus.test.ts` 确认 RED（noop=false）。

### Task 2（GREEN）：实现归一化比较

- import resolve；新增 isSameSandboxPath；relocate 使用该函数。

### Task 3：验证与收尾

- project + handler 相关测试（94 examples）
- 修改文件 ESLint 0 errors / 0 warnings
- app `tsc --noEmit` 过滤本次相关文件无类型错误
- 回填「实施结果」，提交修复并关闭 Issue。

## 4. 质量保证

- 新增用例 RED→GREEN；连同既有 32 文件 94 测试通过；
- 换目录路径校验/保存语义保持。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 空路径比较 | isSameSandboxPath 对空值回退 `a === b` |
| Windows 大小写 | win32 分支 lowerCase 比较；其他平台保持大小写敏感 |
| 相对路径处理 | resolve 基于 cwd 归一化，relocate 入口仍要求 isAbsolute |

## 6. 明确不做

- 不改变 relocate 的绝对路径/目标存在/目录校验；
- 不调整 handler 层响应字段；
- 不修改 sandboxPath 默认根解析。

## 实施结果（2026-12-27）

- `ProjectStore.ts`：新增 isSameSandboxPath（resolve + win32 小写）并用于 relocate noop 判定。
- `projectStoreTemplatesAndStatus.test.ts`：新增同目录尾部分隔符 noop 与换目录成功用例。
- 修复前 RED：`relocate(dir + sep)` 返回 noop=false 并重写；修复后 GREEN：noop=true 且路径不变，换目录正常保存。
- 验证：
  - project + handler 相关测试：94 pass / 0 fail（32 files）
  - 修改文件 ESLint：0 errors / 0 warnings
  - app `tsc --noEmit` 过滤本次相关文件无类型错误
