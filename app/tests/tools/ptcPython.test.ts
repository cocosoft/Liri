/**
 * PTC Python 入口（Phase 3 · opt-in）：
 * - 静态校验（禁止 import / 危险内置 / dunder）；
 * - Python 运行时解析（env override / 候选 / fail-closed）；
 * - wrapper 协议（tools.* 同步调用、错误码、inspect、自动 done）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { validatePythonPtcCode } from '@openliri/tool-code/CodeRunner/pythonValidation';
import { resolvePythonRuntime } from '@openliri/tool-code/CodeRunner/pythonRuntime';
import {
  prepareRunDir,
  runRpcChildProcess,
} from '@openliri/tool-code/CodeRunner/CrossPlatformRunner';
import { CodeRunnerBridge } from '@openliri/tool-code/CodeRunner/RuntimeBridge';
import {
  CodeRunnerTool,
  configureCodeRunner,
} from '@openliri/tool-code/CodeRunner/CodeRunnerTool';
import { configManager } from '@openliri/infra/config';
import { getToolRegistry } from '../../src/tools/ToolRegistry';
import type { Tool } from '../../src/tools/types';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Python PTC 静态校验', () => {
  it('允许无 import 的安全程序', () => {
    const res = validatePythonPtcCode(`
total = 0
for i in range(3):
    total += i
inspect({"total": total})
`);
    expect(res.ok).toBe(true);
    expect(res.scanStatus).toBe('skipped');
  });

  it('拒绝 import / dunder / 危险内置', () => {
    expect(validatePythonPtcCode('import os\n').ok).toBe(false);
    expect(validatePythonPtcCode('from pathlib import Path\n').ok).toBe(false);
    expect(validatePythonPtcCode('x = ().__class__\n').ok).toBe(false);
    expect(validatePythonPtcCode('open("a.txt")\n').ok).toBe(false);
    expect(validatePythonPtcCode('eval("1+1")\n').ok).toBe(false);
    const res = validatePythonPtcCode('import os\nx = open("a")\n');
    expect(res.issues.length).toBeGreaterThanOrEqual(2);
  });
});

describe('Python 运行时解析', () => {
  it('env override 优先；候选 probe 依次尝试；缺失 fail-closed', async () => {
    const ok = await resolvePythonRuntime({
      env: { LIRI_PYTHON_RUNTIME: 'C:\\py\\python.exe' },
      platform: 'win32',
      probe: async (p) => ({
        available: p === 'C:\\py\\python.exe',
        readPaths: [],
      }),
    });
    expect(ok.available).toBe(true);
    expect(ok.path).toBe('C:\\py\\python.exe');
    expect(ok.source).toBe('override');

    const bad = await resolvePythonRuntime({
      env: { LIRI_PYTHON_RUNTIME: 'C:\\missing\\python.exe' },
      platform: 'win32',
      probe: async () => ({ available: false, readPaths: [] }),
    });
    expect(bad.available).toBe(false);

    const fallback = await resolvePythonRuntime({
      env: {},
      platform: 'linux',
      probe: async (p) => ({
        available: p === 'python',
        readPaths: ['/usr/lib/python3'],
      }),
      resolveExecutable: (p) => p,
    });
    expect(fallback.available).toBe(true);
    expect(fallback.path).toBe('python');
    expect(fallback.readPaths).toContain('/usr/lib/python3');

    // 裸命令解析为绝对路径（防 Linux Landlock 用 dirname('.') 误放行宿主 cwd）
    const absolute = await resolvePythonRuntime({
      env: {},
      platform: 'linux',
      probe: async (p) => ({ available: p === 'python3' }),
      resolveExecutable: (p) =>
        p === 'python3' ? '/usr/bin/python3' : null,
    });
    expect(absolute.available).toBe(true);
    expect(absolute.path).toBe('/usr/bin/python3');
  });
});

describe('Python PTC wrapper 协议（本机有 python 时执行）', () => {
  it('tools.* 同步调用 + inspect + 错误码', async () => {
    const py = await resolvePythonRuntime();
    if (!py.available || !py.path) return;

    const dir = join(
      tmpdir(),
      `liri-ptc-py-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    dirs.push(dir);
    const sessionId = 'ptc-python-test';
    const { runDir, wrapperPath, userScriptPath } = await prepareRunDir({
      sessionId,
      code: `
r = tools.file_read({"file_path": "a.txt"})
inspect(r)
try:
    tools.file_write({"path": "a", "content": "x"})
except Exception as e:
    inspect(e.code)
`,
      tempRoot: dir,
      language: 'python',
      ptc: { toolNames: ['file_read', 'file_write'] },
    });
    const bridge = new CodeRunnerBridge({
      sessionId,
      executeTool: async (name) =>
        name === 'file_read'
          ? { ok: true, result: { content: 'hello-py' } }
          : {
              ok: false,
              error: 'needs approval',
              errorCode: 'APPROVAL_REQUIRED',
            },
      readContext: async () => ({ unavailable: true }),
      writeEvent: async () => undefined,
      toolWhitelist: new Set(['file_read', 'file_write']),
    });
    const child = spawn(py.path, [wrapperPath, userScriptPath], {
      cwd: runDir,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const res = await runRpcChildProcess(child, { bridge, timeoutMs: 10_000 });
    expect(res.status).toBe('completed');
    expect(res.ptcOutput).toContain('hello-py');
    expect(res.ptcOutput).toContain('APPROVAL_REQUIRED');
    expect(res.toolCalls).toHaveLength(2);
  }, 20_000);

  it('code_run(language=python) 端到端：校验 + 运行时 + 子调用端口', async () => {
    const py = await resolvePythonRuntime();
    if (!py.available || !py.path) return;

    const registry = getToolRegistry();
    const name = 'file_read';
    const added = !registry.getTool(name);
    if (added) {
      registry.registerTool({
        name,
        description: name,
        params: [],
        isConcurrencySafe: () => true,
        getInfo: () => ({
          name,
          description: name,
          enabled: true,
          params: [],
          concurrencySafe: true,
        }),
      } as unknown as Tool);
    }
    const originalPtc = process.env['FEATURE_CODE_MODE_PTC'];
    const originalPython = process.env['FEATURE_CODE_MODE_PTC_PYTHON'];
    const originalSandbox = configManager.getValue<boolean>(
      'sandbox.landlock.enabled'
    );
    process.env['FEATURE_CODE_MODE_PTC'] = 'true';
    process.env['FEATURE_CODE_MODE_PTC_PYTHON'] = 'true';
    configManager.setValue('sandbox.landlock.enabled', false);
    configureCodeRunner({
      executeSubTool: async () => ({
        ok: true,
        result: { content: 'hello-tool' },
      }),
    });
    try {
      const tool = new CodeRunnerTool();
      const result = await tool.execute(
        {
          language: 'python',
          code: `r = tools.file_read({"file_path": "a.txt"})\ninspect(r)\n`,
          timeoutMs: 10_000,
        },
        {
          sessionId: 'ptc-py-e2e',
          toolUseId: 'parent-py',
          visibleToolNames: ['file_read'],
          abortController: new AbortController(),
          options: {},
          readFileState: {},
          messages: [],
        } as never
      );
      expect(result.success).toBe(true);
      expect(String((result.data as Record<string, unknown>).output)).toContain(
        'hello-tool'
      );
    } finally {
      configureCodeRunner({ executeSubTool: undefined });
      configManager.setValue('sandbox.landlock.enabled', originalSandbox);
      if (added) registry.unregisterTool(name);
      if (originalPtc === undefined)
        delete process.env['FEATURE_CODE_MODE_PTC'];
      else process.env['FEATURE_CODE_MODE_PTC'] = originalPtc;
      if (originalPython === undefined)
        delete process.env['FEATURE_CODE_MODE_PTC_PYTHON'];
      else process.env['FEATURE_CODE_MODE_PTC_PYTHON'] = originalPython;
    }
  }, 20_000);
});
