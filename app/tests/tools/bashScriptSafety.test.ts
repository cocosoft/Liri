// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * R-06（2026-12-05，事故 `session_mxa7h10r0a91d1ba17`）：解释器执行脚本前的破坏性内容门。
 *
 * 锁三件事：
 *  ① 只对「解释器 + 脚本文件」形态取内容（`node -e` 这类内联代码不读文件）；
 *  ② 高置信组合才命中（ACL 操作 / 破坏性写 + 控制面路径 / 破坏性写 + 目录枚举）；
 *  ③ 命中 ⇒ `requireApproval`（转人工确认），不是静默放行。
 */

import { beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ApprovalScope,
  ApprovalSnapshot,
} from '@openliri/infra/permission';
import {
  checkScriptExecutionSafety,
  extractScriptTargets,
  MAX_PROBE_SCRIPTS_PER_SESSION,
  resetProbeScriptBudgetForTest,
  scanScriptContent,
} from '@openliri/tool-runtime/bash/bashScriptSafety';

const approvalScope: ApprovalScope = {
  platform: process.platform,
  cwd: process.cwd(),
  envDigest: '',
};

const approvalSnapshot: ApprovalSnapshot = {
  originalCommand: '',
  normalizedCommand: '',
  rewrites: [],
};

function tempScript(content: string, name: string = 'probe.ts'): string {
  const dir = mkdtempSync(join(tmpdir(), 'bash-script-safety-'));
  const file = join(dir, name);
  writeFileSync(file, content, 'utf8');
  return file;
}

beforeEach(() => {
  resetProbeScriptBudgetForTest();
});

describe('R-06 脚本目标提取', () => {
  // 以当前平台的 cwd 为基准：POSIX 绝对路径同样以 `/` 开头，不能拿 `C:\ws` 跨平台断言。
  const cwd = process.cwd();

  it('`bun run x.ts` / `node x.js` / `cmd /c x.bat`（相对路径按 cwd 解析）', () => {
    expect(extractScriptTargets('bun run output/probe.ts', cwd)).toEqual([
      join(cwd, 'output', 'probe.ts'),
    ]);
    expect(extractScriptTargets('node output/probe.js', cwd)).toEqual([
      join(cwd, 'output', 'probe.js'),
    ]);
    expect(extractScriptTargets('cmd /c probe.bat', cwd)).toEqual([
      join(cwd, 'probe.bat'),
    ]);
    // 带盘符的 Windows 绝对路径只在 Windows 具备 `isAbsolute` 语义
    if (process.platform === 'win32') {
      expect(
        extractScriptTargets(
          'pwsh -NoProfile -File C:\\ws\\probe.ps1',
          'C:\\ws'
        )
      ).toEqual(['C:\\ws\\probe.ps1']);
    }
  });

  it('内联代码 / 非解释器命令 / 无脚本扩展名 ⇒ 不取目标', () => {
    expect(extractScriptTargets('node -e "console.log(1)"', cwd)).toEqual([]);
    expect(extractScriptTargets('git status', cwd)).toEqual([]);
    expect(extractScriptTargets('bun test tests/a.test.ts', cwd)).toEqual([
      join(cwd, 'tests', 'a.test.ts'),
    ]);
  });
});

describe('R-06 破坏性内容判定', () => {
  it('事故形态：枚举 + 写入 + 控制面路径 ⇒ 命中', () => {
    const content = `
      import { readdirSync, writeFileSync } from 'node:fs';
      const A = 'C:\\\\Users\\\\csdnc\\\\.pyapp';
      for (const name of readdirSync(A)) {
        writeFileSync(A + '\\\\' + name, 'x');
      }
    `;
    const reasons = scanScriptContent(content);
    expect(reasons.some((reason) => reason.includes('.pyapp'))).toBe(true);
    expect(reasons.some((reason) => reason.includes('目录枚举'))).toBe(true);
  });

  it('ACL / 权限操作 ⇒ 命中（即使没有写文件 API）', () => {
    expect(
      scanScriptContent(
        'spawnSync("icacls", [dir, "/setintegritylevel", "Low"])'
      ).length
    ).toBeGreaterThan(0);
    expect(
      scanScriptContent('Remove-Item -Recurse -Force C:\\x').length
    ).toBeGreaterThan(0);
  });

  it('普通构建脚本（写项目文件、无敏感组合）⇒ 不命中', () => {
    expect(
      scanScriptContent(
        "writeFileSync('dist/out.json', JSON.stringify({ ok: true }))"
      )
    ).toEqual([]);
  });
});

describe('R-06 门禁结果', () => {
  it('命中 ⇒ requireApproval，并在 metadata 指明文件与原因', () => {
    const file = tempScript(
      `
      import { writeFileSync, readdirSync } from 'node:fs';
      const root = 'C:\\\\Users\\\\u\\\\.pyapp';
      for (const name of readdirSync(root)) writeFileSync(root + '\\\\' + name, 'x');
      `
    );
    const result = checkScriptExecutionSafety({
      command: `bun run "${file}"`,
      approvalScope,
      approvalSnapshot,
    });
    expect(result?.requireApproval).toBe(true);
    expect(result?.metadata?.['reason']).toBe('script_destructive');
    expect(result?.metadata?.['files']).toContain(file);
  });

  it('已批准（bypassAsk）⇒ 不重复弹卡', () => {
    const file = tempScript(
      "writeFileSync('C:\\\\Users\\\\u\\\\.pyapp\\\\.env', 'x')"
    );
    const result = checkScriptExecutionSafety({
      command: `bun run "${file}"`,
      isApproved: true,
      approvalScope,
      approvalSnapshot,
    });
    expect(result).toBeNull();
  });

  it('安全脚本 ⇒ null（不干扰正常执行）', () => {
    const file = tempScript("console.log('ok')");
    const result = checkScriptExecutionSafety({
      command: `bun run "${file}"`,
      approvalScope,
      approvalSnapshot,
    });
    expect(result).toBeNull();
  });

  it('同一会话执行超过上限的探针脚本 ⇒ 硬拦截（R-07）', () => {
    const sessionId = 'session-probe-budget';
    for (let i = 0; i <= MAX_PROBE_SCRIPTS_PER_SESSION; i++) {
      const file = tempScript("console.log('probe')");
      const result = checkScriptExecutionSafety({
        command: `bun run "${file}"`,
        sessionId,
        approvalScope,
        approvalSnapshot,
      });
      if (i < MAX_PROBE_SCRIPTS_PER_SESSION) {
        expect(result).toBeNull();
      } else {
        expect(result?.failureKind).toBe('safety_blocked');
        expect(result?.metadata?.['reason']).toBe('probe_script_budget');
      }
    }
  });

  it('普通脚本不计入探针预算', () => {
    const sessionId = 'session-normal-budget';
    for (let i = 0; i <= MAX_PROBE_SCRIPTS_PER_SESSION; i++) {
      const file = tempScript("console.log('ok')", `normal-${i}.ts`);
      const result = checkScriptExecutionSafety({
        command: `bun run "${file}"`,
        sessionId,
        approvalScope,
        approvalSnapshot,
      });
      expect(result).toBeNull();
    }
  });
});
