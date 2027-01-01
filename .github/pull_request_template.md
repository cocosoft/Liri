## Type of Change
- [ ] Bug fix (non-breaking)
- [ ] New feature
- [ ] Architecture refactoring (requires second reviewer)
- [ ] Documentation
- [ ] CI / Tooling

## Summary
<!-- 用 1-2 句话描述变更内容 -->

## Validation
- [ ] `bun run typecheck` passes
- [ ] Relevant tests pass (`bun run test -- <test-pattern>`)
- [ ] No new `@ts-ignore` or `as any` casts
- [ ] No hardcoded model/provider/api-key values
- [ ] Logger has `module` field defined

## Context Module Checklist (if applicable)
- [ ] No `console.log` added (use Logger)
- [ ] No error swallowed silently (use `handleError()`)
- [ ] No new `charsPerToken` constant (use `TokenEstimator`)
- [ ] No new `CostTracker` instance (use existing singleton)
- [ ] Persistence: `serialize()` / `hydrate()` compatibility tested

## State Machine Checklist (if adding/modifying a stateful domain)
- [ ] New state declarations (`enum *Status/*State`, `*_STATUSES/*_STATES`, `export type *State/*Status = 'a' | 'b'`) are registered in `packages/infra/src/state/engine/stateMachineCatalog.ts` **or** explicitly classified in `scripts/state-machine-allowlist.json` (`kind/category/owner/reason`)
- [ ] Stateful runtime domain uses `StateMachine<S>` with an exported `*_TRANSITIONS` table (no hand-written boolean/string state flags)
- [ ] Backend machine instance is registered in `StateMachineRegistry` (`GET /v1/state/all`); persistence/reconcile/audit declarations filled in catalog
- [ ] Tests cover legal/illegal transitions, recovery/terminal behavior, and state catalog consistency
- [ ] `bun run lint:arch` and `bun run lint:state-ratchet` pass (new state vocabulary baseline update carries `--reason`; allowlist ratchet not exceeded)
- [ ] Checklist followed: `.trae/docs/state-machine-new-domain-checklist.md`

## Reviewer Notes
<!-- 需要审阅者重点关注的区域 -->
