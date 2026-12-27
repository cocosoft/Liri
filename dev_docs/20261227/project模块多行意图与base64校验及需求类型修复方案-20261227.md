# project 模块多行意图与 base64 校验及需求类型修复方案

- Issue:
  - [#1236](https://github.com/cocosoft/Liri/issues/1236) `[bug][project] ImplicitEngineHook Plan 检测仅取每规则首个匹配，多行重复 需求/约束/目标 丢失`
  - [#1237](https://github.com/cocosoft/Liri/issues/1237) `[bug][project] handleUploadProjectFile 未校验 base64，非法数据静默落盘 0 字节并返回 200`
  - [#1238](https://github.com/cocosoft/Liri/issues/1238) `[bug][project] RequirementTracker.register 未校验 type 枚举，非法类型写入后下次 load 被静默过滤`
- 日期：2026-12-27
- 关联文件：
  - `packages/project/src/project/ImplicitEngineHook.ts`
  - `packages/project/src/project/RequirementTracker.ts`
  - `app/src/infrastructure/http/handlers/project-artifact-handlers.ts`
  - `app/tests/project/implicitEnginePlanMultiline.test.ts`
  - `app/tests/project/requirementTrackerInvalidType.test.ts`
  - `app/tests/http/projectArtifactHandlersFilesEdge.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 多行重复标签（需求/约束/目标）只提取第一条 | Plan 检测各规则用 `text.match(regex)`，非全局只取首处 |
| 非法 base64 返回 200 并落盘 0 字节文件 | `Buffer.from(data,'base64')` 静默忽略非法字符，未校验长度/字符集/padding |
| 非法 type 写入 requirements.json 后下次 load 被过滤消失 | `load()` 已按枚举过滤，但 `register()` 入口未校验 type |

**成功标准**：
- #1236：Plan/GOAL_REQUEST 规则全局 `matchAll` 遍历所有匹配，按 `type+content` 去重；`hasGoalIntent` 不变。
- #1237：严格 base64 校验（去空白后长度 %4=0、字符集 `A-Za-z0-9+/`、padding 末尾最多 2 个），非法 400 不落盘；合法解码不变。
- #1238：`register()` 校验 type ∈ VALID_REQUIREMENT_TYPES，非法抛错不写盘。

## 2. 实施原则

- 新增 `PLAN_PATTERNS_GLOBAL`（合并 PLAN+GOAL_REQUEST 并补 g flag），analyze 使用 `matchAll` + 既有 seenPlanKeys 去重；
- 新增 `decodeBase64Strict()`，在 upload 校验 filename 后、项目/磁盘操作前解码；
- register 在 content 空校验后增加 type 枚举校验。

## 3. 任务分解

### Task 1（RED）：新增回归测试

- `implicitEnginePlanMultiline.test.ts`：多行重复需求/目标全部提取；重叠规则仍去重。
- `requirementTrackerInvalidType.test.ts`：非法 type 抛错且不创建 requirements.json。
- `projectArtifactHandlersFilesEdge.test.ts`：非法 base64 `!!!` 返回 400 且不创建文件。

先运行对应测试确认 RED（4 fail）。

### Task 2（GREEN）：实现修复

- Plan 全局正则遍历；base64 严格解码；register type 校验。

### Task 3：验证与收尾

- 相关 tests/project + handler 测试（71 examples）
- `cd packages/project && bun run typecheck`、`cd app && bun run lint:project`、修改文件 eslint
- app `tsc --noEmit` 过滤本次相关文件无类型错误
- 回填本方案「实施结果」，提交修复并关闭 3 个 Issue。

## 4. 质量保证

- 新增 5 例先 RED 后 GREEN；连同既有 project 相关测试共 71 pass / 0 fail（26 files）；
- 合法类型注册/合法 base64 上传/既有去重行为不回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 全局 Plan 匹配重复内容 | 继续使用 `type\0content` seenPlanKeys 去重 |
| 合法 base64 含换行 | 解码前去除空白；长度/字符集/padding 校验 |
| 非法 type 影响既有调用 | TypeScript 调用方均传合法枚举；仅运行时脏输入抛错 |

## 6. 明确不做

- 不修改 DO/Check/Act 正则；
- 不增加上传大小上限；
- 不改变 `load()` 过滤坏条目的容错策略。

## 实施结果（2026-12-27）

- `ImplicitEngineHook.ts`：新增 `PLAN_PATTERNS_GLOBAL`，Plan 检测改为 `matchAll` 遍历并按 `type+content` 去重。
- `RequirementTracker.ts`：`register()` 校验 `VALID_REQUIREMENT_TYPES`，非法 type 抛 `Invalid requirement type` 且不写盘。
- `project-artifact-handlers.ts`：新增 `decodeBase64Strict()`，上传在项目/目录操作前严格校验解码，非法返回 400。
- 修复前 RED：新增/补充 4 例失败。
- 修复后验证：
  - `cd app && bun test tests/project tests/http/projectArtifactHandlersFilesEdge.test.ts ...`：71 pass / 0 fail（26 files）
  - `cd packages/project && bun run typecheck`：通过
  - `cd app && bun run lint:project` + 修改文件 eslint：0 errors / 0 warnings
  - app `tsc --noEmit` 过滤本次相关文件无类型错误
