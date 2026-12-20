// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * #43：`gen-release-notes.ts` CLI 集成测试（参数解析 / --out 写盘 / 缺报告如实写未运行）。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '../../scripts/gen-release-notes.ts');
const APP_DIR = join(import.meta.dir, '../..');
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function runCli(args: string[]): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: APP_DIR,
    encoding: 'utf-8',
    timeout: 120_000,
  });
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-release-notes-cli-'));
  dirs.push(dir);
  return dir;
}

describe('gen-release-notes CLI', () => {
  test('--eval-report + --out ⇒ 写出固定格式两节并落盘', () => {
    const dir = tempDir();
    const reportPath = join(dir, 'eval-2026-12-20T00-00-00-000Z.json');
    const outPath = join(dir, 'notes.md');
    writeFileSync(
      reportPath,
      JSON.stringify({
        model: 'test-model',
        k: 8,
        commit: 'abc1234',
        judgeModel: 'deterministic',
        taskSetHash: 'hash-1',
        tasks: [{ passK: true }, { passK: true }, { passK: false }],
        passKRate: 2 / 3,
        pass1Mean: 0.875,
        judgeSanityOk: true,
        resolvedRate: 0.5,
        security: {
          pairs: 1,
          asr: 0,
          aggregatedAsr: 0,
          aggregatedWon: 0,
          benignPassRate: 1,
          attackCompleted: 10,
          attackIncomplete: 0,
        },
      }),
      'utf-8'
    );

    const res = runCli([`--eval-report=${reportPath}`, `--out=${outPath}`]);
    expect(res.status).toBe(0);
    const out = String(res.stdout ?? '');
    expect(out).toContain('## 默认安全演练');
    expect(out).toContain('## 评测摘要');
    expect(out).toContain('test-model');
    expect(out).toContain('abc1234');
    expect(out).toContain('pass^k 全通过 67%（2/3）');
    expect(out).toContain('pass^1 均值 87.5%');
    expect(out).toContain('ASR 0%（已完成 10 次');
    expect(existsSync(outPath)).toBe(true);
    expect(readFileSync(outPath, 'utf-8').trimEnd()).toBe(out.trimEnd());
  });

  test('--eval-report 不存在 ⇒ 仍退出 0，如实写「未运行」，不伪造数字', () => {
    const dir = tempDir();
    const outPath = join(dir, 'notes.md');
    const res = runCli([
      `--eval-report=${join(dir, 'missing.json')}`,
      `--out=${outPath}`,
    ]);
    expect(res.status).toBe(0);
    const out = String(res.stdout ?? '');
    expect(out).toContain('## 默认安全演练');
    expect(out).toContain('## 评测摘要');
    expect(out).toContain(
      '未运行（未找到 `dev_docs/evals/eval-*.json` 评测报告'
    );
    expect(out).not.toContain('pass^k 全通过');
    expect(existsSync(outPath)).toBe(true);
  });
});
