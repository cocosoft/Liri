/**
 * 四份 L3 golden 标本的**单一清单**（S5）。
 *
 * 被两处消费：
 *  - `scripts/extract-golden-fixtures.ts`（真实会话 → 脱敏骨架 fixtures）
 *  - `scripts/contract-golden.ts`（`--real` 发版前复跑）
 *
 * ⚠️ 改动本清单须同步：方案 §4.1、`.trae/architecture/golden-readings-baseline.json`。
 */

export interface GoldenSpecimen {
  /** 标本目录名（`.trae/fixtures/golden/<name>`） */
  name: string;
  /** 真实会话 ID（仅用于定位；fixtures 的骨架不含 ID） */
  sessionId: string;
  /** 该标本约束的不变量 / 用途 */
  purpose: string;
}

export const GOLDEN_SPECIMENS: readonly GoldenSpecimen[] = [
  {
    name: 'golden-approval-dense',
    sessionId: 'session_mwrf18pu00456e0f2b',
    purpose: '审批密集（9 次 awaiting_approval / 1114 次调用）—— INV-C3 / A2',
  },
  {
    name: 'golden-gate-friction',
    sessionId: 'session_mwk2fakzf30b34b448',
    purpose: '准入门摩擦（19 次安全拦截 / 3 次硬停）—— INV-A3 / A4 / A5',
  },
  {
    name: 'golden-compaction-edge',
    sessionId: 'session_mwkthat73b80a6724f',
    purpose: '压缩边界（504k → no_effect）—— INV-B2 / B3',
  },
  {
    name: 'golden-abort-preempt',
    sessionId: 'session_mx1oo7p87e3cdfc741',
    purpose: '新输入 vs 在飞工具（abort 归因）—— INV-C1 / C2 / O1',
  },
];

export const GOLDEN_SPECIMEN_NAMES: readonly string[] = GOLDEN_SPECIMENS.map(
  (s) => s.name
);
