/**
 * S3/A3（2026-11-30）：**只读快车道**语料回归（INV-EC-A3）。
 *
 * 立论（真机 app.log 8.5MB 读数 + 语料探针）：
 * - 当前日志内安全拦截 151 条（114 `security_analyzer_ask` / 21 沙箱确认 / 11 deny / 1 路径）；
 * - 去重后的 81 条命令里，**同一份只读口径在不同层给出不同结论**：
 *   ① `git ls-files` 只在 auto 档清单，主链判「未知 ⇒ 转人工」，连带
 *      `git ls-files … | find /c /v ""` 落审批；
 *   ② 敏感目录用**裸子串**匹配正斜杠形态 ⇒ `cat src/lib/x.ts`、
 *      `ls node_modules/typescript/bin`、`node …/typescript/bin/tsc --noEmit`
 *      全部命中 `sensitive_directory_access`（只读命令被叠加规则误伤）。
 *
 * 基线：下列 52 条只读语料在修复前 **47/52** 放行，修复后 **52/52**。
 * 本用例即棘轮：任一条回落到非 allow 即红。
 *
 * 边界（用户裁定 2026-11-30：「本次只修误判」）：
 * - **不**把项目验证命令（`bun run lint:*` / `bun x tsc --noEmit` / `node …/tsc`）放进快车道，
 *   它们仍走一次审批（由审批缓存记住）；
 * - 真实敏感系统目录（`/etc`、`/usr/bin`、`/var` …）的拦截**不变**。
 */
import { describe, expect, it } from 'bun:test';
import { BashSecurityAnalyzer } from '@openliri/infra/security/BashSecurityAnalyzer';
import {
  AUTO_MODE_GIT_READONLY_SUBCOMMANDS,
  isGitReadOnlyCommand,
} from '@openliri/infra/security';

const analyzer = new BashSecurityAnalyzer();

/**
 * 只读语料（52 条；来自真机拦截样本的**去私有化**改写：用户绝对路径换为相对路径）。
 * 期望：全部 `allow`。
 */
const READ_ONLY_CORPUS: readonly string[] = [
  'ls',
  'ls -la src',
  'dir /b',
  'pwd',
  'cat README.md',
  'type package.json',
  'head -n 20 app.log',
  'tail -n 50 app.log',
  'wc -l app.log',
  'find . -name "*.ts"',
  'find src -type f -name "*.ts"',
  'grep -rn TODO src',
  'rg TODO src',
  'git status',
  'git log --oneline -5',
  'git diff --stat',
  'git show HEAD --stat',
  'git rev-parse HEAD',
  'git ls-files',
  'git ls-files src',
  'git ls-tree HEAD',
  'git cat-file -p HEAD',
  'git describe --tags',
  'git shortlog -sne',
  'git blame src/main.ts',
  'git branch --list',
  'git --no-pager log -3',
  'git -C . log -1',
  'git status --short | findstr /v dist',
  'git ls-files | find /c /v ""',
  'dir /s /b *.ts | find /c /v ""',
  'type app.log | findstr /C:error',
  'findstr /i /c:error app.log',
  'tasklist | findstr bun',
  'netstat -ano | findstr LISTEN',
  'ps aux',
  'df -h',
  'du -sh src',
  'stat package.json',
  'file README.md',
  'md5sum package.json',
  'sort package.json',
  'uniq in.txt',
  'tree src',
  'date',
  'whoami',
  'hostname',
  'uname -a',
  'which bun',
  'echo hello',
  // S3/A3 新增：嵌套 bin / lib 目录不再误判敏感系统目录
  'cat src/lib/x.ts',
  'ls node_modules/typescript/bin',
];

describe('INV-EC-A3 只读快车道：52 条语料全部免问', () => {
  for (const command of READ_ONLY_CORPUS) {
    it(`allow：${command}`, () => {
      const result = analyzer.analyze(command);
      expect(result.behavior).toBe('allow');
      expect(
        result.readOnly === true || result.matchedPatterns?.length === 0
      ).toBe(true);
    });
  }
});

describe('INV-EC-A3 同源：auto 档 git 只读子命令必须被主链接受', () => {
  it('除 grep（pager 例外）外，auto 档清单每一项都过 isGitReadOnlyCommand', () => {
    const autoOnlyExceptions: Record<string, string> = {
      // 主链整体排除：`--open-files-in-pager` / `--textconv` 可执行外部程序；
      // auto 档由参数守卫兜底（已由 readonlyCommand.test.ts 锁定）。
      grep: 'pager 风险子命令，仅 auto 档 + 参数守卫',
    };
    for (const sub of AUTO_MODE_GIT_READONLY_SUBCOMMANDS) {
      if (autoOnlyExceptions[sub]) continue;
      expect(isGitReadOnlyCommand(`git ${sub}`)).toBe(true);
    }
  });

  it('git ls-files 的单条与串联判定一致', () => {
    expect(analyzer.analyze('git ls-files').behavior).toBe('allow');
    expect(
      analyzer.analyze('git ls-files app/src | find /c /v ""').behavior
    ).toBe('allow');
  });
});

describe('INV-EC-A3 负向：真实敏感目录与可执行形态仍拦截', () => {
  it('敏感系统目录仍 ask（边界收紧不等于放开）', () => {
    for (const command of [
      'cat /etc/passwd',
      'ls /usr/bin',
      'ls /bin',
      'ls /sbin',
      'ls /boot',
      'cat /var/log/app.log',
    ]) {
      const result = analyzer.analyze(command);
      expect(result.behavior).not.toBe('allow');
      expect(result.matchedPatterns ?? []).toContain(
        'sensitive_directory_access'
      );
    }
  });

  it('只读参数禁区仍 deny（快车道不放宽写/执行开关）', () => {
    expect(analyzer.analyze('find . -exec node evil.js +').behavior).toBe(
      'deny'
    );
    expect(analyzer.analyze('sort -o out.txt in.txt').behavior).toBe('deny');
  });

  it('项目验证命令仍走审批（用户裁定：本次只修误判）', () => {
    for (const command of [
      'bun run lint:arch',
      'bun x tsc --noEmit -p tsconfig.json',
      'node node_modules/typescript/bin/tsc --noEmit',
    ]) {
      expect(analyzer.analyze(command).behavior).not.toBe('allow');
    }
    // 但 `…/typescript/bin/…` 不再命中「敏感系统目录」——误判与审批档位是两件事
    expect(
      analyzer.analyze('node node_modules/typescript/bin/tsc --noEmit')
        .matchedPatterns ?? []
    ).not.toContain('sensitive_directory_access');
  });

  it('git 写形态仍不放行', () => {
    expect(analyzer.analyze('git remote add origin x').behavior).not.toBe(
      'allow'
    );
    expect(
      analyzer.analyze('git config --global user.name x').behavior
    ).not.toBe('allow');
    expect(
      analyzer.analyze('git grep --open-files-in-pager=sh TODO').behavior
    ).not.toBe('allow');
  });
});
