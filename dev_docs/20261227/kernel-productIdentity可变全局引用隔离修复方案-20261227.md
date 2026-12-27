# kernel ProductIdentity 可变全局引用隔离修复方案

- Issue: [#709](https://github.com/cocosoft/Liri/issues/709) `[bug][kernel] getProductIdentity 返回内部可变对象且 DEFAULT_PRODUCT_IDENTITY 未冻结，外部修改绕过配置入口污染全局身份`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/productIdentity.ts`
  - `packages/kernel/src/kernel.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 修改 `getProductIdentity()` 返回对象会改写全局产品身份 | getter 直接返回内部 `productIdentity` 引用，且 `ProductIdentity` 字段非 readonly |
| 全局身份被篡改后 `productEnvKey` / `legacyProductEnvKey` / 路径前缀漂移 | 同上，绕过 `configureProductIdentity` 的 trim/补 `_`/空白校验 |
| 修改 `DEFAULT_PRODUCT_IDENTITY` 污染 `resetProductIdentity()` 默认值 | 默认常量导出为可变普通对象 |

**成功标准**：`getProductIdentity()` 返回独立副本，外部修改不影响内部状态与 env key 派生；`DEFAULT_PRODUCT_IDENTITY` 运行时冻结不可修改；`configureProductIdentity` / `resetProductIdentity` / 空白校验语义不变。

## 2. 实施原则

- `getProductIdentity()` 改为 `return { ...productIdentity };`；
- `DEFAULT_PRODUCT_IDENTITY` 用 `Object.freeze({...})` 冻结（保持导出类型兼容）；
- 其余函数不动。

## 3. 任务分解

### Task 1（RED）：新增可变引用回归测试

在 `packages/kernel/src/kernel.test.ts` 产品身份 describe 新增：

- `identity = getProductIdentity(); identity.appName='evil'; identity.envPrefix='EVIL_';`
- 断言再次 `getProductIdentity()` 仍为 `{appName:'pyapp', envPrefix:'LIRI_'}`、`productEnvKey('HOME')==='LIRI_HOME'`、`httpPortEnvKey()==='LIRI_HTTP_PORT'`；
- 尝试修改 `DEFAULT_PRODUCT_IDENTITY.envPrefix='BAD_'`（try/catch），断言仍为 `'LIRI_'`，`resetProductIdentity()` 后仍为 `'LIRI_'`；
- 先运行 `cd packages/kernel && bun test src/kernel.test.ts` 确认 RED。

### Task 2（GREEN）：返回副本 + 冻结默认值

修改 `productIdentity.ts`：

```ts
export const DEFAULT_PRODUCT_IDENTITY: ProductIdentity = Object.freeze({
  appName: 'pyapp',
  envPrefix: 'LIRI_',
});
...
export function getProductIdentity(): ProductIdentity {
  return { ...productIdentity };
}
```

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #709`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 getter 副本隔离、env key 不受污染、默认常量冻结；
- 既有默认/注入/空白校验/HTTP_PORT 契约键用例不回归；
- 不改 `ProductIdentity` 接口字段名或 `configureProductIdentity` 行为。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方依赖 `getProductIdentity() === getProductIdentity()` 引用相等 | 身份对象仅 2 个字符串字段，读取用于取值（appName/envPrefix），无引用相等契约；使用 `toEqual` 的既有测试仍通过 |
| `Object.freeze` 在 ESM 严格模式下赋值抛 TypeError | 这是期望的不可变保护；内部读取正常，尝试修改被阻止 |
| 类型兼容 | `Object.freeze` 返回冻结对象赋值给 `ProductIdentity` 字段类型兼容；typecheck 验证 |

## 6. 明确不做

- 不修改 `featureFlags.getBuildVariantFlags` 等其它 getter（另行跟踪）；
- 不改变 `envPrefix` 自动补 `_` 规则与 legacy key 规则。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/productIdentity.ts`：`getProductIdentity()` 返回浅拷贝副本，`DEFAULT_PRODUCT_IDENTITY` 冻结。
- 回归测试（`packages/kernel/src/kernel.test.ts`）新增 1 例，覆盖 getter 返回值修改、env key 隔离与默认常量冻结。
- 修复前 RED：修改返回对象后 `getProductIdentity()` 变为 `evil/EVIL_`。
- 修复后验证：
  - `cd packages/kernel && bun test`：187 pass / 0 fail（25 files）
  - `cd packages/kernel && bun run typecheck`：通过
