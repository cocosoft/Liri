/**
 * 隐式意图词汇 —— 纯类型 + 纯转换函数
 *
 * 2026-12-01（packages 独立化 P2）：自 `app/src/tasks/phases.ts` 抽出到 `shared/`。
 * 动机：`packages/project` 的 `ImplicitEngineHook` 只读 `ImplicitIntent`，却要反向
 * `import '@modules/tasks/phases'`（app/src）⇒ 包无法独立编译。
 * app 侧 `phases.ts` 按原路径**再导出**，`PdcaPhase` 等编排族仍留在 app（未迁移）。
 */

/** 规范 PDCA 英文名（S3 ModelPhaseRouter 阶段、项目条目 phase、隐式意图去 none 后） */
export type PdcaIntent = 'plan' | 'do' | 'check' | 'act';

/** 隐式意图识别：在 PdcaIntent 上追加 'none' 表示「非 PDCA 意图」 */
export type ImplicitIntent = PdcaIntent | 'none';

/**
 * B6：隐式意图 → 意图阶段 的显式转换函数。
 * 'none' → undefined（无可用 PDCA 意图）；其余同值映射。
 */
export function toPdcaPhase(intent: ImplicitIntent): PdcaIntent | undefined {
  return intent === 'none' ? undefined : intent;
}
