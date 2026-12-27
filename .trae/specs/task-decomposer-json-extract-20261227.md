# TaskDecomposer JSON 提取共享修复方案

- Issue: [#678](https://github.com/cocosoft/Liri/issues/678) `[bug] TaskDecomposer 贪婪正则跨 JSON 对象导致分解解析失败并静默降级为单步`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/router/jsonObjectExtractor.ts`（新增，共享 helper）
  - `app/src/ai/router/TaskDecomposer.ts`
  - `app/src/ai/router/JudgeService.ts`
  - `app/tests/ai/taskDecomposerJsonParsing.test.ts`（新增）

## 1. 目标与根因

`TaskDecomposer.parseDecomposition` 用贪婪正则 `/\{[\s\S]*"subTasks"[\s\S]*\}/` 提取 JSON；响应含多个 JSON 对象/前置其它对象时匹配跨对象非法 JSON，抛错后 `decompose()` catch 静默降级 `simpleDecompose()`，丢失多子任务分解与依赖编排。`JudgeService` 已在 #660 实现括号配平提取但为私有实现，需抽取共享避免口径漂移（CS01）。

**成功标准**：
- 新增共享 `extractJsonObject(content, requiredKey?)`：括号配平 + 字符串/转义感知，逐个 `{` 候选解析，返回首个合法且含 requiredKey（如指定）的普通对象；
- `JudgeService` 复用共享 helper（#660 测试保持通过）；
- `TaskDecomposer` 复用 helper 提取含 `subTasks` 的对象，无法提取时保持原 `JSON.parse(content)` 抛错降级单步语义；其余结构校验/归一化/截断不变。

## 2. 实施原则

- 共享单一实现，消除两处解析口径漂移；不引入依赖；
- 不改 decompositionSchema / OrcheEngine / simpleDecompose 行为；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/taskDecomposerJsonParsing.test.ts`：
  - fake `decomposerProvider`（`chat` 返回指定 content），`new TaskDecomposer(null, provider).decompose('原始请求')`；
  - 用例 1（目标后带示例对象）：`'Here: {"mainTier":"complex","reasoning":"plan","subTasks":[{"id":"step-1","description":"do work","tier":"complex","dependsOn":[]}]} Example: {"note":"x"}'` ⇒ `mainTier==='complex'`、`subTasks.length===1`、`subTasks[0].description==='do work'`、`reasoning==='plan'`（当前回退 simpleDecompose：mainTier medium/description 原消息，RED）；
  - 用例 2（前置非 subTasks JSON）：`'{"note":"x"} {"mainTier":"simple","reasoning":"r","subTasks":[{"id":"s1","description":"d"}]}'` ⇒ `subTasks[0].id==='s1'`、`description==='d'`（当前失败回退，RED）；
  - 用例 3（纯 JSON 正常响应回归）：`'{"mainTier":"medium","reasoning":"ok","subTasks":[{"id":"step-1","description":"single","dependsOn":[]}]}'` ⇒ 正常解析。
- 先运行确认失败（RED）。

### Task 2：实现

- 新增 `jsonObjectExtractor.ts`：
  - 导出 `extractJsonObject(content: string, requiredKey?: string): Record<string, unknown> | null`，逻辑来自 JudgeService #660 实现，增加 requiredKey 判断（`!requiredKey || requiredKey in parsed`）。
- `JudgeService.ts`：import helper，`extractJsonObject(content, 'tier')`，删除私有方法。
- `TaskDecomposer.ts`：import helper，`parseDecomposition` 中：
  ```ts
  const rawParsed: unknown =
    extractJsonObject(content, 'subTasks') ?? JSON.parse(content);
  ```
  删除贪婪正则；其余逻辑不变。

### Task 3：验证与交付

- 运行新测试 + `judgeResponseParsing` + `decompositionSchema` + `smartRouterPhaseAndJudge` + `smartRouterJudgeWiring` + `smartRouterUpdateConfig` + `sessionStickyRouting`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #678`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 任务分解两类多 JSON 场景 + 纯 JSON 回归；JudgeService #660 测试回归验证共享 helper 行为一致。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 提取器对字符串内花括号/转义处理 | 沿用 #660 已通过测试的 depth/inString/escaped 扫描 |
| 找不到含 subTasks 对象 | fallback `JSON.parse(content)` 保持原抛错→simpleDecompose 语义 |
| 文件碎片规则 | helper 含许可头 + 完整函数，超过下限且单一职责 |
| JudgeService 回归 | 既有 judgeResponseParsing 测试全跑 |

## 6. 明确不做

- 不改 `decompositionSchema` 校验/截断/归一化。
- 不改 `OrchEngine` 执行与合成逻辑。
- 不新增依赖。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #678）
- 新增 `jsonObjectExtractor.ts` 共享 `extractJsonObject(content, requiredKey?)`（括号配平 + 字符串/转义感知、逐个 `{` 候选、可要求必需键）。
- `JudgeService.ts` 改用共享 helper（删除私有实现，`extractJsonObject(content, 'tier')`）；`TaskDecomposer.ts` 改用 `extractJsonObject(content, 'subTasks') ?? JSON.parse(content)`，移除贪婪正则；shape 校验/归一化/截断逻辑不变。
- 新增 `taskDecomposerJsonParsing.test.ts`：目标后带示例对象、前置其它 JSON、纯 JSON 回归。
- 验证：定向回归 **47 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
