// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P0（2026-11-22）：只读命令的「参数级禁区」唯一判据。
 *
 * 真机实测（五道门串联）：只读族按**命令名**放行 ⇒
 * `find . -exec node evil.js +`、`find . -delete`、`rg --pre sh TODO`、
 * `sort -o out.txt`、`uniq in.txt out.txt`、`tree -o out.txt`、`date -s …`
 * 全部落 **allow**（零审批），其中 `-exec` / `--pre` / `--compress-program` 直接执行外部程序。
 *
 * 本文件锁定：
 *  ① 判据本身（命中 / 未命中 / 非守卫面命令）；
 *  ② 三个消费方同口径（`checkBashAllowlist` / `isReadOnlyBashCommand` / auto 档）。
 */

import { describe, expect, it } from 'bun:test';
import { findReadonlyArgViolation } from '@openliri/infra/security';
import {
  checkBashAllowlist,
  isReadOnlyBashCommand,
} from '@openliri/infra/security/BashAllowlistMatcher';
import { checkReadonlyCommand } from '@openliri/infra/permission/classifiers/readonly-command-allowlist';

describe('findReadonlyArgViolation：命中写 / 执行型开关', () => {
  const blocked: ReadonlyArray<readonly [string, string]> = [
    ['find -exec', 'find . -exec node evil.js +'],
    ['find -execdir', 'find . -execdir rm -rf {} +'],
    ['find -ok', 'find . -ok node evil.js +'],
    ['find -delete', 'find . -delete'],
    ['find -fprint', 'find . -fprint out.txt'],
    ['find -fprintf', 'find . -fprintf out.txt %p'],
    ['find -fls', 'find . -fls out.txt'],
    ['rg --pre', 'rg --pre sh TODO'],
    ['rg --pre=…', 'rg --pre=./evil.py TODO src'],
    ['sort -o', 'sort -o out.txt in.txt'],
    ['sort -o（紧贴）', 'sort -oout.txt in.txt'],
    ['sort --output', 'sort --output=out.txt in.txt'],
    ['sort --compress-program', 'sort --compress-program=sh in.txt'],
    ['sort /O（Windows）', 'sort /O out.txt in.txt'],
    ['uniq 第二位置参数', 'uniq in.txt out.txt'],
    ['tree -o', 'tree -o out.txt .'],
    ['date -s', 'date -s 2020-01-01'],
    ['date --set', 'date --set=2020-01-01'],
    ['date 位置参数（Windows）', 'date 01/01/2020'],
    // 2026-12-07（会话取证）：time 只有 `/t` 是只读；交互式设置 / POSIX `time <cmd>` 不是
    ['time 无参数（Windows 交互式设置）', 'time'],
    ['time 位置参数（POSIX 执行命令）', 'time ls'],
    ['time 设置形态', 'time 10:30'],
    ['file -C', 'file -C'],
  ];

  for (const [label, command] of blocked) {
    it(`命中（${label}）：${command}`, () => {
      const violation = findReadonlyArgViolation(command);
      expect(violation).not.toBeNull();
      expect(violation?.command.length).toBeGreaterThan(0);
      expect(violation?.flags.length).toBeGreaterThan(0);
      // 报文必须自带可照抄的等价写法（F1：模型能据此改正，而不是反复重试）
      expect(violation?.message).toContain('等价');
    });
  }
});

describe('findReadonlyArgViolation：不误伤只读形态', () => {
  const allowed = [
    'find . -name "*.ts"',
    'find docs -type f',
    'find . -newer package.json',
    'rg TODO src',
    'rg -n TODO src',
    'sort in.txt',
    'sort -n -k2 in.txt',
    'uniq in.txt',
    'tree .',
    'tree docs -L 2',
    'date',
    'date +%Y-%m-%d',
    'date -u',
    // 2026-12-07（会话取证）：Windows `date /t` 只显示日期；`& time /t` 的参数
    // 不得被当成 date 的参数（段边界 token 处停止扫描）。
    'date /t',
    'date /T',
    'date /t & time /t',
    'time /t',
    'time /T',
    'file package.json',
    // 非守卫面命令：整串里出现 `-exec` / `-o` 等字样也不得误判
    'echo find . -exec',
    'grep -rn "-exec" docs',
    'dir /b',
    '',
  ];

  for (const command of allowed) {
    it(`不命中：${command || '（空命令）'}`, () => {
      expect(findReadonlyArgViolation(command)).toBeNull();
    });
  }
});

describe('消费方同口径：checkBashAllowlist / isReadOnlyBashCommand', () => {
  it('带执行开关的 find 不再算"已知安全"', () => {
    expect(checkBashAllowlist('find . -exec node evil.js +').safe).toBe(false);
    expect(checkBashAllowlist('find . -delete').safe).toBe(false);
    expect(checkBashAllowlist('find . -name "*.ts"').safe).toBe(true);
  });

  it('isReadOnlyBashCommand 与 allowlist 同结论', () => {
    expect(isReadOnlyBashCommand('sort -o out.txt in.txt')).toBe(false);
    expect(isReadOnlyBashCommand('sort in.txt')).toBe(true);
    expect(isReadOnlyBashCommand('uniq in.txt out.txt')).toBe(false);
    expect(isReadOnlyBashCommand('uniq in.txt')).toBe(true);
  });

  /**
   * 2026-12-07（N3）：全段只读的**串联**与单条只读同口径。
   * 真机（会话 1）：`git status --porcelain | find /c /v ""` 因含 `|` 被判"非只读"
   * ⇒ 仍启动写隔离，在控制面目录异常时被连带拒绝。
   */
  it('复合只读串联 ⇒ 只读（不再触发写隔离）', () => {
    expect(isReadOnlyBashCommand('dir /b *.ts | find /c /v ""')).toBe(true);
    expect(isReadOnlyBashCommand('git log --oneline | head -3')).toBe(true);
    expect(isReadOnlyBashCommand('cat a.txt && dir /b')).toBe(true);
    // 2026-12-07：`date /t & time /t` 两段都是只读显示命令（此前 time 未登记 ⇒ 误 ask）
    // `/t` 是 Windows 专用显示形态（POSIX 的 `time <cmd>` 会执行命令）⇒ 仅 Windows 断言。
    if (process.platform === 'win32') {
      expect(isReadOnlyBashCommand('date /t & time /t')).toBe(true);
    }
    // 良性重定向剥离后再判（与 checkBashAllowlist 同口径）
    expect(isReadOnlyBashCommand('node -v 2>nul')).toBe(true);
  });

  it('复合里出现写/执行段 ⇒ 仍非只读（负向边界）', () => {
    expect(isReadOnlyBashCommand('dir /b > out.txt')).toBe(false);
    expect(isReadOnlyBashCommand('dir | tee out.txt')).toBe(false);
    expect(isReadOnlyBashCommand('dir && del important.txt')).toBe(false);
    expect(isReadOnlyBashCommand('git log --output=x.txt')).toBe(false);
  });
});

describe('消费方同口径：auto 档只读短路', () => {
  const notAllowed = [
    'sort --compress-program=sh in.txt',
    'uniq in.txt out.txt',
    'tree -o out.txt .',
    'find . -exec node evil.js +',
    'find . -delete',
    'date -s 2020-01-01',
    'file -C',
  ];

  for (const command of notAllowed) {
    it(`不放行：${command}`, () => {
      expect(checkReadonlyCommand(command).allowed).toBe(false);
    });
  }

  const allowed = [
    'sort in.txt',
    'uniq in.txt',
    'tree docs',
    'find docs -name x',
    'date',
  ];
  for (const command of allowed) {
    it(`仍放行：${command}`, () => {
      expect(checkReadonlyCommand(command).allowed).toBe(true);
    });
  }
});

/**
 * 2026-11-30（真机探针）：shell 在 exec 前会剥引号/解转义，守卫若按**原文 token** 匹配，
 * `find . "-exec" node evil.js +` 就会被判「无违例」⇒ 只读族放行，而 find 实际收到 `-exec`。
 */
describe('引号 / 转义绕过（2026-11-30）', () => {
  const bypasses = [
    'find . "-exec" node evil.js +',
    "find . '-exec' node evil.js +",
    'find . \\-exec node evil.js +',
    'find . "-delete"',
    'find . "-fprint" out.txt',
    'uniq "in.txt" "out.txt"',
  ];
  for (const command of bypasses) {
    it(`不放行：${command}`, () => {
      expect(findReadonlyArgViolation(command)).not.toBeNull();
      expect(isReadOnlyBashCommand(command)).toBe(false);
    });
  }

  it('不误伤：合法引号参数（find . -name "*.ts"）', () => {
    expect(findReadonlyArgViolation('find . -name "*.ts"')).toBeNull();
    expect(isReadOnlyBashCommand('find . -name "*.ts"')).toBe(true);
  });
});
