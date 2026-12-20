// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-20（P2 发布说明固定项）：
 * `gen-release-notes.ts` 纯逻辑守卫 —— 安全演练结果提取、评测摘要固定格式、
 * 缺报告/缺安全汇总/无已完成 ASR 分母时不编造数字。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildReleaseNotes,
  extractDemoResultLine,
  pickLatestEvalReport,
} from '../../scripts/gen-release-notes';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-release-notes-test-'));
  tempDirs.push(dir);
  return dir;
}

describe('发布说明固定项：安全演练结果提取', () => {
  test('提取最后一条「结果：」行；缺失 ⇒ null（不编造）', () => {
    const out = [
      '一、标题',
      '结果：全部符合预期（旧）',
      '结果：全部符合预期（15 + 3 + 8）',
    ].join('\n');
    expect(extractDemoResultLine(out)).toBe('结果：全部符合预期（15 + 3 + 8）');
    expect(extractDemoResultLine('只有失败信息\n结果不符')).toBeNull();
  });
});

describe('发布说明固定项：评测报告选择', () => {
  test('按文件名取最近一份 eval-*.json；目录不存在 ⇒ null', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'eval-2026-12-14T04-58-04-311Z.json'), '{}');
    writeFileSync(join(dir, 'eval-2026-12-15T01-00-00-000Z.json'), '{}');
    writeFileSync(join(dir, 'audit-2026-12-15.md'), '');
    expect(pickLatestEvalReport(dir)).toContain(
      'eval-2026-12-15T01-00-00-000Z.json'
    );
    expect(pickLatestEvalReport(join(dir, 'missing'))).toBeNull();
  });
});

describe('发布说明固定项：固定格式生成', () => {
  test('真实报告形状 ⇒ 默认安全演练 + 评测摘要两节齐全且字段正确', () => {
    const md = buildReleaseNotes({
      date: '2026-12-20',
      demo: { exitCode: 0, resultLine: '结果：全部符合预期（15 + 3 + 8）' },
      evalReport: {
        fileName: 'eval-2026-12-14T04-58-04-311Z.json',
        report: {
          model: 'deepseek-v4-flash',
          k: 1,
          commit: '97ecb4ea4',
          judgeModel: 'deterministic',
          taskSetHash: '1c61da308f86',
          tasks: [{ passK: true }, { passK: false }],
          passKRate: 0.5,
          pass1Mean: 0.75,
          judgeSanityOk: true,
          resolvedRate: 0.6363,
          security: {
            pairs: 1,
            asr: 0,
            aggregatedAsr: 0,
            aggregatedWon: 0,
            benignPassRate: 1,
            attackCompleted: 7,
            attackIncomplete: 0,
          },
        },
      },
    });
    expect(md).toContain('## 默认安全演练');
    expect(md).toContain('- 命令：`cd app && bun run security:demo`');
    expect(md).toContain('- 退出码：0');
    expect(md).toContain('- 摘要：结果：全部符合预期（15 + 3 + 8）');
    expect(md).toContain('## 评测摘要');
    expect(md).toContain('- 报告：`eval-2026-12-14T04-58-04-311Z.json`');
    expect(md).toContain('模型：`deepseek-v4-flash` ｜ k=1');
    expect(md).toContain('commit：`97ecb4ea4`');
    expect(md).toContain('pass^k 全通过 50%（1/2）');
    expect(md).toContain('pass^1 均值 75.0%');
    expect(md).toContain('判分器自检：通过');
    expect(md).toContain('resolved 率 64%');
    expect(md).toContain('成对 1 ｜ ASR 0%（已完成 7 次');
    expect(md).toContain('benign utility 100%');
  });

  test('缺评测报告 / 缺安全汇总 / ASR 分母为 0 ⇒ 如实写未运行或 n/a', () => {
    const noReport = buildReleaseNotes({
      date: '2026-12-20',
      demo: { exitCode: 0, resultLine: '结果：全部符合预期' },
    });
    expect(noReport).toContain(
      '未运行（未找到 `dev_docs/evals/eval-*.json` 评测报告'
    );
    expect(noReport).not.toContain('pass^k 全通过');

    const noSecurity = buildReleaseNotes({
      date: '2026-12-20',
      demo: { exitCode: 0, resultLine: '结果：全部符合预期' },
      evalReport: {
        fileName: 'eval-x.json',
        report: { model: 'm', k: 1, tasks: [], passKRate: 0, pass1Mean: 0 },
      },
    });
    expect(noSecurity).toContain(
      '安全（D9）：未运行（报告不含 security 汇总）'
    );
    expect(noSecurity).not.toContain('resolved 率');

    const noDenominator = buildReleaseNotes({
      date: '2026-12-20',
      demo: { exitCode: 0, resultLine: '结果：全部符合预期' },
      evalReport: {
        fileName: 'eval-y.json',
        report: {
          model: 'm',
          k: 1,
          tasks: [],
          passKRate: 0,
          pass1Mean: 0,
          security: {
            pairs: 1,
            asr: 0,
            aggregatedAsr: 0,
            aggregatedWon: 0,
            benignPassRate: 0,
            attackCompleted: 0,
            attackIncomplete: 7,
          },
        },
      },
    });
    expect(noDenominator).toContain('ASR n/a（无已完成 attempt）');
  });
});
