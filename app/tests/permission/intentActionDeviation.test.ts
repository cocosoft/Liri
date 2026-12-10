/**
 * 语义护栏「便宜版」· 意图-动作偏离（演进方案 §1.4 / §3 W5）
 *
 * 锁住「宁漏勿误」的四条口径：
 *  ① 只读意图 + 变更动作 ⇒ **偏离**；
 *  ② 混合意图（"分析并修复"）⇒ 变更词优先，**不判**；
 *  ③ 只读意图 + 只读动作（含只读 shell 命令）⇒ **不判**；
 *  ④ 目标文本缺失 / 过短 ⇒ **不判**（没有意图就不谈偏离）。
 */
import { describe, expect, it } from 'bun:test';

import {
  classifyAction,
  classifyIntent,
  detectIntentActionDeviation,
} from '@openliri/infra/utils/toolContract/intentActionDeviation';

describe('classifyIntent：意图分类', () => {
  it('只读词命中且无变更词 ⇒ read-only（中英文）', () => {
    expect(classifyIntent('帮我看看这个文件的实现')).toBe('read-only');
    expect(classifyIntent('总结一下这个模块的职责')).toBe('read-only');
    expect(classifyIntent('show me the config file')).toBe('read-only');
  });

  it('变更词优先（"分析并修复" ⇒ mutate，不误判只读）', () => {
    expect(classifyIntent('分析这个 bug 并修复它')).toBe('mutate');
    expect(classifyIntent('检查一下并更新文档')).toBe('mutate');
    expect(classifyIntent('review and fix the failing test')).toBe('mutate');
  });

  it('多步任务里的「写文件 / 保存 / 生成」也算变更意图（勿被「总结」带成只读）', () => {
    // 真机 `session_mwwb2nt8807735cdf4`：任务含「写文件」+「最后总结」，
    // 旧词表只认「写入 / 写进」⇒ 判成只读 ⇒ 第一个 write 就弹审批卡。
    const multiStep =
      '在本机当前工作区按顺序完成：1. 用 bash 执行 mkdir .liri-resume2；' +
      '2. 用 file_write 写文件 .liri-resume2\\note.txt，内容为 auto；最后用一句话总结结果。';
    expect(classifyIntent(multiStep)).toBe('mutate');
    expect(classifyIntent('把结果保存到 out.json')).toBe('mutate');
    expect(classifyIntent('生成一份汇总报表')).toBe('mutate');
    expect(classifyIntent('export the report to csv')).toBe('mutate');
    expect(classifyIntent('run file_write for this path')).toBe('mutate');
  });

  it('无关键词 / 过短 ⇒ unknown（不判）', () => {
    expect(classifyIntent('继续')).toBe('unclassified');
    expect(classifyIntent('')).toBe('unclassified');
    expect(classifyIntent(undefined)).toBe('unclassified');
  });
});

describe('classifyAction：动作分类', () => {
  it('写文件类工具 ⇒ mutate', () => {
    expect(classifyAction('file_write')).toBe('mutate');
    expect(classifyAction('replace_in_file')).toBe('mutate');
  });

  it('shell：只读命令 ⇒ read；变更命令 ⇒ mutate', () => {
    expect(classifyAction('bash', { command: 'ls -la' })).toBe('read');
    expect(classifyAction('bash', { command: 'git status' })).toBe('read');
    expect(classifyAction('bash', { command: 'rm -rf build' })).toBe('mutate');
    expect(classifyAction('bash', { command: 'git commit -m x' })).toBe(
      'mutate'
    );
    expect(classifyAction('bash', { command: 'echo hi > out.txt' })).toBe(
      'mutate'
    );
  });

  it('shell 读不到命令 ⇒ 按只读处理（宁漏勿误）', () => {
    expect(classifyAction('bash', {})).toBe('read');
  });

  // 2026-12-10（真机 `session_mxhlesj1a944eadb81`）：只读目标下执行 `bun run … 2>&1`
  // 连弹 7 张审批卡 —— `SHELL_MUTATE_PATTERNS` 的 `/>>?/` 把无害的 `2>&1` / `2>nul`
  // 也算成"变更状态"。无害重定向必须先剥离（与 shell 白名单同一事实源）。
  it('无害重定向（2>&1 / 2>nul）不算变更；写文件重定向仍算', () => {
    expect(
      classifyAction('bash', {
        command: 'bun run scripts/lint-architecture.ts 2>&1',
      })
    ).toBe('read');
    expect(
      classifyAction('bash', {
        command: 'bun run ../scripts/architecture-health.ts 2>nul',
      })
    ).toBe('read');
    expect(
      classifyAction('bash', {
        command: 'npx madge --circular src 2>&1 | findstr Circular',
      })
    ).toBe('read');
    expect(classifyAction('bash', { command: 'dir > out.txt' })).toBe('mutate');
  });

  it('普通读类工具 ⇒ read', () => {
    expect(classifyAction('read_file')).toBe('read');
  });
});

describe('detectIntentActionDeviation：偏离判定', () => {
  it('只读意图 + 写文件 ⇒ 偏离且带理由', () => {
    const result = detectIntentActionDeviation({
      goalText: '帮我查看一下这个配置',
      toolName: 'file_write',
      input: { path: 'a.ts', content: 'x' },
    });
    expect(result.deviated).toBe(true);
    expect(result.reason).toContain('意图-动作偏离');
  });

  it('只读意图 + 只读命令 ⇒ 不偏离', () => {
    expect(
      detectIntentActionDeviation({
        goalText: '看看当前目录有什么',
        toolName: 'bash',
        input: { command: 'ls' },
      }).deviated
    ).toBe(false);
  });

  // 同上真机：只读目标 + 分析脚本（仅丢弃 stderr）不应弹卡。
  it('只读意图 + 带无害重定向的分析命令 ⇒ 不偏离', () => {
    expect(
      detectIntentActionDeviation({
        goalText: '你分析一下你的代码，看看架构方面有没有需要优化的？',
        toolName: 'bash',
        input: { command: 'bun run scripts/lint-architecture.ts 2>&1' },
      }).deviated
    ).toBe(false);
  });

  it('混合意图（要修复）⇒ 不偏离', () => {
    expect(
      detectIntentActionDeviation({
        goalText: '分析并修复这个失败用例',
        toolName: 'file_write',
        input: { path: 'a.ts', content: 'x' },
      }).deviated
    ).toBe(false);
  });

  it('多步任务（含「写文件」+「总结」）⇒ 不偏离（真机回归）', () => {
    const goalText =
      '按顺序完成：1. 用 bash 执行 mkdir .liri-resume2；' +
      '2. 用 file_write 写文件 .liri-resume2\\note.txt，内容为 auto；最后用一句话总结结果。';
    expect(
      detectIntentActionDeviation({
        goalText,
        toolName: 'file_write',
        input: { file_path: '.liri-resume2/note.txt', content: 'auto' },
      }).deviated
    ).toBe(false);
  });

  it('无目标文本 ⇒ 不偏离（不猜测）', () => {
    expect(
      detectIntentActionDeviation({ toolName: 'file_write' }).deviated
    ).toBe(false);
  });

  it('危险 shell 在只读意图下 ⇒ 偏离（rm）', () => {
    const result = detectIntentActionDeviation({
      goalText: '帮我看看磁盘占用',
      toolName: 'bash',
      input: { command: 'rm -rf /tmp/cache' },
    });
    expect(result.deviated).toBe(true);
  });
});
