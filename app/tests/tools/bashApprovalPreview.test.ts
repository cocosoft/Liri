// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * bash 发卡前可执行性预检（Q1，2026-11-30）
 *
 * 真机 `session_mx1oo7p87e3cdfc741`：`for` 命令被工具级审批发卡 → 用户批准 → 重放仍被
 * 白名单硬拦截。本用例锁两件事：
 * ① 注定被硬拦截的写法（`for` / `if` / 壳包裹 PowerShell）⇒ 预检返回拦截；
 * ② 正常命令 ⇒ 预检放行（`null`），不得误伤。
 */
import { describe, expect, it } from 'bun:test';

import {
  previewBashApproval,
  previewBashApprovalBlock,
} from '@openliri/tool-runtime/bash/approvalPreview';

describe('previewBashApproval：注定被硬拦截的命令', () => {
  it('cmd 批处理 for（真机事故命令）⇒ 拦截并点名 for', () => {
    const block = previewBashApproval({
      command: 'for %d in (app packages) do @echo %d',
    });
    expect(block).not.toBeNull();
    expect(block?.message).toContain('不在允许列表中');
    expect(block?.message).toContain('for');
    expect(block?.failureKind).toBe('safety_blocked');
  });

  it('未知下载命令 ⇒ 提示 web_fetch saveToFile（会话 2：curl 被拒 6 次）', () => {
    const block = previewBashApproval({
      command: 'curl -sL -o out.jpg https://example.com/a.jpg',
    });
    expect(block?.message).toContain('saveToFile');
    // 2026-12-07：本机/回环探测的替代必须是 http_probe（web_fetch 会按 SSRF 拒绝回环）
    expect(block?.message).toContain('http_probe');
  });

  // 2026-12-01（全量会话复查 §7-1）：该形态 24 次被拦，通用替代对"批处理循环"无指导 ⇒
  // 补可照抄的逐目录展开写法（循环体等价于任意命令串联，不能整体放行）
  // 2026-12-04（跨平台 CI）：下面两条是 **Windows 批处理/PowerShell 语法**。
  // Linux/macOS CI 实测先命中路径安全门（`路径安全检查失败: 禁止访问系统敏感目录`），
  // 与"批处理循环/壳包裹"提示无关；平台语义不同 ⇒ 仅在 Windows 断言。
  it.skipIf(process.platform !== 'win32')(
    'cmd 批处理 for ⇒ 给出逐目录展开的等价写法',
    () => {
      const block = previewBashApproval({
        command:
          'for %d in (app client) do @(git ls-files "%d/*" | find /c /v "")',
      });
      expect(block?.message).toContain('批处理循环');
      expect(block?.message).toContain('git ls-files app | find /c /v ""');
    }
  );

  // 2026-12-07（近期会话）：沙箱初始化提示让用户执行 icacls，模型却反复尝试 ⇒ 明确边界。
  it.skipIf(process.platform !== 'win32')(
    'icacls 白名单拒绝 ⇒ 明示只能由用户执行',
    () => {
      const block = previewBashApproval({
        command: 'icacls "C:\\temp" /setintegritylevel (OI)(CI)Medium',
      });
      expect(block?.message).toContain('只能由');
      expect(block?.message).toContain('不要重试');
    }
  );

  it('非 for 的白名单外命令不带批处理循环提示', () => {
    const block = previewBashApproval({ command: 'reg query HKLM' });
    expect(block).not.toBeNull();
    expect(block?.message).not.toContain('批处理循环');
  });

  // 2026-12-05（真机 `session_mx85x4itb823d8bc4c`）：`pwd; echo "---"; ls` 的只读
  // 串联已由分析器逐段放行，但白名单把首词取成 `pwd;` ⇒ 误拒。基命令派生剥离尾分隔符后放行。
  it('只读串联的首词粘着分号（pwd;）⇒ 不再误判为未知命令', () => {
    const block = previewBashApproval({ command: 'pwd; echo "---"; ls' });
    if (block) {
      expect(block.message).not.toContain('"pwd;"');
    }
  });

  // 2026-12-05：删除类命令（del / rmdir）被白名单拒时，替代写法必须**可执行**
  // （此前只给 web_fetch / file_read / where，对"删除"没有任何指导）。
  it('删除类命令被拒 ⇒ 指向 ask_user_question / file_write', () => {
    const block = previewBashApproval({ command: 'del x.txt' });
    expect(block).not.toBeNull();
    expect(block?.message).toContain('ask_user_question');
    expect(block?.message).toContain('file_write');
  });

  it('cmd if/else 复合语句 ⇒ 拦截', () => {
    const block = previewBashApproval({
      command: 'if exist "C:\\tmp" (echo YES) else (echo NO)',
    });
    expect(block).not.toBeNull();
    expect(block?.failureKind).toBe('safety_blocked');
  });

  // 同上：Windows 专用语法 ⇒ 仅在 Windows 断言
  it.skipIf(process.platform !== 'win32')(
    '壳包裹 PowerShell ⇒ 拦截并给出直写建议',
    () => {
      const block = previewBashApprovalBlock({
        command:
          'cmd /c powershell -Command "Remove-Item -Recurse -Force C:\\x"',
      });
      expect(block).not.toBeNull();
      expect(String(block?.data ?? '')).toContain('禁止用壳包裹 PowerShell');
    }
  );
});

describe('previewBashApproval：可执行命令不得误伤', () => {
  it('白名单命令（git status）⇒ null', () => {
    expect(previewBashApproval({ command: 'git status' })).toBeNull();
  });

  it('无 command / 空白 ⇒ null（不建卡也不拦截）', () => {
    expect(previewBashApproval({})).toBeNull();
    expect(previewBashApproval({ command: '   ' })).toBeNull();
  });
});

/**
 * S3/A1（2026-11-30）：预检面覆盖**全部不可豁免硬拦截**。
 *
 * 修复前只跑「白名单 + 沙箱」⇒ 下列命令预检返回 null、发卡；用户批准后重放
 * 被路径门 / 分析器 deny 否决（审批白点）。真机 app.log 81 条去重拦截样本中，
 * `find … -exec` / `sort -o` / `cat /etc/...` / `-EncodedCommand` 均属此类。
 */
describe('previewBashApproval：不可豁免硬拦截全部预检（S3/A1）', () => {
  it('只读参数禁区（find -exec / sort -o）⇒ 预检拦截', () => {
    for (const command of [
      'find . -exec node evil.js +',
      'sort -o out.txt in.txt',
    ]) {
      const block = previewBashApproval({ command });
      expect(block).not.toBeNull();
      expect(block?.failureKind).toBe('safety_blocked');
    }
  });

  it('路径安全（/etc、/var 等系统目录）⇒ 预检拦截', () => {
    for (const command of ['cat /etc/passwd', 'cat /var/log/app.log']) {
      const block = previewBashApproval({ command });
      expect(block).not.toBeNull();
      expect(block?.message).toContain('路径安全检查失败');
    }
  });

  it('不可静态检查的 PowerShell 内层脚本 ⇒ 预检拦截', () => {
    const block = previewBashApproval({
      command: 'powershell -EncodedCommand AAAA',
    });
    expect(block).not.toBeNull();
    expect(block?.message).toContain('无法静态检查');
  });

  it('可审批的 ask 形态不得被预检吞掉（批准后确实能执行）', () => {
    for (const command of [
      'node -e "console.log(1)"',
      'powershell -Command "Get-ChildItem ."',
    ]) {
      expect(previewBashApproval({ command })).toBeNull();
    }
  });

  it('只读命令仍不误伤', () => {
    for (const command of ['git ls-files', 'echo hello', 'node -v']) {
      expect(previewBashApproval({ command })).toBeNull();
    }
  });
});

describe('注册表接线', () => {
  it('BashTool 模块加载即注册预检（执行层按工具名查表，不直连工具子目录）', async () => {
    const { getApprovalPreview } =
      await import('@openliri/tool-runtime/approvalPreviewRegistry');
    await import('@openliri/tool-runtime/bash/BashTool');

    const preview = getApprovalPreview('bash');
    expect(typeof preview).toBe('function');
    expect(preview?.({ command: 'for %d in (a) do @echo %d' })).not.toBeNull();
    expect(preview?.({ command: 'git status' })).toBeNull();
  });
});
