/**
 * PDCA 提示词单一事实源守卫（2026-12-03，Agent 治理 P2）
 *
 * 提示词若回流到 `contracts.ts` / `ReviewGate.ts`，说明「搬到目录层」被绕过；
 * 本测试直接扫描源码文本，防止后续改动重新内联。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const SRC = join(import.meta.dir, '../../src');

const PROMPT_PREFIXES = [
  '你是一个任务规划师',
  '你是一个任务执行者',
  '你是一个任务审查员',
];

describe('PDCA 提示词单一事实源', () => {
  it('contracts.ts / ReviewGate.ts 不得再内联 PDCA 提示词', () => {
    for (const file of [
      join(SRC, 'tasks/lro/contracts.ts'),
      join(SRC, 'tasks/review/ReviewGate.ts'),
    ]) {
      const content = readFileSync(file, 'utf-8');
      for (const prefix of PROMPT_PREFIXES) {
        expect(content.includes(prefix)).toBe(false);
      }
    }
  });

  it('pdcaRoles.ts 持有全部提示词', () => {
    // S5 期 1（2026-12-10）：Agent 运行时迁入 packages/agent
    const content = readFileSync(
      join(SRC, '../../packages/agent/src/agent/pdcaRoles.ts'),
      'utf-8'
    );
    for (const prefix of PROMPT_PREFIXES) {
      expect(content.includes(prefix)).toBe(true);
    }
  });
});
