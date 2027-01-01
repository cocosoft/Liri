# 状态机新域清单（SM-5 · 新代码默认化）

> 适用：新增/修改**有状态运行时域**（连接 / 任务 / 后台进程 / 会话生命周期 / 工作流 / 审批 / 队列 …）。
> 规则依据：`.trae/rules/architecture-compliance.md` R09-001…R09-013；治理总纲：`.trae/specs/state-machine-governance.md`。
> 硬门禁：`bun run lint:arch`（R09-006）→ 未登记的 `enum *Status/*State`、`const *_STATUSES/*_STATES`、
> `export type *Status/*State = 'a' | 'b'` 直接 error（覆盖 `app/src`、`packages/*/src`、`client/src`）。

## 默认选择（先选轨，再写代码）

1. **状态机轨（默认）** —— 有跨调用/并发/恢复/取消/生命周期语义的状态，必须：
   - 用 `packages/infra/src/state/engine/StateMachine` 建模（禁止手写布尔标志 / 裸字符串判断，CS02）；
   - 定义单一转移事实源：`TransitionRules<S>`（导出的 `*_TRANSITIONS`），非法迁移 fail-fast；
   - 在 `packages/infra/src/state/engine/stateMachineCatalog.ts` 的 `STATE_MACHINES` 登记
     （`owner` / `persistence` / `terminalStates` 必填；`persistence !== 'none'` 必填 `reconcile` 与 `audit`；
     有导出规则表时填 `transitionRules`；有运行时锚点时填 `verifyRef`；`runtime-import` 需 `verifyRef`）；
   - 后端实例注册到 `StateMachineRegistry`（`GET /v1/state/all` 可见；实例生命周期结束注销；测试重置注册表后能自愈重登记）。
     前端本地状态机跨进程例外：目录登记 `source-read` + `note` 写明不能注册后端 Registry 的理由。
2. **非状态机轨（显式豁免）** —— 纯 UI 展示/派生、协议 DTO/记录态、域内结果标记等**不是**状态机：
   - 在 `scripts/state-machine-allowlist.json` 追加 `{ file, exportName, kind: 'type-union', category, owner, reason }`；
   - `category` ∈ `ui-display` / `frontend-mirror` / `protocol-contract` / `domain-local` / `derived-vocabulary` / `to-migrate`；
   - 真实运行态域但暂不迁移 ⇒ `category: 'to-migrate'` + `priority`（P1/P2）+ `expiresOn`（到期守卫会红）；
   - 同步 `.trae/architecture/state-machine-allowlist-baseline.json`（棘轮上限，只减不增；扩容须显式 diff + PR 说明）。

**禁止**：新建第二套状态机框架；把真实运行态域塞进 `ui-display` 豁免；把新违规直接刷进基线而不说明。

## 实现检查表

- [ ] 状态取值是单一事实源（`enum` / `as const` 数组 / 具名字段类型联合），无裸字符串比较（CS02）
- [ ] `*_TRANSITIONS` 键集合 = states、目标 ⊆ states、非终态有出边（R09-008）
- [ ] `STATE_MACHINES` 条目字段齐全并指向真实文件（目录测试 `tests/state/stateMachineCatalog.test.ts` 通过）
- [ ] 后端实例注册 `StateMachineRegistry`；测试断言 `registry.find(id)` 与 `GET /v1/state/all` 可见
- [ ] 合法/非法迁移测试（非法迁移抛 `IllegalTransitionError`）、恢复/终态测试（R09-009 / R09-010）
- [ ] 持久化/可恢复机器声明 `reconcile`（`文件#符号` 真实可查）与 `audit`（`session-event` 或 `exempt` 理由，R09-013）
- [ ] 新增/修改状态声明后跑并通过：
      `cd app && bun run lint:arch && bun run lint:state-ratchet && bun test tests/state`
- [ ] 若新增状态词汇或合法字面量出现点：先登记目录，再
      `bun run ../scripts/lint-state-literal-ratchet.ts --update --reason "<收编理由>"`
      （禁止随手刷新基线；`state-governance-report.ts` 可查看幽灵文件与漂移）
- [ ] PR 模板勾选「State Machine Checklist」对应项
