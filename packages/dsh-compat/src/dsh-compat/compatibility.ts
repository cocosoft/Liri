/** DSH 兼容版本矩阵：基线常量与已验证版本记录的一致性校验（P5）。 */

import {
  DSH_COMPAT_DSH_VERSION,
  DSH_COMPAT_NODE_ENGINE_RANGE,
  DSH_COMPAT_NODE_VERSION,
} from './constants';

export interface DshCompatMatrixEntry {
  dshVersion: string;
  nodeVersion: string;
  nodeEngineRange: string;
  status: 'verified' | 'deprecated';
  notes?: string;
}

/**
 * 已实测的版本组合。升级 DSH 版本时必须先跑完单测 + env-gated 真实集成
 * （bridge/runtime/MCP/skills/guard/proxy）再把新组合登记并更新 constants.ts。
 */
export const DSH_COMPAT_TESTED_VERSIONS: readonly DshCompatMatrixEntry[] = [
  {
    dshVersion: '0.4.0-rc.2',
    nodeVersion: '24.22.3',
    nodeEngineRange: '^24.22.3 || >=26.13.1',
    status: 'verified',
    notes:
      'P0–P3 基线实测：隔离 profile/bundle、bridge tools/skills/commands/systemPrompt、superpowers、MCP 配置行、guard、proxy、headless 渲染、daemon 启动',
  },
  {
    dshVersion: '0.4.1-alpha.1',
    nodeVersion: '24.22.3',
    nodeEngineRange: '^24.22.3 || >=26.13.1',
    status: 'verified',
    notes:
      '2026-12-31 完整回归：host-tool/MCP 配置行/superpowers 技能/guard 拒绝/superpowers gate 拒绝与 artifact 豁免/命令执行/代理面板 headless 渲染（badge 1、0 错误）均通过',
  },
];

export interface CompatibilityCheckResult {
  ok: boolean;
  issues: string[];
}

export function checkCompatibilityMatrix(
  baselineDshVersion: string = DSH_COMPAT_DSH_VERSION,
  baselineNodeVersion: string = DSH_COMPAT_NODE_VERSION,
  baselineNodeRange: string = DSH_COMPAT_NODE_ENGINE_RANGE,
  entries: readonly DshCompatMatrixEntry[] = DSH_COMPAT_TESTED_VERSIONS
): CompatibilityCheckResult {
  const issues: string[] = [];
  const matched = entries.find(
    (entry) =>
      entry.dshVersion === baselineDshVersion &&
      entry.nodeVersion === baselineNodeVersion &&
      entry.nodeEngineRange === baselineNodeRange &&
      entry.status === 'verified'
  );
  if (!matched) {
    issues.push(
      `基线 ${baselineDshVersion} / Node ${baselineNodeVersion}（${baselineNodeRange}）未登记为 verified 兼容组合`
    );
  }
  for (const entry of entries) {
    if (entry.status === 'verified') {
      const expected = `^${entry.nodeVersion} || >=26.13.1`;
      if (entry.nodeEngineRange !== expected) {
        issues.push(
          `兼容条目 ${entry.dshVersion} 的 Node engines 范围与已验证 Node ${entry.nodeVersion} 不一致：${entry.nodeEngineRange}（期望 ${expected}）`
        );
      }
    }
  }
  return { ok: issues.length === 0, issues };
}

export function getVerifiedDshVersions(
  entries: readonly DshCompatMatrixEntry[] = DSH_COMPAT_TESTED_VERSIONS
): string[] {
  return entries
    .filter((entry) => entry.status === 'verified')
    .map((entry) => entry.dshVersion);
}
