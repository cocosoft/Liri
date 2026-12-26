/**
 * REPL 真实 spawn 集成测试（P3-1 完成标记协议回归）
 *
 * 覆盖根因场景：交互式 REPL（python -i）执行代码后进程不退出，
 * 标记协议应让 executeCode 在超时前返回真实输出并保留会话。
 * 无 python 环境时自动跳过（CI 安全）。
 */
import * as bunTestRuntime from 'bun:test';
import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPLToolImpl } from '@openliri/tool-code/repl/REPLToolImpl';
import { replSessionManager } from '@openliri/tool-code/repl/REPLSessionManager';
import type { REPLSession } from '@openliri/tool-code/repl/types/REPLTool';
import { isShellWriteIsolationEffective } from '@modules/sandbox';

/** 探测 python 可用性 */
const pythonAvailable = (() => {
  try {
    const r = spawnSync('python', ['--version'], { stdio: 'pipe' });
    return r.status === 0;
  } catch {
    return false;
  }
})();

/**
 * 2026-12-04（跨平台 CI）：REPL 真实 spawn 走平台写隔离；无 helper 的环境
 * （如 ubuntu runner）按 `sandbox.landlock.failClosed=true` **拒绝启动**（SG1 fail-closed）。
 * 这类环境属"能力缺失"，不是回归 ⇒ 本文件的真实 spawn 用例按其跳过。
 */
const sandboxUsable = isShellWriteIsolationEffective();
const canSpawn = pythonAvailable && sandboxUsable;

/**
 * 执行超时（P0-8，2026-10-04）：全量并行（140+ 文件同进程抢 CPU）下 python REPL 的启动/应答
 * 会明显变慢，固定 4000ms 会偶发"假红"（台账 2026-09-24：全量并行下本文件**必现 1 例失败**、
 * 单跑却 5/5 通过）。改为**可按环境变量放宽**（`REPL_TEST_TIMEOUT_MS`，默认 8000ms）。
 */
const EXEC_TIMEOUT_MS = Number(process.env.REPL_TEST_TIMEOUT_MS) || 8000;

// 真实 spawn + Windows 写隔离授权/回收开销：默认 5s 小于内部 8s 超时
(
  bunTestRuntime as unknown as {
    setDefaultTimeout?: (ms: number) => void;
  }
).setDefaultTimeout?.(30000);

describe('REPLToolImpl 真实 spawn（P3-1 完成标记协议）', () => {
  const tool = new REPLToolImpl();
  let session: REPLSession | undefined;
  // SG-1（2026-11-27）：REPL 现在会按平台进写隔离（Windows 需给"可写目录"临时降完整性标签）。
  // 用临时目录当工作区，避免测试跑一次就去改**仓库根**的 ACL（真机上那是整棵树）。
  let testCwd: string;

  beforeAll(async () => {
    testCwd = mkdtempSync(join(tmpdir(), 'repl-it-'));
    if (!canSpawn) return;
    session = await tool.startREPL('python', {
      cwd: testCwd,
      timeout: EXEC_TIMEOUT_MS,
    });
  });
  // 注（P0-8）：bun 的 per-test timeout **不覆盖钩子/加载期**，而 `beforeAll` 的类型不接受超时参数
  //（传第二参会 `TS2554`）⇒ 钩子期若挂死仍无法靠超时兜底（属 P0-8 死锁的已知边界，另行专项）。

  afterAll(async () => {
    if (session) await tool.stopREPL(session);
    // `stopREPL` 只把会话置 STOPPED（保留在进程级单例里），不在本文件清理 ⇒ 后续文件的
    // 会话计数会被带偏（`notebook.test.ts` 的「无会话时新建」实测 1 → 2）。
    replSessionManager.clearSessions();
    try {
      // 子进程刚被 kill，目录句柄可能短暂未释放（EBUSY）⇒ 重试；仍失败视为环境噪声
      rmSync(testCwd, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
    } catch {
      // @ignore-catch 临时目录清理失败不影响断言
    }
  });

  test.skipIf(!canSpawn)(
    '正常执行返回真实输出，不等满超时（根因回归）',
    async () => {
      const start = Date.now();
      const r = await tool.executeCode(session!, 'print("repl-ok-123")');
      const elapsed = Date.now() - start;
      expect(r.success).toBe(true);
      expect(r.output).toContain('repl-ok-123');
      expect(r.error).toBeUndefined();
      // 完成标记协议应在超时前**明显提前**返回（与超时之差留 1s 余量，避免慢机误判）
      expect(elapsed).toBeLessThan(EXEC_TIMEOUT_MS - 1000);
    }
  );

  test.skipIf(!canSpawn)(
    '错误执行返回 Traceback 且 success=false',
    async () => {
      const r = await tool.executeCode(session!, '1/0');
      expect(r.success).toBe(false);
      expect(r.error).toContain('ZeroDivisionError');
    }
  );

  test.skipIf(!canSpawn)('会话状态跨执行保留（REPL 非一次性）', async () => {
    await tool.executeCode(session!, 'x = 21 * 2');
    const r = await tool.executeCode(session!, 'print(x)');
    expect(r.success).toBe(true);
    expect(r.output).toContain('42');
  });

  test.skipIf(!canSpawn)('无输出代码也正常返回成功', async () => {
    const r = await tool.executeCode(session!, 'y = 1 + 1');
    expect(r.success).toBe(true);
    expect(r.error).toBeUndefined();
  });

  test.skipIf(!canSpawn)(
    '阻塞代码超时后返回超时结果而非永久挂起（U-1 根因回归）',
    async () => {
      // U-1 修复前：executeCode 无超时（等进程退出）→ 永久挂起 → 会话锁泄漏。
      // 修复后：session.options.timeout 无条件生效，超时 kill 进程 + resolve 超时结果。
      const s = await tool.startREPL('python', {
        cwd: testCwd,
        timeout: 1000,
      });
      try {
        const start = Date.now();
        const r = await tool.executeCode(s, 'import time; time.sleep(10)');
        const elapsed = Date.now() - start;
        expect(r.success).toBe(false);
        expect(r.error).toContain('timed out');
        // 超时应在 1s 附近返回，而非等满 sleep(10)；留足余量避免慢机误判
        expect(elapsed).toBeLessThan(5000);
      } finally {
        await tool.stopREPL(s);
      }
    },
    15000 // 真实 spawn 集成测试，全量并行时给足余量
  );

  /**
   * SG-1（2026-11-27）：真写隔离的**双向**断言。
   *
   * 只在"本机确实施加了隔离"时跑（无 helper 的 CI / 关闭总开关的环境会降级为 `none`，
   * 那样的环境里"写不出去"不成立，属预期，不该假红）。
   */
  test.skipIf(!canSpawn)(
    '沙箱生效时：可写工作区，且工作区外写入被拒',
    async () => {
      if (session?.sandbox?.mode === 'none' || !session?.sandbox) return;
      // ① 工作区（授权目录）内可写
      const ok = await tool.executeCode(
        session,
        'open("repl-sbx-write-ok.txt", "w").write("ok")'
      );
      expect(ok.success).toBe(true);
      // ② 工作区外（用户家目录根，任何平台都不在白名单内）写入被拒
      const denied = await tool.executeCode(
        session,
        'import os\n' +
          'open(os.path.join(os.path.expanduser("~"), "liri-repl-sbx-denied.txt"), "w").write("x")'
      );
      expect(denied.success).toBe(false);
      expect(denied.error).toBeTruthy();

      // C-3（2026-11-27）：写隔离授权只覆盖**执行期** —— 执行结束后可写目录必须回到 Medium
      //（真机实证：持权期间任意 Low IL 进程可写受管目录，释放后被拒）
      if (process.platform === 'win32') {
        const icacls = spawnSync('icacls', [testCwd], { encoding: 'utf8' });
        expect(icacls.stdout).toContain('Medium Mandatory Level');
      }
    },
    15000
  );
});

/**
 * 2026-11-27（C-2 收尾，真机取证）：`typescript` 语言已**移除**。
 *
 * 依据：ts-node 的交互式 REPL 依赖 TTY（`ts-node/dist/repl.js`：`terminal: stdout.isTTY`），
 * 而 REPL 工具是管道 stdio ⇒ `npx ts-node -i` 只回显 `> | | `、**永不执行**（同管道
 * `node -i` 正常），每次 `executeCode` 只会等满超时。原先的「离线 npx fixture」只验证启动链，
 * 无法覆盖真实 ts-node；故改为锁住"明确拒绝 + 可操作替代"这一行为。
 */
describe('REPLToolImpl：typescript 语言已移除（2026-11-27）', () => {
  const tool = new REPLToolImpl();

  afterAll(() => {
    // 失败的 startREPL 会在进程级单例里留下 ERROR 会话 ⇒ 清理，避免影响后续文件
    replSessionManager.clearSessions();
  });

  test('startREPL("typescript") ⇒ 明确拒绝并指向 javascript / .ts 文件', async () => {
    await expect(
      tool.startREPL('typescript', {
        cwd: process.cwd(),
        timeout: EXEC_TIMEOUT_MS,
      })
    ).rejects.toThrow(/TypeScript REPL 不可用/);
  });

  test('getSupportedLanguages 不再包含 typescript', () => {
    expect(tool.getSupportedLanguages()).not.toContain('typescript');
  });
});
