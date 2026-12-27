/**
 * 2026-12-08：Windows cmd 下 POSIX 工具**执行前预检**。
 *
 * 真机 `session_mxene16h360a2fef4b`：`bun test | tail -40` 连续 3 次白跑
 *（失败后才给等价写法）。本组钉住：
 *  - `tail/head/wc/...` 在 win32 下预检命中；
 *  - `mkdir` 是 cmd 自带，不拦截；
 *  - 非 win32 不拦截；
 *  - `execute` 命中后直接返回 env_unavailable，不进入真实执行。
 */
import { describe, expect, it, spyOn } from 'bun:test';

import { findUnavailablePosixOnCmd } from '@openliri/tool-runtime/bash/cmdBuiltinHint';
import { BashTool } from '@openliri/tool-runtime/bash/BashTool';
import { ApprovedCommandRegistry } from '@openliri/infra/permission/ApprovedCommandRegistry';
import type { ToolUseContext } from '../../src/tools/types/Tool.js';

function makeContext(): ToolUseContext {
  return {
    sessionId: 'sess-posix-preflight',
    options: {} as ToolUseContext['options'],
    abortController: new AbortController(),
    readFileState: {},
    // 2026-12-26（Phase 31）：本组用例验证 POSIX-on-cmd 预检；需先通过安全门
    // ask 层（autoApproved 仅跳过 ask，硬拦截照跑），否则会先返回 permission_denied。
    policyContext: { autoApproved: true },
  } as unknown as ToolUseContext;
}

describe('findUnavailablePosixOnCmd（执行前预检）', () => {
  it('win32：管道末段 tail 命中', () => {
    expect(
      findUnavailablePosixOnCmd('cd app && bun test | tail -40', 'win32')
    ).toMatchObject({ token: 'tail' });
  });

  it('win32：xargs / tee 命中', () => {
    expect(
      findUnavailablePosixOnCmd('echo a | xargs echo', 'win32')
    ).toMatchObject({ token: 'xargs' });
    expect(
      findUnavailablePosixOnCmd('echo a | tee out.txt', 'win32')
    ).toMatchObject({ token: 'tee' });
  });

  it('win32：mkdir 是 cmd 自带，不拦截', () => {
    expect(findUnavailablePosixOnCmd('mkdir out', 'win32')).toBeNull();
  });

  it('非 win32：不拦截', () => {
    expect(
      findUnavailablePosixOnCmd('bun test | tail -40', 'linux')
    ).toBeNull();
  });

  it('win32：正常命令不命中', () => {
    expect(findUnavailablePosixOnCmd('git status --short', 'win32')).toBeNull();
  });

  // 2026-12-14（真机 `session_mxmvk5wz36185d0a62`）：`python -c "…; ps=[…]; …"` 里
  // 引号内的 `;` 被当命令分隔符，段首 `ps` 命中等价表 ⇒ 命令未执行却被判 env_unavailable，
  // 模型因此改去写临时脚本（触发 file_write + bash 串行审批）。
  it('win32：引号内的分号不是命令分隔符（python -c 里的 ps= 不拦截）', () => {
    const cmd =
      'python -c "import docx, sys; d=docx.Document(r\'C:\\x.docx\'); ps=[p.text.strip() for p in d.paragraphs]; print(len(ps))"';
    expect(findUnavailablePosixOnCmd(cmd, 'win32')).toBeNull();
  });

  it('win32：引号内的管道不是命令分隔符（powershell -Command 里的 | 不拦截）', () => {
    expect(
      findUnavailablePosixOnCmd(
        'powershell -Command "Get-Process | Where-Object { $_.Name -eq \'bun\' }"',
        'win32'
      )
    ).toBeNull();
  });

  it('win32：引号外的真实段仍照常命中（不该因引号感知而漏检）', () => {
    expect(
      findUnavailablePosixOnCmd('echo "a;b|c" && ps aux', 'win32')
    ).toMatchObject({ token: 'ps' });
  });
});

describe('BashTool 预检：不 spawn', () => {
  it('win32 下 tail 预检直接失败，不进入执行', async () => {
    if (process.platform !== 'win32') return;
    const reg = new ApprovedCommandRegistry(60_000, false);
    try {
      const tool = new BashTool(reg);
      const execSpy = spyOn(
        tool as unknown as {
          runCommandAndBuildResult: (p: unknown) => Promise<unknown>;
        },
        'runCommandAndBuildResult'
      );
      const result = await tool.execute(
        { command: 'bun test 2>&1 | tail -40' },
        makeContext()
      );

      expect(result.failureKind).toBe('env_unavailable');
      expect(String(result.error)).toContain('tail');
      // P1-2（2026-12-08）：不止报"没有 tail"，还要说明输出已自动截断（不必再管道截取）
      expect(String(result.error)).toContain('输出已自动截断');
      expect(execSpy).not.toHaveBeenCalled();
      execSpy.mockRestore();
    } finally {
      reg.dispose();
    }
  });
});
