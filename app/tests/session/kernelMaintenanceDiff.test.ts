import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SESSION_KERNEL_COMMAND, runSessionKernelMaintenance } from '@modules/session/kernel/SessionKernelMaintenance';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'kernel-diff-'));
  roots.push(root);
  const legacyDir = join(root, 'legacy');
  const sessionDir = join(legacyDir, 's-diff');
  mkdirSync(sessionDir, { recursive: true });
  const lines = [
    JSON.stringify({ id: 'u1', role: 'user', content: 'hello', timestamp: 1 }),
    JSON.stringify({ id: 'a1', role: 'assistant', content: 'world', timestamp: 2 }),
  ];
  writeFileSync(join(sessionDir, 'messages.jsonl'), `${lines.join('\n')}\n`, 'utf-8');
  return { legacyDir, kernelDir: join(root, 'kernel'), sessionDir };
}

describe('SessionKernelMaintenance diff（Phase A 只读差分命令）', () => {
  test('已迁移一致 ⇒ equal=true；修改旧投影后定位首个分歧并输出 HTML', async () => {
    const { legacyDir, kernelDir, sessionDir } = setup();
    await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.migrate,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      execute: true,
    });
    const same = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.diff,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      sessionId: 's-diff',
    });
    expect(same.command).toBe('diff');
    if (same.command === 'diff') {
      expect(same.diff.status).toBe('compared');
      expect(same.canonicalDiff?.equal).toBe(true);
      expect(same.htmlReport).toBeUndefined();
    }

    writeFileSync(
      join(sessionDir, 'messages.jsonl'),
      [
        JSON.stringify({ id: 'u1', role: 'user', content: 'hello', timestamp: 1 }),
        JSON.stringify({ id: 'a1', role: 'assistant', content: 'changed', timestamp: 2 }),
      ].join('\n') + '\n',
      'utf-8'
    );
    const changed = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.diff,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      sessionId: 's-diff',
      htmlReport: true,
      window: 1,
    });
    expect(changed.command).toBe('diff');
    if (changed.command === 'diff') {
      expect(changed.canonicalDiff?.equal).toBe(false);
      expect(changed.canonicalDiff?.firstDivergence?.kind).toBe('content-mismatch');
      expect(changed.canonicalDiff?.firstDivergence?.index).toBe(1);
      expect(changed.canonicalDiff?.firstDivergence?.eventSeq).toBeDefined();
      expect(changed.htmlReport).toContain('Session Canonical Diff');
      expect(changed.segments?.length).toBeGreaterThan(0);
      expect(changed.eventWindow?.length).toBeGreaterThan(0);
      expect(changed.eventWindow?.some((e) => e.seq === changed.canonicalDiff?.firstDivergence?.eventSeq)).toBe(true);
      expect(changed.sources).toMatchObject({ readOnly: true });
    }
  });
});
