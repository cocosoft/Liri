# kernel ports 严格端口解析修复方案

- Issue: [#608](https://github.com/cocosoft/Liri/issues/608) `[bug][kernel] ports 端口解析使用 Number.parseInt 接受非数字后缀，非法 env/CLI 端口被当作合法显式端口`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/ports.ts`
  - `packages/kernel/tests/httpPort.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 非法端口字符串被接受 | `resolveExplicitHttpPort` / `parseHttpPortFromArgs` 使用 `Number.parseInt(raw, 10)`，忽略尾部非数字字符（`'3000abc'`、`'19002.5'` 等均被截断为合法数字） |
| 非法 env 被误判为显式端口、禁用端口顺延 | `resolveExplicitHttpPort` 返回 3000 等非默认值 ⇒ `resolveHttpPortIntent` 认为用户显式指定端口，`allowShift:false` |
| 非法 CLI 参数同样被接受 | `--http-port 19001x` / `--http-port=19002.5` 解析出数字 |

**成功标准**：仅接受「trim 后纯十进制数字 + `isValidPort`（1..65535）」的端口字符串；非法尾巴/小数/十六进制/空串均返回 `undefined`（回落默认端口/允许顺延）；既有合法解析与显式意图判定不变。

## 2. 实施原则

- 新增统一 helper `parsePortString(raw)`：`trim()` 后 `^\d+$` 校验，再 `Number()` + `isValidPort`；所有 env/CLI 解析路径复用。
- 不改 `isValidPort` 范围与 `resolveHttpPortIntent` 逻辑。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增非法端口字符串回归测试

在 `packages/kernel/tests/httpPort.test.ts` 的端口解析 describe 新增：

- `resolveExplicitHttpPort({ LIRI_HTTP_PORT: '3000abc' | '3000.5' | '0x10' })` 均为 `undefined`；
- `parseHttpPortFromArgs(['--http-port','19001x'])`、`['--http-port=19002.5']` 均为 `undefined`；
- `resolveHttpPortIntent([], { LIRI_HTTP_PORT: '3000abc' })` 返回 `{ port: DEFAULT_HTTP_PORT, allowShift: true }`；
- 既有合法 `--http-port`/env 解析与意图判定用例保持通过。

先运行 `cd packages/kernel && bun test tests/httpPort.test.ts` 确认 RED。

### Task 2（GREEN）：严格十进制解析

修改 `ports.ts`：

```ts
function parsePortString(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const port = Number(trimmed);
  return isValidPort(port) ? port : undefined;
}
```

- `resolveExplicitHttpPort`：`return parsePortString(env[httpPortEnvKey()])`；
- `parseHttpPortFromArgs`：空格形式 `parsePortString(args[i + 1])`、等号形式 `parsePortString(arg.slice('--http-port='.length))`。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #608`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖尾随字符、小数、十六进制、非法 env 意图回落；
- 既有合法端口、越界、缺失、CLI 优先 env、端口顺延用例不回归；
- 不改 `httpPortFallback.ts` 与端口常量。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 依赖 parseInt 宽松解析的历史输入（如 `'3000 '`） | `trim()` 保留前后空白兼容；仅拒绝真正非数字字符 |
| 前导零端口字符串 | `^\d+$` 接受并转为整数端口（有效端口）；不改变既定端口语义 |
| 超大数字串 | `Number` 得到 Infinity/超出 `isValidPort` ⇒ `undefined` |

## 6. 明确不做

- 不改 `startWithPortFallback` 的 `maxAttempts` 校验（另行跟踪）；
- 不修改产品环境变量前缀/键名契约。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/ports.ts`：新增 `parsePortString` 严格校验十进制端口，env/CLI 解析统一使用。
- 回归测试（`packages/kernel/tests/httpPort.test.ts`）新增 1 例，覆盖非法尾巴/小数/十六进制与非法 env 意图回落。
- 修复前 RED：`resolveExplicitHttpPort('3000abc')` 返回 3000（期望 undefined）。
- 修复后验证：
  - `cd packages/kernel && bun test`：180 pass / 0 fail（23 files）
  - `cd packages/kernel && bun run typecheck`：通过
