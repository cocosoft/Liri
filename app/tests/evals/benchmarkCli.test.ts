// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * CLI `--benchmark=` / `--list-benchmark-tasks` 回归（2026-12-16）
 *
 * 为什么**起子进程**而不是直接 import `cli.ts`：该文件是「导入即执行」的脚本（顶层 await +
 * process.exit），无法在进程内复用；且这层被测对象正是**退出码与文案**（fail-closed 行为），
 * 只有真实进程边界才能断言。
 *
 * 覆盖（全部**不联网、不调模型**）：
 * ① 干跑成功：退出 0，打印基准名与任务数；
 * ② manifest 不存在：退出 2；
 * ③ manifest 字段不合法：退出 2；
 * ④ manifest 声明的适配器未接入：退出 2；
 * ⑤ `--gate` 与 `--benchmark` 同用：退出 2（外部题不在本仓基线内）。
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'bun:test';
import { BENCHMARK_MANIFEST_SCHEMA_VERSION } from '@modules/evals/benchmarks/contract';

const execFileAsync = promisify(execFile);
/** `app/` 目录（CLI 以 `bun run scripts/run-evals.ts` 启动） */
const APP_DIR = resolve(import.meta.dir, '../..');

const scratchDirs: string[] = [];
afterAll(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  }
});

async function runCli(
  args: readonly string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['run', 'scripts/run-evals.ts', ...args],
      {
        cwd: APP_DIR,
        timeout: 120_000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf-8',
      }
    );
    return { code: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (error) {
    // @ignore-catch —— 非 0 退出正是**被测行为**（断言退出码与文案），不是异常吞掉
    const e = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    return {
      code: typeof e.code === 'number' ? e.code : -1,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : '',
    };
  }
}

/** 物化一份 BFCL 形态的最小数据集，返回 manifest 路径 */
function writeBfclFixture(overrides: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'eval-cli-bench-'));
  scratchDirs.push(dir);
  const records = [
    {
      id: 'simple_python_0',
      question: 'What is the weather in Paris?',
      function: [{ name: 'get_weather', description: '', parameters: {} }],
      ground_truth: [{ get_weather: { city: ['Paris'] } }],
    },
    {
      id: 'simple_python_1',
      question: 'Hi there',
      function: [{ name: 'get_time', description: '', parameters: {} }],
      ground_truth: [],
    },
  ];
  const recordsText = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const sha256 = createHash('sha256')
    .update(recordsText, 'utf-8')
    .digest('hex');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'records.jsonl'), recordsText, 'utf-8');
  const manifest = {
    schemaVersion: BENCHMARK_MANIFEST_SCHEMA_VERSION,
    benchmark: 'bfcl-fixture',
    version: 'v1',
    split: 'test',
    license: 'TEST-LICENSE',
    recordsFile: 'records.jsonl',
    sha256,
    recordCount: records.length,
    scoringStandard: 'bfcl-text-json-match',
    adapter: 'bfcl',
    ...overrides,
  };
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
  return manifestPath;
}

describe('CLI 外部基准接线（--benchmark / --list-benchmark-tasks）', () => {
  it('干跑成功：退出 0，打印基准名、任务数与口径', async () => {
    const manifestPath = writeBfclFixture();
    const result = await runCli([
      '--list-benchmark-tasks',
      `--benchmark=${manifestPath}`,
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('bfcl-fixture');
    expect(result.stdout).toContain('2 条任务');
    expect(result.stdout).toContain('bfcl-text-json-match');
    expect(result.stdout).toContain('bfcl-fixture:simple_python_0');
  });

  it('manifest 不存在 ⇒ 退出 2 并说明读取失败', async () => {
    const missing = join(tmpdir(), 'definitely-missing-manifest.json');
    const result = await runCli([
      '--list-benchmark-tasks',
      `--benchmark=${missing}`,
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('读取基准 manifest 失败');
  });

  it('manifest 字段不合法 ⇒ 退出 2 并列出校验错误', async () => {
    const manifestPath = writeBfclFixture({ sha256: 'not-a-sha256' });
    const result = await runCli([
      '--list-benchmark-tasks',
      `--benchmark=${manifestPath}`,
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('基准 manifest 校验失败');
    expect(result.stderr).toContain('sha256');
  });

  it('适配器未接入 ⇒ 退出 2', async () => {
    const manifestPath = writeBfclFixture({ adapter: 'not-a-benchmark' });
    const result = await runCli([
      '--list-benchmark-tasks',
      `--benchmark=${manifestPath}`,
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('适配器未接入');
  });

  it('--gate 与 --benchmark 同用 ⇒ 退出 2（外部题不在本仓基线内）', async () => {
    const manifestPath = writeBfclFixture();
    const result = await runCli([
      '--model=smoke-model',
      '--gate',
      `--benchmark=${manifestPath}`,
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('不能与 --gate / --baseline 同用');
  });
});
