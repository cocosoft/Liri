// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 工具执行审批链路 P2-3 — ApprovedCommandRegistry 单元测试
 *
 * 覆盖：
 * - approve/isApproved 命中
 * - session 隔离（跨会话不共享）
 * - hash 精确匹配（规范化后等价命令命中，实质变化不命中）
 * - TTL 过期（超时后不再放行）
 * - cleanup / clearSession / dispose
 */
import { describe, it, expect, afterEach, beforeAll, afterAll } from 'bun:test';
import {
  ApprovedCommandRegistry,
  normalizeCommand,
  hashCommand,
  hashCommandForExecution,
  hashEnvForApproval,
  computeScopeDigest,
  getBaseCommand,
  commandApprovalSignature,
  isSessionToolAllowApplicable,
} from '@openliri/infra/permission/ApprovedCommandRegistry';
import {
  isDangerousApprovalCommand,
  requiresApprovalDespiteSandbox,
} from '@openliri/infra/permission/commandPatterns';

describe('ApprovedCommandRegistry 放行缓存', () => {
  afterEach(() => {
    // 手动实例不残留定时器
  });

  it('approve 后 isApproved 命中（TTL 内）', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    const hash = hashCommand('rm -rf /tmp/abc');
    reg.approve('session-1', hash);
    expect(reg.isApproved('session-1', hash)).toBe(true);
    reg.dispose();
  });

  it('未批准的命令 hash 不命中', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    const approved = hashCommand('rm -rf /tmp/abc');
    const other = hashCommand('rm -rf /tmp/other');
    reg.approve('session-1', approved);
    expect(reg.isApproved('session-1', other)).toBe(false);
    reg.dispose();
  });

  it('session 隔离：跨会话不共享放行', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    const hash = hashCommand('rm -rf /tmp/abc');
    reg.approve('session-A', hash);
    expect(reg.isApproved('session-A', hash)).toBe(true);
    expect(reg.isApproved('session-B', hash)).toBe(false);
    reg.dispose();
  });

  // 2026-11-24（P4 收紧）：一次「本会话内此工具都允许」只覆盖
  // 「批准时那条命令的**前缀**」与「**只读**命令（含纯只读串联）」，不再对整个工具无条件放行。
  it('会话级工具放行：仅同前缀 / 只读命令；clearSession 后失效', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    const approved = 'bun run measure:tool-disclosure';
    reg.allowToolForSession('session-1', 'bash', approved);

    // ① 同前缀（`bun run`）⇒ 放行
    expect(
      reg.isCommandAllowedForSession('session-1', 'bash', 'bun run typecheck')
    ).toBe(true);
    // ② 只读单条 / 纯只读串联 ⇒ 放行（判据复用安全层 checkCompoundReadOnly）
    expect(reg.isCommandAllowedForSession('session-1', 'bash', 'ls -la')).toBe(
      true
    );
    expect(
      reg.isCommandAllowedForSession('session-1', 'bash', 'cd . && ls -la')
    ).toBe(true);
    // ③ 不同前缀的非只读命令 ⇒ **不放行**（P4 收紧的核心）
    expect(
      reg.isCommandAllowedForSession('session-1', 'bash', 'rmdir /s /q tmp')
    ).toBe(false);
    expect(
      reg.isCommandAllowedForSession('session-1', 'bash', 'bun -e "1"')
    ).toBe(false);
    expect(
      reg.isCommandAllowedForSession('session-1', 'bash', 'bun test')
    ).toBe(false);
    // ④ 其他会话 / 其他工具不受影响
    expect(reg.isCommandAllowedForSession('session-2', 'bash', 'ls')).toBe(
      false
    );
    expect(
      reg.isCommandAllowedForSession('session-1', 'file_write', 'ls')
    ).toBe(false);
    // ⑤ 会话结束 ⇒ 回收
    reg.clearSession('session-1');
    expect(reg.isCommandAllowedForSession('session-1', 'bash', 'ls -la')).toBe(
      false
    );
    reg.dispose();
  });

  // 2026-12-08：git 是多子命令 CLI，会话级前缀必须收窄到 `git <子命令>`；
  // 否则批准一条 `git commit` 后，`git config alias.x !sh` 等非硬拦子命令会被连带放行。
  it('会话级工具放行：git 按子命令隔离，不放大到其他子命令', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    reg.allowToolForSession('s-git', 'bash', 'git commit -m test');

    expect(
      reg.isCommandAllowedForSession('s-git', 'bash', 'git commit -m other')
    ).toBe(true);
    expect(
      reg.isCommandAllowedForSession(
        's-git',
        'bash',
        'git config alias.pwn !sh'
      )
    ).toBe(false);
    expect(
      reg.isCommandAllowedForSession('s-git', 'bash', 'git fetch origin')
    ).toBe(false);

    // 跳过 `-C <dir>` 后仍按真实子命令收窄
    reg.allowToolForSession('s-git2', 'bash', 'git -C repo status');
    expect(
      reg.isCommandAllowedForSession(
        's-git2',
        'bash',
        'git -C repo status --short'
      )
    ).toBe(true);
    expect(
      reg.isCommandAllowedForSession(
        's-git2',
        'bash',
        'git -C repo config user.name x'
      )
    ).toBe(false);

    // 危险全局选项（-c 可注入 pager/alias）⇒ 不给前缀，只认精确 hash
    expect(isSessionToolAllowApplicable('git -c core.pager=sh log')).toBe(
      false
    );

    // 子命令内的危险形态不得被同子命令前缀放大（`.` 会被命令头提取截断，需单独判定）
    reg.allowToolForSession('s-git3', 'bash', 'git checkout main');
    expect(
      reg.isCommandAllowedForSession('s-git3', 'bash', 'git checkout .')
    ).toBe(false);
    reg.allowToolForSession('s-git4', 'bash', 'git tag --list');
    expect(
      reg.isCommandAllowedForSession('s-git4', 'bash', 'git tag -f v1')
    ).toBe(false);

    reg.dispose();
  });

  it('会话级工具放行：未带批准命令 ⇒ 仅只读放行（fail-closed）', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    reg.allowToolForSession('session-1', 'bash');
    expect(reg.isCommandAllowedForSession('session-1', 'bash', 'ls -la')).toBe(
      true
    );
    expect(
      reg.isCommandAllowedForSession('session-1', 'bash', 'bun -e "1"')
    ).toBe(false);
    reg.dispose();
  });

  // 2026-11-26（用户裁定，真机 session_mwx27kqg5c7fbe54f4）：显式高风险档 ——
  // 本会话内该工具的**全部**命令都放行（含危险命令 / 内联代码），仅内存、随会话清理。
  it('会话级高风险档（allCommands）：整个工具全放行，含危险命令；clearSession 后失效', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    reg.allowToolForSession('s-all', 'bash', undefined, { allCommands: true });

    // ① 内联代码 / 危险命令 / 任意命令 ⇒ 都放行（这是用户明确点选的高风险档）
    expect(reg.isCommandAllowedForSession('s-all', 'bash', 'ls -la')).toBe(
      true
    );
    expect(
      reg.isCommandAllowedForSession('s-all', 'bash', 'python -c "print(1)"')
    ).toBe(true);
    expect(
      reg.isCommandAllowedForSession('s-all', 'bash', 'rmdir /s /q tmp')
    ).toBe(true);
    expect(
      reg.isCommandAllowedForSession('s-all', 'bash', 'git push origin main')
    ).toBe(true);
    // ② 其他会话 / 其他工具不受影响
    expect(reg.isCommandAllowedForSession('s-other', 'bash', 'ls')).toBe(false);
    expect(reg.isCommandAllowedForSession('s-all', 'powershell', 'dir')).toBe(
      false
    );
    // ③ 会话结束 ⇒ 回收（不落持久化、不跨会话）
    reg.clearSession('s-all');
    expect(reg.isCommandAllowedForSession('s-all', 'bash', 'ls -la')).toBe(
      false
    );
    reg.dispose();
  });

  it('温和档（仅前缀）不会被高风险档误伤：未点高风险档时危险命令仍不放行', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    reg.allowToolForSession('s-mild', 'bash', 'bun run build');
    expect(
      reg.isCommandAllowedForSession('s-mild', 'bash', 'python -c "print(1)"')
    ).toBe(false);
    expect(
      reg.isCommandAllowedForSession('s-mild', 'bash', 'bun run typecheck')
    ).toBe(true);
    reg.dispose();
  });

  // 2026-11-25（审计加固）：前缀放行不得覆盖「危险基命令 / 转执行包装器 / 内联代码形态」
  it('P4 加固：危险命令、转执行包装器、内联代码不获得前缀放行', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    // ① 危险基命令 rm：批准一条后另一条不放行（只认精确 hash）
    reg.allowToolForSession('s-rm', 'bash', 'rm old.txt');
    expect(reg.isCommandAllowedForSession('s-rm', 'bash', 'rm other.txt')).toBe(
      false
    );
    // ② 转执行包装器 env：`env rm …` 不得因前缀命中
    reg.allowToolForSession('s-env', 'bash', 'env FOO=1 echo hi');
    expect(
      reg.isCommandAllowedForSession('s-env', 'bash', 'env rm -rf x')
    ).toBe(false);
    // ③ 内联代码（powershell -Command / bash -c）
    reg.allowToolForSession(
      's-ps',
      'bash',
      'powershell -Command "Get-Content a.txt"'
    );
    expect(
      reg.isCommandAllowedForSession(
        's-ps',
        'bash',
        'powershell -Command "Remove-Item x"'
      )
    ).toBe(false);
    reg.allowToolForSession('s-sh', 'bash', 'bash -c "echo hi"');
    expect(
      reg.isCommandAllowedForSession('s-sh', 'bash', 'bash -c "rm x"')
    ).toBe(false);
    // ④ 大小写保留：批准 `bun run` 后 `BUN run` 不命中（fail-closed）
    reg.allowToolForSession('s-case', 'bash', 'bun run a');
    expect(reg.isCommandAllowedForSession('s-case', 'bash', 'BUN run a')).toBe(
      false
    );
    // ⑤ 正常前缀仍生效（回归）
    expect(reg.isCommandAllowedForSession('s-case', 'bash', 'bun run b')).toBe(
      true
    );
    reg.dispose();
  });

  it('规范化：引号外空白折叠；**大小写不再折叠**（第九轮审查 #3）', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    const hash = hashCommand('rm -rf /tmp/abc');
    reg.approve('session-1', hash);
    // ① 引号外空白差异 ⇒ 仍规范化等价（命中，零行为变更）
    expect(normalizeCommand('rm  -rf   /tmp/abc')).toBe(
      normalizeCommand('rm -rf /tmp/abc')
    );
    expect(reg.isApproved('session-1', hashCommand('rm  -rf   /tmp/abc'))).toBe(
      true
    );
    // ② 大小写差异 ⇒ **不再等价**（原实现 `RM`/`rm` 同 hash —— 第九轮审查 §十-3 缺陷 #3）
    expect(normalizeCommand('RM -RF /TMP/ABC')).not.toBe(
      normalizeCommand('rm -rf /tmp/abc')
    );
    expect(reg.isApproved('session-1', hashCommand('RM -RF /TMP/ABC'))).toBe(
      false
    );
    reg.dispose();
  });

  it('规范化：**引号内空白保留**（第九轮审查 #3：语义不同不得同 hash）', () => {
    // 引号内空白是语义：`echo "a  b"` 与 `echo "a b"` 是不同参数
    expect(normalizeCommand('echo "a  b"')).not.toBe(
      normalizeCommand('echo "a b"')
    );
    expect(hashCommand('echo "a  b"')).not.toBe(hashCommand('echo "a b"'));
  });

  it('命令实质变化不命中（防张冠李戴）', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    const hash = hashCommand('rm -rf /tmp/abc');
    reg.approve('session-1', hash);
    expect(reg.isApproved('session-1', hashCommand('rm -rf /tmp/def'))).toBe(
      false
    );
    reg.dispose();
  });

  it('TTL 过期后不再放行', async () => {
    const reg = new ApprovedCommandRegistry(20, false); // 20ms TTL
    const hash = hashCommand('rm -rf /tmp/abc');
    reg.approve('session-1', hash);
    expect(reg.isApproved('session-1', hash)).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    expect(reg.isApproved('session-1', hash)).toBe(false);
    reg.dispose();
  });

  it('cleanup 清除过期条目，clearSession 清空会话', () => {
    const reg = new ApprovedCommandRegistry(20, false);
    const hash = hashCommand('rm -rf /tmp/abc');
    reg.approve('session-1', hash);
    reg.approve('session-2', hash);
    reg.clearSession('session-1');
    expect(reg.isApproved('session-1', hash)).toBe(false);
    expect(reg.isApproved('session-2', hash)).toBe(true);
    reg.dispose();
  });
});

describe('hashCommandForExecution（P0-2 执行级统一 hash）', () => {
  it('无路径转换命令：与 hashCommand 一致（平台无关）', () => {
    expect(hashCommandForExecution('echo format-test')).toBe(
      hashCommand('echo format-test')
    );
    expect(hashCommandForExecution('net user %username%')).toBe(
      hashCommand('net user %username%')
    );
  });

  it('Windows：原始 /tmp 命令与 BashTool 预处理后命令 hash 一致', () => {
    // BashTool 预处理会把 /tmp 翻译为 %TEMP%；两端都用 hashCommandForExecution
    // 应命中同一 hash（提交端原始命令 vs 执行端预处理命令）。
    if (process.platform !== 'win32') return; // 仅 Windows 有路径转换
    const raw = hashCommandForExecution('rm -rf /tmp/abc');
    const preprocessed = hashCommandForExecution('rm -rf %TEMP%/abc');
    expect(raw).toBe(preprocessed);
  });

  it('Windows：/dev/null 与 NUL 等价', () => {
    if (process.platform !== 'win32') return;
    expect(hashCommandForExecution('echo hi > /dev/null')).toBe(
      hashCommandForExecution('echo hi > NUL')
    );
  });
});

describe('getBaseCommand（P0-3 命令名提取）', () => {
  it('提取首个 token（规范化后；第九轮审查 #3：**保留大小写**）', () => {
    // 原实现经 normalizeCommand 转小写 ⇒ 'DIR'→'dir'；第九轮 §十-3 修复后不再转小写
    expect(getBaseCommand('DIR   /b  X')).toBe('DIR');
    expect(getBaseCommand('  net user %username% ')).toBe('net');
    expect(getBaseCommand('')).toBe('');
  });
});

describe('命令名级放行 isCommandNameApproved（P0-3；须显式回退 A5 严格模式）', () => {
  // A5 于 2026-10-31 翻为默认开（安全基线）⇒ 本组测的是**命令名级放行机制本身**，
  // 故显式灰度回退；严格模式下的门控由下方「A5 批准严格模式」组覆盖。
  beforeAll(() => {
    process.env.FEATURE_BASH_APPROVAL_STRICT = 'false';
  });
  afterAll(() => {
    delete process.env.FEATURE_BASH_APPROVAL_STRICT;
  });

  it('批准非危险命令 → 同命令名参数漂移放行', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    const hash = hashCommand('dir /b x');
    reg.approve('session-1', hash, 'dir /b x');
    // 精确 hash miss（参数不同），命令名级命中
    expect(reg.isApproved('session-1', hashCommand('dir /b y'))).toBe(false);
    expect(reg.isCommandNameApproved('session-1', 'dir /b y')).toBe(true);
    reg.dispose();
  });

  it('危险命令名（rm）不允许命令名级放行，仅精确 hash', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    const hash = hashCommand('rm -rf /tmp/a');
    reg.approve('session-1', hash, 'rm -rf /tmp/a');
    // 同命令名不同参数 → 精确 miss + 命令名级被门控 → 不放行
    expect(reg.isApproved('session-1', hashCommand('rm -rf /tmp/b'))).toBe(
      false
    );
    expect(reg.isCommandNameApproved('session-1', 'rm -rf /tmp/b')).toBe(false);
    // 精确同 hash → 放行
    expect(reg.isApproved('session-1', hash)).toBe(true);
    reg.dispose();
  });

  it('命令名级放行 session 隔离', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    reg.approve('session-A', hashCommand('dir'), 'dir');
    expect(reg.isCommandNameApproved('session-A', 'dir /b')).toBe(true);
    expect(reg.isCommandNameApproved('session-B', 'dir /b')).toBe(false);
    reg.dispose();
  });

  it('未携带 command 的批准记录不启用命令名级放行', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    reg.approve('session-1', hashCommand('dir'));
    expect(reg.isCommandNameApproved('session-1', 'dir /b')).toBe(false);
    reg.dispose();
  });

  it('命令名级放行 TTL 过期后失效', async () => {
    const reg = new ApprovedCommandRegistry(20, false);
    reg.approve('session-1', hashCommand('dir'), 'dir');
    expect(reg.isCommandNameApproved('session-1', 'dir')).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    expect(reg.isCommandNameApproved('session-1', 'dir')).toBe(false);
    reg.dispose();
  });

  // B3（2026-10-30，issue #37）：审批签名收紧 —— 子命令 / 高危选项 / 目标路径
  it('B3：批准 `git status` 不覆盖 `git push --force`（指纹不同）', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    reg.approve('session-1', hashCommand('git status'), 'git status');
    expect(reg.isCommandNameApproved('session-1', 'git status')).toBe(true);
    expect(reg.isCommandNameApproved('session-1', 'git push --force')).toBe(
      false
    );
    expect(reg.isCommandNameApproved('session-1', 'git push')).toBe(false);
    reg.dispose();
  });

  it('B3：命令签名包含高危选项与目标路径（任一不同即重批）', () => {
    expect(commandApprovalSignature('git status')).not.toBe(
      commandApprovalSignature('git push --force')
    );
    expect(commandApprovalSignature('cat a/x.txt')).not.toBe(
      commandApprovalSignature('cat b/x.txt')
    );
    // 只读命令的"同名放行"语义保持不变（dir 不是子命令型 CLI）
    expect(commandApprovalSignature('dir /b x')).toBe(
      commandApprovalSignature('dir /b y')
    );
  });
});

/**
 * P1（issue #2511 / #2558）：git 全局选项与高危参数不得绕过危险判定 / 放行维度。
 *
 * - #2511：`git -C repo push --force …` 此前不以 `git push` 开头 ⇒ 判"非危险" ⇒
 *   可拿到会话级/前缀放行，且 `commandApprovalSignature` 把 `repo` 当子命令。
 * - #2558：签名不覆盖 `--force-with-lease` / `-D` / 目标分支，且 `isCommandNameApproved`
 *   未排除危险 git 命令 ⇒ 批准过一条即可放大到另一条。
 */
describe('P1 git 全局选项 / 高危参数（#2511 #2558）', () => {
  const KEY = 'FEATURE_BASH_APPROVAL_STRICT';
  const prev = process.env[KEY];
  beforeAll(() => {
    process.env[KEY] = 'false';
  });
  afterAll(() => {
    if (prev === undefined) delete process.env[KEY];
    else process.env[KEY] = prev;
  });

  it('#2511：带全局选项的危险 git 命令仍判危险（不提供会话级放行）', () => {
    for (const command of [
      'git -C repo push --force origin main',
      'git --attr-source HEAD push --force origin main',
      'git --git-dir=repo push origin main',
      'git -c core.pager=evil push origin main',
    ]) {
      expect(isDangerousApprovalCommand(command), command).toBe(true);
      expect(requiresApprovalDespiteSandbox(command), command).toBe(true);
      expect(isSessionToolAllowApplicable(command), command).toBe(false);
    }
  });

  it('#2511：审批签名取真实 git 子命令（不是全局选项的值）', () => {
    expect(
      commandApprovalSignature('git -C repo push --force origin main').split(
        '|'
      )[1]
    ).toBe('push');
    expect(
      commandApprovalSignature(
        'git --attr-source HEAD push --force origin main'
      ).split('|')[1]
    ).toBe('push');
  });

  it('#2558：签名区分强推变体与目标分支', () => {
    expect(commandApprovalSignature('git push origin main')).not.toBe(
      commandApprovalSignature('git push origin feature')
    );
    expect(commandApprovalSignature('git push origin main')).not.toBe(
      commandApprovalSignature('git push --force-with-lease origin main')
    );
    expect(commandApprovalSignature('git branch --list')).not.toBe(
      commandApprovalSignature('git branch -D main')
    );
  });

  it('#2558：危险 git 命令不走命令名级放行（签名相同也不放行）', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    // `-d` 与 `-D` 签名一致（标准化后同为 `d` + 目标 main），旧实现会放行
    reg.approve(
      'session-1',
      hashCommand('git branch -d main'),
      'git branch -d main'
    );
    expect(reg.isCommandNameApproved('session-1', 'git branch -D main')).toBe(
      false
    );
    reg.dispose();
  });
});

describe('A5 批准严格模式 BASH_APPROVAL_STRICT（2026-10-09 引入，2026-10-31 翻为默认开）', () => {
  const KEY = 'FEATURE_BASH_APPROVAL_STRICT';
  const prev = process.env[KEY];
  afterEach(() => {
    if (prev === undefined) delete process.env[KEY];
    else process.env[KEY] = prev;
  });

  it('默认开（安全基线）：命令名级放行被禁用，仅精确 hash 命中', () => {
    delete process.env[KEY];
    const reg = new ApprovedCommandRegistry(60_000, false);
    const hash = hashCommand('dir /b x');
    reg.approve('session-1', hash, 'dir /b x');
    expect(reg.isCommandNameApproved('session-1', 'dir /b y')).toBe(false);
    expect(reg.isApproved('session-1', hash)).toBe(true);
    reg.dispose();
  });

  it('灰度回退（FEATURE_BASH_APPROVAL_STRICT=false）：命令名级放行恢复', () => {
    process.env[KEY] = 'false';
    const reg = new ApprovedCommandRegistry(60_000, false);
    reg.approve('session-1', hashCommand('dir /b x'), 'dir /b x');
    expect(reg.isCommandNameApproved('session-1', 'dir /b y')).toBe(true);
    reg.dispose();
  });
});

/**
 * S1-1（2026-10-11）：审批身份绑定升级
 * - 哈希改 SHA-256（替代 djb2 32 位）
 * - 作用域绑定（cwd / 调用方 env 摘要 / 平台）：作用域不一致 ⇒ 不复用批准（fail-closed）
 * - 审批快照 + 能力摘要预留字段
 */
describe('S1-1 哈希强度与作用域绑定', () => {
  it('hashCommand 为 SHA-256 前 128 bit（32 位十六进制），且不同命令不同', () => {
    const h = hashCommand('rm -rf /tmp/abc');
    expect(h).toMatch(/^[0-9a-f]{32}$/);
    expect(hashCommand('rm -rf /tmp/abc')).toBe(h); // 确定性
    expect(hashCommand('rm -rf /tmp/abd')).not.toBe(h);
  });

  it('hashEnvForApproval：键序无关且稳定；空 env ⇒ undefined', () => {
    const a = hashEnvForApproval({ PATH: '/usr/bin', LANG: 'C' });
    const b = hashEnvForApproval({ LANG: 'C', PATH: '/usr/bin' });
    expect(a).toBeDefined();
    expect(a).toBe(b);
    expect(hashEnvForApproval({ PATH: '/usr/bin:evil' })).not.toBe(a);
    expect(hashEnvForApproval({})).toBeUndefined();
    expect(hashEnvForApproval(undefined)).toBeUndefined();
  });

  it('computeScopeDigest：同字段同摘要；字段变化即变化；空作用域 ⇒ undefined', () => {
    const s1 = { platform: 'win32', cwd: 'C:\\projA' };
    expect(computeScopeDigest(s1)).toBe(computeScopeDigest({ ...s1 }));
    expect(computeScopeDigest(s1)).not.toBe(
      computeScopeDigest({ ...s1, cwd: 'C:\\projB' })
    );
    expect(computeScopeDigest({})).toBeUndefined();
    expect(computeScopeDigest(undefined)).toBeUndefined();
  });

  it('作用域不一致 ⇒ 不复用批准（fail-closed）；一致 ⇒ 命中', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    const hash = hashCommand('echo scope-test');
    const scopeA = { platform: process.platform, cwd: 'C:\\projA' };
    reg.approve('session-1', hash, 'echo scope-test', { scope: scopeA });

    expect(reg.isApproved('session-1', hash, scopeA)).toBe(true);
    expect(
      reg.isApproved('session-1', hash, {
        platform: process.platform,
        cwd: 'C:\\projB',
      })
    ).toBe(false);
    // env 摘要不同 ⇒ 不命中
    expect(
      reg.isApproved('session-1', hash, { ...scopeA, envDigest: 'deadbeef' })
    ).toBe(false);
    reg.dispose();
  });

  it('记录未绑定作用域时，带 scope 查询 ⇒ 不命中（fail-closed）；不带 scope ⇒ 既有语义', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    const hash = hashCommand('echo legacy');
    reg.approve('session-1', hash, 'echo legacy'); // 旧路径：无作用域
    expect(
      reg.isApproved('session-1', hash, {
        platform: process.platform,
        cwd: 'C:\\projA',
      })
    ).toBe(false);
    expect(reg.isApproved('session-1', hash)).toBe(true);
    reg.dispose();
  });

  it('审批快照与能力摘要（预留）随批准记录落库', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    const hash = hashCommand('echo /tmp/x');
    reg.approve('session-1', hash, 'echo /tmp/x', {
      scope: { platform: process.platform },
      capabilityDigest: 'process.execute|filesystem.write',
      snapshot: {
        originalCommand: 'echo /tmp/x',
        normalizedCommand: 'echo /tmp/x',
        rewrites: ['/tmp → %TEMP%'],
      },
    });
    const entry = reg.getApprovalEntry('session-1', hash);
    expect(entry?.capabilityDigest).toBe('process.execute|filesystem.write');
    expect(entry?.snapshot?.originalCommand).toBe('echo /tmp/x');
    expect(entry?.snapshot?.rewrites).toEqual(['/tmp → %TEMP%']);
    expect(entry?.scopeDigest).toBeDefined();
    reg.dispose();
  });
});

/**
 * P2（2026-11-04，方案 §3.3）：任务档审批（`scopeKind='task'`）。
 *
 * 要防的漂移：长程任务的「本任务都允许」被当成「本会话都允许」——
 * 任务结束后（或换一个任务后）同类调用仍被静默放行。
 */
describe('P2 task 审批作用域', () => {
  it('任务档只在 taskId 一致时命中（不传/其他任务 ⇒ 不命中）', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    const hash = hashCommand('echo task-scope');
    reg.approve('session-1', hash, 'echo task-scope', {
      scopeKind: 'task',
      taskId: 'task-A',
    });
    expect(reg.isApproved('session-1', hash, undefined, 'task-A')).toBe(true);
    expect(reg.isApproved('session-1', hash, undefined, 'task-B')).toBe(false);
    expect(reg.isApproved('session-1', hash)).toBe(false);
    reg.dispose();
  });

  it('任务档不按 TTL 过期；clearTask 精确回收（不影响其他任务）', () => {
    const reg = new ApprovedCommandRegistry(20, false);
    const hashA = hashCommand('echo task-a');
    const hashB = hashCommand('echo task-b');
    reg.approve('session-1', hashA, undefined, {
      scopeKind: 'task',
      taskId: 'task-A',
    });
    reg.approve('session-1', hashB, undefined, {
      scopeKind: 'task',
      taskId: 'task-B',
    });
    expect(reg.getApprovalEntry('session-1', hashA)?.expiresAt).toBe(
      Number.POSITIVE_INFINITY
    );
    expect(reg.clearTask('task-A')).toBe(1);
    expect(reg.isApproved('session-1', hashA, undefined, 'task-A')).toBe(false);
    expect(reg.isApproved('session-1', hashB, undefined, 'task-B')).toBe(true);
    reg.dispose();
  });

  it('缺 taskId 的任务档降级为 once（fail-closed，不做永久放行）', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    const hash = hashCommand('echo no-task');
    reg.approve('session-1', hash, undefined, { scopeKind: 'task' });
    const entry = reg.getApprovalEntry('session-1', hash);
    expect(entry?.scopeKind).toBe('once');
    expect(entry?.taskId).toBeUndefined();
    expect(reg.isApproved('session-1', hash)).toBe(true);
    reg.dispose();
  });

  it('命令名级放行同样受任务档约束', () => {
    process.env.FEATURE_BASH_APPROVAL_STRICT = 'false';
    try {
      const reg = new ApprovedCommandRegistry(60_000, false);
      reg.approve('session-1', hashCommand('dir /b x'), 'dir /b x', {
        scopeKind: 'task',
        taskId: 'task-A',
      });
      expect(reg.isCommandNameApproved('session-1', 'dir /b y', 'task-A')).toBe(
        true
      );
      expect(reg.isCommandNameApproved('session-1', 'dir /b y', 'task-B')).toBe(
        false
      );
      expect(reg.isCommandNameApproved('session-1', 'dir /b y')).toBe(false);
      reg.dispose();
    } finally {
      delete process.env.FEATURE_BASH_APPROVAL_STRICT;
    }
  });
});

/**
 * 2026-11-25 真机 `session_mww2f7qtf0e2b83018`：
 * 「本会话内，此工具都允许」曾按首 token 取前缀 —— 批一条 `cd "E:\\..." & python -c step1`
 * 后，`cd "C:\\Temp" & python -c step2` 零审批执行（cd 是壳内建，前缀等价于任意 cd 命令）。
 * 危险命令（`git push`）同样不得写入会话前缀。
 */
describe('会话级工具放行：壳内建/危险命令不写前缀（2026-11-25）', () => {
  it('cd 复合命令不覆盖其它 cd 复合命令；只读仍放行', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    reg.allowToolForSession(
      's-1',
      'bash',
      'cd "E:\\PY\\Documents\\CODES\\PY_APP" & python -c "print(1)"'
    );

    expect(
      reg.isCommandAllowedForSession(
        's-1',
        'bash',
        'cd "C:\\Temp" & python -c "print(2)"'
      )
    ).toBe(false);
    // 只读命令仍由 session allow 覆盖（既有语义不变）
    expect(reg.isCommandAllowedForSession('s-1', 'bash', 'dir /b')).toBe(true);
    reg.dispose();
  });

  it('git push 不进入会话前缀（--force 不被连带放行）', () => {
    const reg = new ApprovedCommandRegistry(60_000, false);
    reg.allowToolForSession('s-1', 'bash', 'git push origin main');

    expect(
      reg.isCommandAllowedForSession(
        's-1',
        'bash',
        'git push --force origin main'
      )
    ).toBe(false);
    expect(
      reg.isCommandAllowedForSession('s-1', 'bash', 'git push origin main')
    ).toBe(false);
    reg.dispose();
  });
});
