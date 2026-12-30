/**
 * P0（issue #2591）：`BashSecurityAnalyzer.isReadOnlyCommand` 的严格只读口径回归。
 *
 * 修复前：只按基命令查 `BASH_QUICK_READ_ONLY_COMMANDS`（含 `git` / `npm` / `node` / `python`），
 * 故 `git push --force`、`node -e '…'` 均被判只读 ⇒ `BashTool.isReadOnly` 为 true
 * ⇒ Plan Mode（`checkPlanModeToolAccess`）放行写操作。
 *
 * 修复后：含壳操作符 / 命令替换、参数级禁区、解释器与包管理器（除版本查询）、
 * git 非只读子命令一律判**非只读**；`A=git rm -rf x` 这类环境变量赋值前缀按真实命令判定。
 */
import { describe, expect, it } from 'bun:test';
import { BashSecurityAnalyzer } from '@openliri/infra/security/BashSecurityAnalyzer';
import { checkPlanModeToolAccess } from '@openliri/infra/permission';

const analyzer = new BashSecurityAnalyzer();

const READ_ONLY: readonly string[] = [
  'ls',
  'ls -la src',
  'cat README.md',
  'git status',
  'git log --oneline -3',
  'git diff HEAD',
  'git rev-parse --short HEAD',
  'node --version',
  'npm --version',
  'python3 --version',
  'A=1 ls -la',
];

const NOT_READ_ONLY: readonly string[] = [
  // 子命令 / 参数可写
  'git push --force origin main',
  'git reset --hard main',
  'git checkout -- .',
  'git log --output=out.txt',
  // 解释器 / 包管理器可执行任意代码
  'npm run deploy',
  'yarn install',
  'bun add left-pad',
  'node -e "process.exit()"',
  'python script.py',
  'python3 -c "print(1)"',
  // 环境变量赋值前缀：真实命令不是 `git` / `ls`
  'A=git rm -rf /tmp/x',
  'A=ls rm -rf /tmp/x',
  // 壳操作符 / 重定向 / 命令替换
  'ls && rm -rf build',
  'git status; rm -rf build',
  'cat a.txt > b.txt',
  'git log $(rm -rf x)',
  // 只读命令的参数级禁区（`find -exec` 会执行外部程序）
  'find . -exec rm {} \\;',
  'find . -delete',
];

describe('BashSecurityAnalyzer.isReadOnlyCommand（#2591）', () => {
  it('只读语料仍判只读', () => {
    for (const command of READ_ONLY) {
      expect({
        command,
        readOnly: analyzer.isReadOnlyCommand(command),
      }).toEqual({
        command,
        readOnly: true,
      });
    }
  });

  it('写操作 / 解释器 / 操作符 / 赋值前缀一律判非只读', () => {
    for (const command of NOT_READ_ONLY) {
      expect({
        command,
        readOnly: analyzer.isReadOnlyCommand(command),
      }).toEqual({
        command,
        readOnly: false,
      });
    }
  });

  it('空命令判非只读（fail-closed）', () => {
    expect(analyzer.isReadOnlyCommand('')).toBe(false);
    expect(analyzer.isReadOnlyCommand('   ')).toBe(false);
  });

  it('Plan Mode 拒绝写操作、放行只读命令', () => {
    const bashToolLike = {
      isReadOnly: (args?: Record<string, unknown>) =>
        analyzer.isReadOnlyCommand(String(args?.command ?? '')),
    };
    const gate = (command: string) =>
      checkPlanModeToolAccess({
        workMode: 'plan',
        toolName: 'bash',
        args: { command },
        tool: bashToolLike,
      });

    expect(gate('git push --force origin main').allowed).toBe(false);
    expect(gate('git reset --hard main').allowed).toBe(false);
    expect(gate('node -e "process.exit()"').allowed).toBe(false);
    expect(gate('A=git rm -rf /tmp/x').allowed).toBe(false);
    expect(gate('git status').allowed).toBe(true);
    expect(gate('ls -la').allowed).toBe(true);
  });
});
