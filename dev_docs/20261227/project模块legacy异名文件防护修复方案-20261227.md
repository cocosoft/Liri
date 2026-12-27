# project 模块 legacy 异名文件防护修复方案

- Issue:
  - [#1483](https://github.com/cocosoft/Liri/issues/1483) `[bug][project] ProjectStore.list legacy 迁移未校验 id 匹配，异名父文件覆盖同名新项目`
- 日期：2026-12-27
- 关联文件：
  - `app/src/workspace/ProjectStore.ts`
  - `app/tests/project/projectStoreTemplatesAndStatus.test.ts`

## 1. 目标与根因

ProjectStore.list() 迁移 legacy `<filename>.json` 时未校验 JSON 内 id 与文件名一致，且新路径目录存在性未阻止 legacy 覆盖：`ghost.json` 内含 `id=proj_new` 会 `save(project)` 覆盖已存在 `proj_new/project.json`，并产生重复 id 条目；_readProject 同样未校验旧文件 id 匹配。

**成功标准**：新路径目录存在（无论解析/可见性）时阻止同名 legacy 迁移；legacy JSON 必须为对象且 id===文件名，否则 warn 跳过；list 按 id 去重；_readProject 同步校验；补回归测试。

## 2. 实施原则

- list 预扫描 existingNewDirs（dir 含 project.json）；
- 新路径目录读取按 seen.has(project.id) 去重；
- legacy 解析校验对象/非数组/id 严格等于文件名；
- _readProject 旧路径同等校验返回 null。

## 3. 任务分解

### Task 1（RED）：补测试

`projectStoreTemplatesAndStatus.test.ts`：独立 caseDir 下 create 新项目；写 `projects/ghost.json` 内容为 `{...project,name:'旧覆盖'}`；`store.list()` 断言 id 匹配项仅 1 条且 name='新项目'，且不存在 ghost/project.json。

先运行 `cd app && bun test tests/project/projectStoreTemplatesAndStatus.test.ts` 确认 RED（2 条重复且被覆盖）。

### Task 2（GREEN）：实现校验与去重

- list existingNewDirs + seen 去重 + legacy id 匹配校验；
- _readProject legacy 同校验返回 null。

### Task 3：验证与收尾

- project + handler 相关测试（99 examples）
- 修改文件 ESLint 0 errors / 0 warnings
- app `tsc --noEmit` 过滤本次相关文件无类型错误
- 回填「实施结果」，提交修复并关闭 Issue。

## 4. 质量保证

- 新增用例 RED→GREEN；连同既有 35 文件 99 测试通过；
- 正常 legacy 同 id 惰性迁移（现有 ProjectStore 测试 fixture）保持可用。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 合法旧文件缺少 id 字段 | 旧格式既有项目均含 id（现有迁移 fixture 亦含），缺失视为损坏跳过并 warn |
| 新目录顺序影响 | existingNewDirs 预扫描，与 readdir 顺序无关 |
| 同 id 多目录 | seen 按 project.id 去重 |

## 6. 明确不做

- 不修复/重命名损坏 legacy 文件；
- 不自动合并异名 legacy 文件数据；
- 不改变 list 排序/workspace 过滤语义。

## 实施结果（2026-12-27）

- `ProjectStore.ts`：list 预扫描 existingNewDirs、新目录按 id 去重、legacy 校验对象与 id 匹配；_readProject 旧路径同步校验。
- `projectStoreTemplatesAndStatus.test.ts`：新增异名 legacy 不覆盖/不重复用例。
- 修复前 RED：list 返回 2 条同 id 且新项目被覆盖为“旧覆盖”；修复后 GREEN：仅 1 条原新项目，ghost 未迁移。
- 验证：
  - project + handler 相关测试：99 pass / 0 fail（35 files）
  - 修改文件 ESLint：0 errors / 0 warnings
  - app `tsc --noEmit` 过滤本次相关文件无类型错误
