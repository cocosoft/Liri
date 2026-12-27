# JudgeService 响应解析健壮性修复方案

- Issue: [#660](https://github.com/cocosoft/Liri/issues/660) `[bug] JudgeService 贪婪正则跨 JSON 对象导致响应误判且 confidence 未校验`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/router/JudgeService.ts`
  - `app/tests/ai/judgeResponseParsing.test.ts`（新增）

## 1. 目标与根因

1. `parseResponse` 使用贪婪正则 `/\{[\s\S]*"tier"[\s\S]*\}/`；响应含多个 JSON 对象时匹配整个区间导致 `JSON.parse` 失败，落入启发式；示例文本含 `simple` 时会把本应 `complex` 的结果误判为 `simple`。
2. `confidence` 直接透传 LLM 数字，未做 finite + `[0,1]` 收敛；`normalizeTier` 对非字符串 `.toLowerCase()` 会抛错被外层 catch 吞掉。

**成功标准**：
- 括号配平/字符串转义感知提取首个含 `tier` 的合法 JSON 对象，不被后续示例对象干扰；
- 非字符串 tier 安全归一为 medium；confidence finite 且 clamp [0,1]，非法默认 0.7；
- 无法解析时仍走启发式兜底（#588 行为保持）。

## 2. 实施原则

- 解析逻辑收敛在 `JudgeService` 私有 helper，不改 `classify`/`classifyCloud` 外部契约；
- 不引入新依赖；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/judgeResponseParsing.test.ts`：
  - helper 构造 fake cloud provider 返回指定 content，`JudgeService(null, {provider,model,timeoutMs:1000}, provider).classify('msg')`；
  - 用例 1（多 JSON 对象）：content `'The result is {"tier":"complex","confidence":0.9}. Example: {"note":"simple"}'` ⇒ `tier==='complex'`、`confidence===0.9`（当前贪婪正则失败 + 启发式命中 simple，RED）；
  - 用例 2（confidence 边界）：`{"tier":"medium","confidence":1.5}` ⇒ 1；`{"tier":"medium","confidence":-0.5}` ⇒ 0；`{"tier":"medium","confidence":"high"}` ⇒ 0.7；
  - 用例 3（非字符串 tier）：`{"tier":123,"confidence":0.8}` ⇒ `tier==='medium'`、confidence 0.8（不抛错）；
  - 用例 4（回归）：纯文本 `'this task is complex'` ⇒ `tier==='complex'`。
- 先运行确认失败（RED）。

### Task 2：实现

- `JudgeService.ts`：
  - 新增私有 `extractJsonObject(content: string): Record<string, unknown> | null`：
    - 从每个 `{` 起始位置扫描，用 depth / inString / escaped 找到配平 `}`；
    - 对候选做 `JSON.parse`，若为普通对象且含 `tier` 键则返回；
    - 否则继续下一个 `{`；无候选返回 null。
  - `parseResponse`：
    ```ts
    const parsed = this.extractJsonObject(content);
    if (!parsed) {
      return { tier: this.heuristicClassify(content), confidence: 0.5, reason: 'Judge 响应解析失败，使用启发式兜底' };
    }
    const tier = this.normalizeTier(
      typeof parsed.tier === 'string' ? parsed.tier : ''
    );
    const rawConfidence = parsed.confidence;
    const confidence =
      typeof rawConfidence === 'number' && Number.isFinite(rawConfidence)
        ? Math.min(1, Math.max(0, rawConfidence))
        : 0.7;
    return { tier, confidence, reason: `LLM Judge 分类: ${tier}` };
    ```
  - `normalizeTier(tier: unknown): RouterTier` 防御 `typeof tier !== 'string'` 返回 `'medium'`。

### Task 3：验证与交付

- 运行新测试 + `smartRouterPhaseAndJudge`、`smartRouterJudgeWiring`、`smartRouterUpdateConfig`、`sessionStickyRouting`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #660`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试覆盖多对象响应、confidence 3 类边界、非法 tier 类型与纯文本启发式回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 响应内含嵌套对象/字符串花括号 | 扫描器处理字符串与转义，仅以配平 `}` 提取候选 |
| 首个 `{` 是其它 JSON 示例 | 循环扫描后续 `{` 直到找到含 `tier` 的合法对象 |
| 无合法 JSON | 保持原启发式兜底与 0.5 confidence |
| 非 string tier 抛错 | `normalizeTier(unknown)` 防御 |

## 6. 明确不做

- 不改 `heuristicClassify` 规则（#588 已修）；
- 不新增 Judge 重试/多模型（后续另立案）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #660）
- `JudgeService.ts`：新增括号配平 + 字符串/转义感知 `extractJsonObject`（扫描每个 `{` 候选直到解析出含 `tier` 的普通对象）；`parseResponse` 使用该 helper，无法解析时保留启发式兜底；`normalizeTier(unknown)` 防御非字符串 tier；confidence 仅接受 finite number 并 clamp `[0,1]`，非法默认 0.7。
- 新增 `judgeResponseParsing.test.ts`：多 JSON 对象响应不被示例 `simple` 误导、confidence 三类边界、非字符串 tier、纯文本启发式回归。
- 验证：定向回归 **28 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
