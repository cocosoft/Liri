import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { distillRepro } from '@openliri/tool-agent/DistillReproTool/DistillReproTool';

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

describe('#2907 distill_repro 最小复现生成', () => {
  test('提取失败前最后用户消息到首个异常事件，生成 fixture/assert/依赖哈希并脱敏', () => {
    const dir = mkdtempSync(join(tmpdir(), 'distill-repro-test-'));
    roots.push(dir);
    const dep = join(dir, 'input.ts');
    writeFileSync(dep, 'export const x = 1;', 'utf-8');
    const events = [
      { type: 'user/message', seq: 1, data: { content: 'old turn' } },
      { type: 'assistant/text', seq: 2, data: { content: 'ok' } },
      { type: 'turn/start', seq: 3, data: { turn: 2 } },
      { type: 'user/message', seq: 4, data: { content: 'failing turn' } },
      {
        type: 'assistant/tool_call',
        seq: 5,
        data: { name: 'file_read', args: { file_path: dep } },
      },
      {
        type: 'tool/result',
        seq: 6,
        data: {
          toolName: 'file_read',
          isError: true,
          result: 'timeout token=sk-secret123456',
        },
      },
      { type: 'turn/end', seq: 7, data: { finishReason: 'stop' } },
    ];
    const result = distillRepro({ sessionId: 's-repro', events });
    expect(result.ok).toBe(true);
    expect(result.fixture?.range).toEqual({ fromSeq: 3, toSeq: 6 });
    expect(result.fixture?.events.map((e) => e.seq)).toEqual([3, 4, 5, 6]);
    expect(result.fixture?.failure).toMatchObject({
      seq: 6,
      kind: 'tool-error',
      toolName: 'file_read',
    });
    expect(result.fixture?.dependencyHashes[0]?.path).toBe(dep);
    expect(result.fixture?.dependencyHashes[0]?.sha256).toMatch(
      /^[a-f0-9]{64}$/
    );
    expect(JSON.stringify(result.fixture)).not.toContain('sk-secret123456');
    expect(result.assertScript).toContain('REPRODUCED');
    expect(result.assertScript).toContain('hash mismatch');

    const fixturePath = join(dir, 'fixture.json');
    const scriptPath = join(dir, 'repro_assert.ts');
    writeFileSync(fixturePath, JSON.stringify(result.fixture, null, 2));
    writeFileSync(scriptPath, result.assertScript!);
    const proc = spawnSync('bun', [scriptPath], { cwd: dir });
    expect(proc.status).toBe(0);
    expect(proc.stdout.toString()).toContain('REPRODUCED');
    expect(readFileSync(fixturePath, 'utf-8')).toContain('s-repro');

    // 依赖文件变更后脚本必须失败（hash mismatch）
    writeFileSync(dep, 'export const x = 2;', 'utf-8');
    const changed = spawnSync('bun', [scriptPath], { cwd: dir });
    expect(changed.status).not.toBe(0);
    expect(changed.stderr.toString()).toContain('hash mismatch');
  });

  test('无失败事件时明确返回 no_failure_event', () => {
    const result = distillRepro({
      sessionId: 's-ok',
      events: [
        { type: 'user/message', seq: 1, data: { content: 'hi' } },
        { type: 'turn/end', seq: 2, data: { finishReason: 'stop' } },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('no_failure_event');
  });
});
