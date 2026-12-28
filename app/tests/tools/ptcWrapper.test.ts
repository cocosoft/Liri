/**
 * PTC wrapper 协议（Phase 1）：tools.*、inspect、自动 done、错误码、截断。
 *
 * 直接 spawn 当前 Bun 运行时执行 wrapper（绕过平台沙箱，专注协议正确性）。
 */
import * as bunTestRuntime from 'bun:test';
import { afterEach, describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  prepareRunDir,
  runRpcChildProcess,
} from '@openliri/tool-code/CodeRunner/CrossPlatformRunner';
import { CodeRunnerBridge } from '@openliri/tool-code/CodeRunner/RuntimeBridge';

const dirs: string[] = [];

// 真实子进程 + Windows 启动开销：默认 5s 小于 runRpcChildProcess 的 10s 超时
(
  bunTestRuntime as unknown as {
    setDefaultTimeout?: (ms: number) => void;
  }
).setDefaultTimeout?.(20000);

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function makeTempRoot(): string {
  const dir = join(
    tmpdir(),
    `liri-ptc-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  dirs.push(dir);
  return dir;
}

async function runWrapper(options: {
  code: string;
  toolNames: string[];
  executeTool?: (
    name: string,
    args: Record<string, unknown>
  ) => Promise<{
    ok: boolean;
    result?: unknown;
    error?: string;
    errorCode?: string;
  }>;
}) {
  const tempRoot = makeTempRoot();
  const sessionId = 'ptc-wrapper-test';
  const { runDir, wrapperPath } = await prepareRunDir({
    sessionId,
    code: options.code,
    tempRoot,
    ptc: { toolNames: options.toolNames },
  });
  const bridge = new CodeRunnerBridge({
    sessionId,
    executeTool:
      options.executeTool ??
      (async () => ({ ok: true, result: { content: 'hello' } })),
    readContext: async () => ({ unavailable: true }),
    writeEvent: async () => undefined,
    toolWhitelist: new Set(options.toolNames),
  });
  const child = spawn(process.execPath, ['run', wrapperPath, 'user.ts'], {
    cwd: runDir,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return await runRpcChildProcess(child, { bridge, timeoutMs: 10_000 });
}

describe('PTC wrapper 协议', () => {
  it('tools.<name> 调 pinned 工具 + inspect 输出 + 程序自然结束自动 done', async () => {
    const res = await runWrapper({
      code: `
        const r = await tools.file_read({ file_path: 'a.txt' });
        inspect(r, { n: 2 });
      `,
      toolNames: ['file_read'],
    });
    expect(res.status).toBe('completed');
    expect(res.ptcOutput).toContain('hello');
    expect(res.ptcOutput).toContain('"n": 2');
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]).toMatchObject({ name: 'file_read', ok: true });
  });

  it('工具失败 ⇒ tools.<name> reject 带 code/toolName，可被 try/catch', async () => {
    const res = await runWrapper({
      code: `
        try {
          await tools.file_write({ path: '/ws/a.txt', content: 'x' });
        } catch (e) {
          inspect(e.code, e.toolName, e.message);
        }
      `,
      toolNames: ['file_write'],
      executeTool: async () => ({
        ok: false,
        error: 'needs approval',
        errorCode: 'APPROVAL_REQUIRED',
      }),
    });
    expect(res.status).toBe('completed');
    expect(res.ptcOutput).toContain('APPROVAL_REQUIRED');
    expect(res.ptcOutput).toContain('file_write');
    expect(res.ptcOutput).toContain('needs approval');
  });

  it('未在 pinned 的工具不暴露（typeof tools.secret === undefined）', async () => {
    const res = await runWrapper({
      code: `inspect(typeof tools.secret);`,
      toolNames: ['file_read'],
    });
    expect(res.status).toBe('completed');
    expect(res.ptcOutput).toBe('undefined');
  });

  it('inspect 归一化 Error / BigInt / 循环引用 / undefined 不抛错', async () => {
    const res = await runWrapper({
      code: `
        const o = { a: 1 };
        o.self = o;
        inspect(new Error('boom'), 10n, undefined, o, { n: undefined });
      `,
      toolNames: [],
    });
    expect(res.status).toBe('completed');
    expect(res.ptcOutput).toContain('Error: boom');
    expect(res.ptcOutput).toContain('10n');
    expect(res.ptcOutput).toContain('[Circular]');
    expect(res.ptcOutput).toContain('undefined');
  });

  it('inspect 超 50k 截断并标记 ptcTruncated', async () => {
    const res = await runWrapper({
      code: `inspect('x'.repeat(60000));`,
      toolNames: [],
    });
    expect(res.status).toBe('completed');
    expect(res.ptcTruncated).toBe(true);
    expect((res.ptcOutput ?? '').length).toBeLessThanOrEqual(50_000);
  });

  it('50 次子调用只回一条 inspect 摘要（中间值不进上下文）', async () => {
    const res = await runWrapper({
      code: `
        let n = 0;
        for (let i = 0; i < 50; i++) {
          const r = await tools.file_read({ file_path: String(i) });
          if (r && r.content === 'hello') n++;
        }
        inspect({ n });
      `,
      toolNames: ['file_read'],
    });
    expect(res.status).toBe('completed');
    expect(res.ptcOutput).toContain('"n": 50');
    expect(res.ptcOutput).not.toContain('hello');
    expect(res.toolCalls).toHaveLength(50);
    expect(res.toolCalls.every((c) => c.ok)).toBe(true);
  });

  it('子调用 args 必须为对象 ⇒ tools.* 与 callTool 均返回 INVALID_ARGS', async () => {
    const viaRuntime = await runWrapper({
      code: `const r = await __liriRuntime.callTool('file_read', 'bad'); inspect(r.errorCode);`,
      toolNames: ['file_read'],
    });
    expect(viaRuntime.status).toBe('completed');
    expect(viaRuntime.ptcOutput).toBe('INVALID_ARGS');

    const viaTools = await runWrapper({
      code: `
        try {
          await tools.file_read('bad');
        } catch (e) {
          inspect(e.code);
        }
      `,
      toolNames: ['file_read'],
    });
    expect(viaTools.status).toBe('completed');
    expect(viaTools.ptcOutput).toBe('INVALID_ARGS');

    const falsyTools = await runWrapper({
      code: `
        try {
          await tools.file_read(0);
        } catch (e) {
          inspect(e.code);
        }
      `,
      toolNames: ['file_read'],
    });
    expect(falsyTools.status).toBe('completed');
    expect(falsyTools.ptcOutput).toBe('INVALID_ARGS');

    const falsyRuntime = await runWrapper({
      code: `const r = await __liriRuntime.callTool('file_read', false); inspect(r.errorCode);`,
      toolNames: ['file_read'],
    });
    expect(falsyRuntime.status).toBe('completed');
    expect(falsyRuntime.ptcOutput).toBe('INVALID_ARGS');
    // 2026-12-26（Phase 31）：本用例起 4 个 Python 子进程（~5s）；默认 5s 超时
    // 在满载回归下必抖动，放宽至 20s（断言不变）。
  }, 20_000);

  it('排除工具经 __liriRuntime.callTool 也返回 TOOL_NOT_CALLABLE_IN_PTC', async () => {
    const res = await runWrapper({
      code: `const r = await __liriRuntime.callTool('ask_user_question', {}); inspect(r.errorCode);`,
      toolNames: [],
    });
    expect(res.status).toBe('completed');
    expect(res.ptcOutput).toBe('TOOL_NOT_CALLABLE_IN_PTC');
  });
});
