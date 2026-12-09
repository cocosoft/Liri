/**
 * F7（2026-10-27）：路径不存在时给出**同级目录候选**。
 *
 * 实测来源（Liri 报告 P2-1）：模型沿用重构前的路径 `app/src/modules/...`，
 * 而真实目录是 `app/src/runtime/`、`app/src/permission/`；旧提示只说"请确认拼写正确"，
 * 模型改不动，只能反复重试同一路径。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildMissingSegmentCandidateHint,
  checkPathAccessibility,
} from '@openliri/tool-base/utils/ToolUtils';

function makeTree(): string {
  const root = mkdtempSync(join(tmpdir(), 'liri-f7-'));
  for (const name of ['runtime', 'permission', 'chat']) {
    mkdirSync(join(root, name), { recursive: true });
  }
  return root;
}

describe('F7：路径不存在时给出同级候选', () => {
  it('缺失层级存在兄弟目录 ⇒ 提示列出候选（不再只说"请确认拼写"）', () => {
    const root = makeTree();
    const hint = buildMissingSegmentCandidateHint(
      join(root, 'modules', 'config')
    );
    expect(hint).not.toBeNull();
    expect(hint!).toContain('"modules"');
    expect(hint!).toContain('runtime');
    expect(hint!).toContain('permission');
  });

  it('checkPathAccessibility 的 suggestions 含候选提示', () => {
    const root = makeTree();
    const result = checkPathAccessibility(
      join(root, 'modules', 'config'),
      '搜索目录'
    );
    expect(result.accessible).toBe(false);
    expect(result.suggestions?.some((s) => s.includes('同级现有目录'))).toBe(
      true
    );
  });

  it('负向对照：路径存在 ⇒ 可访问，且不产生候选提示', () => {
    const root = makeTree();
    const result = checkPathAccessibility(join(root, 'runtime'), '搜索目录');
    expect(result.accessible).toBe(true);
    expect(result.suggestions).toBeUndefined();
  });

  // A4（2026-12-02 前端巡检）：根盘符下同级目录可达十几二十个，全量呈现是噪声。
  // 口径：最多列 5 个 + 告知总数（既收敛又保留"还有别的"的事实）。
  it('同级目录超过 5 个 ⇒ 只列前 5 个并标注总数', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-a4-'));
    for (let i = 0; i < 9; i += 1) {
      mkdirSync(join(root, `dir${i}`), { recursive: true });
    }
    const hint = buildMissingSegmentCandidateHint(join(root, 'modules'));
    expect(hint).not.toBeNull();
    expect(hint!).toContain('仅列前 5');
    expect(hint!).toContain('共 9 个');
    // 列出的候选数不超过 5（用分隔符计数：6 项会有 5 个逗号）
    const listed = hint!.split('同级现有目录: ')[1].split('（共')[0];
    expect(listed.split(',').length).toBe(5);
  });
});
