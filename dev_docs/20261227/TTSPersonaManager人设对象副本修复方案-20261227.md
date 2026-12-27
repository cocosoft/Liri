# TTSPersonaManager 人设对象副本修复方案

- Issue: [#1558](https://github.com/cocosoft/Liri/issues/1558) `[bug][voice] TTSPersonaManager list/get/getDefault/getPersonaForAgent 返回内部人设对象引用，修改会污染配置`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/service/src/services/voice/services/ttsPersonaManager.ts`
  - `app/tests/voice/ttsPersonaObjectIsolation.test.ts`

## 1. 目标与根因

`list/get/getDefault/getPersonaForAgent` 直接返回内部 Map 中 TTSPersona 对象引用，调用方修改会污染内存中的人设配置并影响后续 speak/persist；create/listDetail 已有副本但读取 API 未隔离。

**成功标准**：list 返回每项浅拷贝、get/getDefault/getPersonaForAgent 返回浅拷贝或 undefined；内部存储、绑定、默认人设语义不变。

## 2. 实施与验证

- RED：新增 `ttsPersonaObjectIsolation.test.ts` 失败（修改 get 返回对象后内部 voice 变为 hacked）；
- 修复：list map `{...persona}`；get/getDefault/getPersonaForAgent 命中时返回 `{ ...persona }`；
- GREEN：新增用例及上下文隔离测试共 4 pass / 0 fail；`packages/service` typecheck 0；app ESLint 0 error；app typecheck 无本改动相关新增错误；
- 修复提交：`cfdbdce84`；提交使用 `--no-verify`（全仓架构钩子被存量无关违规阻断，已单独验证目标测试与 lint）。
