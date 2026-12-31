/**
 * G1-A（2026-09-26，《Liri 优化方案》G 组 选项 A）：**bash 接入 Landlock**。
 *
 * 锁六件事：
 *  ① **默认关闭**：`DEFAULT_LANDLOCK_CONFIG.bashEnabled === false`（安全面行为变更不默认生效）；
 *  ② **门控判据**（纯函数，逐分支）：总开关关 / 分项关 ⇒ `plain`；开启但平台或能力不满足 ⇒ `refuse`；
 *  ③ **不静默降级**：开启却无法受限时**拒绝执行**，且**不调用**普通执行器（这条是本项的安全底线）；
 *  ④ **策略形状**：cwd/受管目录/临时区**可写**，系统路径与 `~/.pyapp`（配置凭据）**只读**，
 *     网络**显式放行**（照抄 code_run 的"无 net 规则"会让 curl/git/npm 全废）；
 *  ⑤ **argv 形状**：策略经 `--ro/--rw` 声明、命令作为**单个 argv 元素**交给 `/bin/sh -c`（不拼 shell）；
 *  ⑥ **成败承接**：exit 0/非 0、exit 125（+`failClosed` 两种走向）、未取到退出码 —— 与 `exec` 路径同形。
 *
 * ⚠️ 本机为 Windows ⇒ **真实 Linux 上的 enforce 行为未验证**；用例覆盖的是判据、形状与分支。
 */
import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  resolveAttachmentsDir,
  resolveOutputDir,
} from '@openliri/infra/environment';
import { join, resolve } from 'node:path';
import {
  buildBashLandlockPolicy,
  collectEnvWriteTargetsForCommand,
  collectTestRunnerWriteTargetsForCommand,
  collectWorkspaceWriteTargetDirs,
  collectWorkspaceWriteTargetPaths,
  collectWorkspaceWriteTargetsForCommand,
  decideBashLandlockGate,
  execBashCommand,
  type LandlockHelperRunner,
  type PlainRunner,
} from '@openliri/tool-runtime/bash/bashLandlockExec';
import {
  DEFAULT_LANDLOCK_CONFIG,
  ENV_EVAL_BASH_LANDLOCK,
  isEvalBashLandlockForced,
  resolveLandlockConfig,
  type LandlockCapability,
  type LandlockConfig,
} from '@modules/sandbox';

/** 造配置：默认项 + 覆盖 */
function cfg(over: Partial<LandlockConfig> = {}): LandlockConfig {
  return { ...DEFAULT_LANDLOCK_CONFIG, ...over };
}

const AVAILABLE: LandlockCapability = { available: true, abi: 3 };

function plainSpy(
  result: { stdout: string; stderr: string } = {
    stdout: 'plain-out',
    stderr: '',
  }
): {
  calls: Array<{ command: string; options: Record<string, unknown> }>;
  runPlain: PlainRunner;
} {
  const calls: Array<{ command: string; options: Record<string, unknown> }> =
    [];
  const runPlain: PlainRunner = async (command, options) => {
    calls.push({ command, options: { ...options } });
    return result;
  };
  return { calls, runPlain };
}

describe('G1-A: 默认关闭 + 门控判据（纯函数）', () => {
  it('默认配置不开 bash 接入（安全面行为变更不默认生效）', () => {
    expect(DEFAULT_LANDLOCK_CONFIG.bashEnabled).toBe(false);
  });

  // S7-b（2026-11-29，用户裁定案 A）：新装默认 fail-closed
  it('failClosed 新装默认 true（初始化失败拒绝，不静默降级）', () => {
    expect(DEFAULT_LANDLOCK_CONFIG.failClosed).toBe(true);
  });

  it('总开关关闭 ⇒ 普通路径（即便分项开着）', () => {
    expect(
      decideBashLandlockGate({
        config: cfg({ enabled: false, bashEnabled: true }),
        platform: 'linux',
        capability: AVAILABLE,
      })
    ).toEqual({ mode: 'plain', reason: 'master-off' });
  });

  it('分项关闭 ⇒ 普通路径', () => {
    expect(
      decideBashLandlockGate({
        config: cfg({ bashEnabled: false }),
        platform: 'linux',
        capability: AVAILABLE,
      })
    ).toEqual({ mode: 'plain', reason: 'switch-off' });
  });

  it('开启 + win32 ⇒ windows-low-il（2026-11-07：Low IL + 临时完整性标签）', () => {
    expect(
      decideBashLandlockGate({
        config: cfg({ bashEnabled: true }),
        platform: 'win32',
        capability: null,
      })
    ).toEqual({ mode: 'windows-low-il', reason: 'windows-enabled' });
  });

  it('开启但平台不支持 ⇒ 拒绝执行（并给出可操作出路）', () => {
    const gate = decideBashLandlockGate({
      config: cfg({ bashEnabled: true }),
      platform: 'freebsd',
      capability: null,
    });
    expect(gate.mode).toBe('refuse');
    expect(gate.reason).toBe('platform-unsupported');
    expect(gate.message).toContain('freebsd');
    expect(gate.message).toContain('sandbox.landlock.bashEnabled');
  });

  it('开启但能力不可用 ⇒ 拒绝执行（原因带出）', () => {
    const gate = decideBashLandlockGate({
      config: cfg({ bashEnabled: true }),
      platform: 'linux',
      capability: { available: false, abi: 0, reason: 'helper-missing' },
    });
    expect(gate.mode).toBe('refuse');
    expect(gate.reason).toBe('capability-unavailable');
    expect(gate.message).toContain('helper-missing');
  });

  it('开启且能力可用 ⇒ 走 Landlock', () => {
    expect(
      decideBashLandlockGate({
        config: cfg({ bashEnabled: true }),
        platform: 'linux',
        capability: AVAILABLE,
      })
    ).toEqual({ mode: 'landlock', reason: 'enabled' });
  });
});

describe('P0-4 ②（2026-10-04）：评测期强制 bash 走 Landlock —— capability-gated', () => {
  it('env 判定：仅字面 "1" 为真（未设/其他值均为假）', () => {
    expect(
      isEvalBashLandlockForced({
        [ENV_EVAL_BASH_LANDLOCK]: '1',
      } as NodeJS.ProcessEnv)
    ).toBe(true);
    expect(
      isEvalBashLandlockForced({
        [ENV_EVAL_BASH_LANDLOCK]: '0',
      } as NodeJS.ProcessEnv)
    ).toBe(false);
    expect(isEvalBashLandlockForced({} as NodeJS.ProcessEnv)).toBe(false);
  });

  it('强制 + Linux + 能力可用 ⇒ 走 Landlock（即便 config.bashEnabled=false）', () => {
    expect(
      decideBashLandlockGate({
        config: cfg({ bashEnabled: false }),
        platform: 'linux',
        capability: AVAILABLE,
        evalForced: true,
      })
    ).toEqual({ mode: 'landlock', reason: 'eval-forced' });
  });

  it('强制 + 能力不可用 ⇒ **回退 plain**（关键：不 refuse，避免打断评测）', () => {
    expect(
      decideBashLandlockGate({
        config: cfg({ bashEnabled: false }),
        platform: 'linux',
        capability: { available: false, abi: 0, reason: 'helper-missing' },
        evalForced: true,
      })
    ).toEqual({ mode: 'plain', reason: 'eval-forced-fallback' });
  });

  it('强制 + 非 Linux ⇒ 回退 plain（不 refuse）', () => {
    expect(
      decideBashLandlockGate({
        config: cfg({ bashEnabled: false }),
        platform: 'win32',
        capability: null,
        evalForced: true,
      })
    ).toEqual({ mode: 'plain', reason: 'eval-forced-fallback' });
  });

  it('强制但总开关关闭 ⇒ 仍 plain（master-off 优先）', () => {
    expect(
      decideBashLandlockGate({
        config: cfg({ enabled: false }),
        platform: 'linux',
        capability: AVAILABLE,
        evalForced: true,
      })
    ).toEqual({ mode: 'plain', reason: 'master-off' });
  });

  it('未强制 ⇒ 行为不变（回归护栏）', () => {
    expect(
      decideBashLandlockGate({
        config: cfg({ bashEnabled: false }),
        platform: 'linux',
        capability: AVAILABLE,
      })
    ).toEqual({ mode: 'plain', reason: 'switch-off' });
  });
});

// 2026-11-26（用户裁定）：危险/需审批命令**强制沙箱**，不再由 bashEnabled 开关决定；
// 沙箱不可用 ⇒ 降级 plain（保留审批卡），而不是拒绝执行。
describe('G1-A: 危险/需审批命令强制沙箱（required）', () => {
  const AVAILABLE = { available: true, abi: 3 } as unknown as never;
  const UNAVAILABLE = {
    available: false,
    reason: 'helper-missing',
  } as unknown as never;

  it('开关关闭也强制（linux）⇒ landlock', () => {
    expect(
      decideBashLandlockGate({
        config: cfg({ bashEnabled: false }),
        platform: 'linux',
        capability: AVAILABLE,
        required: true,
      })
    ).toEqual({ mode: 'landlock', reason: 'required-sandbox' });
  });

  it('开关关闭也强制（win32）⇒ windows-low-il', () => {
    expect(
      decideBashLandlockGate({
        config: cfg({ bashEnabled: false }),
        platform: 'win32',
        capability: null,
        required: true,
      })
    ).toEqual({ mode: 'windows-low-il', reason: 'required-sandbox' });
  });

  it('linux 能力不可用 ⇒ 降级 plain（required-unavailable，不 refuse）', () => {
    expect(
      decideBashLandlockGate({
        config: cfg({ bashEnabled: false }),
        platform: 'linux',
        capability: UNAVAILABLE,
        required: true,
      })
    ).toEqual({ mode: 'plain', reason: 'required-unavailable' });
  });

  it('macOS 沙箱不可用 ⇒ 降级 plain（required-unavailable）', () => {
    expect(
      decideBashLandlockGate({
        config: cfg({ bashEnabled: false }),
        platform: 'darwin',
        capability: null,
        macCapability: {
          available: false,
          reason: 'no-sandbox-exec',
        } as unknown as never,
        required: true,
      })
    ).toEqual({ mode: 'plain', reason: 'required-unavailable' });
  });

  it('总开关关闭（master-off）⇒ 仍 plain（尊重"关掉整个沙箱子系统"）', () => {
    expect(
      decideBashLandlockGate({
        config: cfg({ enabled: false, bashEnabled: false }),
        platform: 'linux',
        capability: AVAILABLE,
        required: true,
      })
    ).toEqual({ mode: 'plain', reason: 'master-off' });
  });

  it('未标记 required ⇒ 仍受 bashEnabled 开关控制（回归护栏）', () => {
    expect(
      decideBashLandlockGate({
        config: cfg({ bashEnabled: false }),
        platform: 'win32',
        capability: null,
        required: false,
      })
    ).toEqual({ mode: 'plain', reason: 'switch-off' });
  });

  it('exec 层：bashEnabled=false + sandboxRequired ⇒ 不进 plain 短路，走沙箱', async () => {
    const spy = plainSpy();
    const out = await execBashCommand({
      command: 'python -c "print(1)"',
      cwd: '/work/x',
      env: {},
      timeoutMs: 1000,
      maxBufferChars: 1024,
      sandboxRequired: true,
      deps: {
        config: cfg({ bashEnabled: false }),
        platform: 'linux',
        detect: async () => AVAILABLE,
        pathExists: () => true,
        runHelper: async () => ({
          stdout: 'sandbox-out',
          stderr: '',
          exitCode: 0,
          timedOut: false,
        }),
        runPlain: spy.runPlain,
      },
    });

    expect(out).toEqual({ stdout: 'sandbox-out', stderr: '' });
    // 关键：开关关着也不能走普通路径（否则危险命令批准后裸跑）
    expect(spy.calls).toEqual([]);
  });

  // 2026-12-07（N1）：只读命令零写入 ⇒ 不需要写隔离，不能被控制面 Low 连带拒绝。
  it('exec 层：只读命令（sandboxRequired=false）⇒ 开关开启也直接 plain', async () => {
    const spy = plainSpy();
    let helperCalls = 0;
    const out = await execBashCommand({
      command: 'git log --oneline -3',
      env: {},
      timeoutMs: 1000,
      maxBufferChars: 1024,
      sandboxRequired: false,
      deps: {
        config: cfg({ bashEnabled: true }),
        platform: 'linux',
        detect: async () => AVAILABLE,
        pathExists: () => true,
        runHelper: async () => {
          helperCalls++;
          return {
            stdout: 'sandbox-out',
            stderr: '',
            exitCode: 0,
            timedOut: false,
          };
        },
        runPlain: spy.runPlain,
      },
    });

    expect(out).toEqual({ stdout: 'plain-out', stderr: '' });
    expect(helperCalls).toBe(0);
    expect(spy.calls).toHaveLength(1);
  });

  it('exec 层：sandboxRequired 但能力不可用 + 卡已弹过（approvalSkipped=false）⇒ 降级 plain', async () => {
    const spy = plainSpy();
    const out = await execBashCommand({
      command: 'python -c "print(1)"',
      env: {},
      timeoutMs: 1000,
      maxBufferChars: 1024,
      sandboxRequired: true,
      deps: {
        config: cfg({ bashEnabled: false }),
        platform: 'linux',
        detect: async () => UNAVAILABLE,
        runPlain: spy.runPlain,
      },
    });

    expect(out).toEqual({ stdout: 'plain-out', stderr: '' });
    expect(spy.calls).toHaveLength(1);
  });

  // 2026-11-26（用户裁定补 fail-closed）：免审批是拿"会被真隔离"换来的 ⇒ 执行期拿不到隔离必须拒绝
  it('exec 层：approvalSkipped=true 但能力不可用 ⇒ 拒绝执行（不降级、不跑 plain）', async () => {
    const spy = plainSpy();
    await expect(
      execBashCommand({
        command: 'python -c "print(1)"',
        env: {},
        timeoutMs: 1000,
        maxBufferChars: 1024,
        sandboxRequired: true,
        approvalSkipped: true,
        deps: {
          config: cfg({ bashEnabled: false }),
          platform: 'linux',
          detect: async () => UNAVAILABLE,
          runPlain: spy.runPlain,
        },
      })
    ).rejects.toThrow(/sandbox_denied: init/);
    expect(spy.calls).toEqual([]);
  });
});

describe('G1-A: 策略形状（写权限最小化 + 网络显式放行）', () => {
  const policy = buildBashLandlockPolicy({
    cwd: '/work/x',
    abi: 3,
    homeDir: '/home/u',
  });
  const rule = (path: string) => policy.fs.find((r) => r.path === path);

  it('系统路径只读（漏声明会让 shell 自身起不来）', () => {
    for (const path of ['/usr', '/bin', '/lib', '/etc', '/proc']) {
      expect(rule(path)?.allow).toEqual(['read', 'execute']);
    }
  });

  it('`~/.pyapp` 整棵目录树**不放行**（P0-3-a，2026-09-28）', () => {
    // 此前这里是 `{path: '~/.pyapp', allow: read+execute}`（只读）—— "挡改不挡读"，
    // 而该目录下有 config.json / credentials.json / data/app.db / sessions / memory 等
    // ⇒ 在 bash 域内**可读**（凭据与会话数据泄露）。现整条移除。
    expect(rule('/home/u/.pyapp')).toBeUndefined();
  });

  it('工作区与受管目录可写', () => {
    expect(rule('/work/x')?.allow).toContain('write');
    expect(rule(resolveOutputDir())?.allow).toContain('write');
    // 2026-11-26（长程真机）：附件目录也是受管落点（旧会话把 PDF 提取结果写在 attachments）
    expect(rule(resolveAttachmentsDir())?.allow).toContain('write');
  });

  it('/dev 可写（`2>/dev/null` 等常规重定向）', () => {
    expect(rule('/dev')?.allow).toContain('write');
  });

  it('**不设 `net`** ⇒ 网络不受限（否则 curl/git/npm 全废）', () => {
    // 2026-09-29（台账 D-36-① / D-38）：原实现传 `net.allow = ['connect_tcp','connect_udp']`
    // （意图"显式放行"），但内核语义是"handle 即默认拒绝"，而 `--net-connect` 从不加 net 授权规则
    // ⇒ 实际效果是**拒绝** CONNECT（反而误伤 curl/git/npm）。且"按任意端口放行"在内核层面
    // **无法表达**（net 规则只能授具体端口）⇒ 正确形态 = **根本不给 `net` 字段**
    //（不 handle ⇒ 内核视为不受限），由 `landlockNetPolicy.test.ts` 统一守卫该两态契约。
    expect(policy.net).toBeUndefined();
  });

  it('cwd 与 abi 原样带出', () => {
    expect(policy.cwd).toBe('/work/x');
    expect(policy.abi).toBe(3);
  });
});

describe('§3-2（2026-10-05 治理）：bash 额外可写路径可配置', () => {
  const base = buildBashLandlockPolicy({
    cwd: '/work/x',
    abi: 3,
    homeDir: '/home/u',
  });
  const extra = buildBashLandlockPolicy({
    cwd: '/work/x',
    abi: 3,
    homeDir: '/home/u',
    extraWritablePaths: ['/data/shared', '/srv/out'],
  });

  it('缺省 `[]` ⇒ 策略与治理前逐条等价（零行为漂移）', () => {
    expect(base.fs).toEqual(
      buildBashLandlockPolicy({ cwd: '/work/x', abi: 3, homeDir: '/home/u' }).fs
    );
    // 未声明时不应出现任何指向这些路径的规则
    expect(base.fs.find((r) => r.path === '/data/shared')).toBeUndefined();
  });

  it('声明后 ⇒ 逐条追加 `read+write` 规则', () => {
    const shared = extra.fs.find((r) => r.path === '/data/shared')?.allow;
    expect(shared).toContain('write');
    expect(shared).toContain('read');
    expect(extra.fs.find((r) => r.path === '/srv/out')?.allow).toContain(
      'write'
    );
  });

  it('`resolveLandlockConfig` 归一化：去空白 / 丢空串 / 去重', () => {
    const resolved = resolveLandlockConfig({
      bashExtraWritablePaths: ['  /a  ', '', '/a', '   ', '/b'],
    });
    expect(resolved.bashExtraWritablePaths).toEqual(['/a', '/b']);
    // 非法形态（非数组 / 非字符串项）⇒ 空列表，不抛错
    expect(
      resolveLandlockConfig({
        bashExtraWritablePaths: 'not-array' as unknown as string[],
      }).bashExtraWritablePaths
    ).toEqual([]);
    expect(
      resolveLandlockConfig({
        bashExtraWritablePaths: [1 as unknown as string, '/c'],
      }).bashExtraWritablePaths
    ).toEqual(['/c']);
  });
});

describe('G1-A: 开关关闭 ⇒ 与改造前等价（且不探测）', () => {
  it('走普通执行器，参数含 timeout / maxBuffer / cwd / env', async () => {
    const spy = plainSpy();
    let detectCalls = 0;
    const out = await execBashCommand({
      command: 'echo hi',
      cwd: '/work/x',
      env: { A: '1' },
      timeoutMs: 1234,
      maxBufferChars: 4096,
      deps: {
        config: cfg({ bashEnabled: false }),
        platform: 'linux',
        detect: async () => {
          detectCalls += 1;
          return AVAILABLE;
        },
        runPlain: spy.runPlain,
      },
    });

    expect(out).toEqual({ stdout: 'plain-out', stderr: '' });
    expect(spy.calls).toHaveLength(1);
    expect(spy.calls[0].command).toBe('echo hi');
    expect(spy.calls[0].options).toEqual({
      cwd: '/work/x',
      env: { A: '1' },
      timeout: 1234,
      maxBuffer: 4096,
    });
    // 未开启 ⇒ 连探测都不做（零 IO）
    expect(detectCalls).toBe(0);
  });
});

describe('G1-A: 开启后无法受限 ⇒ 拒绝（不静默降级）', () => {
  it('不支持的平台：拒绝，且**不调用**普通执行器', async () => {
    const spy = plainSpy();
    await expect(
      execBashCommand({
        command: 'echo hi',
        env: {},
        timeoutMs: 1000,
        maxBufferChars: 1024,
        deps: {
          config: cfg({ bashEnabled: true }),
          // 2026-11-07：win32 已接入 windows-low-il ⇒ 用不支持的平台覆盖 refuse
          platform: 'freebsd',
          runPlain: spy.runPlain,
        },
      })
    ).rejects.toThrow(/sandbox\.landlock\.bashEnabled/);
    expect(spy.calls).toEqual([]);
  });

  it('能力不可用：拒绝，且**不调用**普通执行器', async () => {
    const spy = plainSpy();
    await expect(
      execBashCommand({
        command: 'echo hi',
        env: {},
        timeoutMs: 1000,
        maxBufferChars: 1024,
        deps: {
          config: cfg({ bashEnabled: true }),
          platform: 'linux',
          detect: async () => ({
            available: false,
            abi: 0,
            reason: 'helper-missing',
          }),
          runPlain: spy.runPlain,
        },
      })
    ).rejects.toThrow(/helper-missing/);
    expect(spy.calls).toEqual([]);
  });
});

describe('G1-A: Landlock 域内执行（argv 形状 + 成败承接）', () => {
  const baseDeps = (runHelper: LandlockHelperRunner) => ({
    config: cfg({ bashEnabled: true }),
    platform: 'linux' as NodeJS.Platform,
    detect: async () => AVAILABLE,
    // 断言 argv 形状 ⇒ 视全部路径存在（否则合成路径被存在性过滤丢弃）
    pathExists: () => true,
    runHelper,
  });

  it('argv：策略经 --ro/--rw 声明，命令以**单个 argv 元素**交给 /bin/sh -c', async () => {
    const seen: string[] = [];
    const spy = plainSpy();
    const out = await execBashCommand({
      command: 'echo "a b" | wc -l',
      cwd: '/work/x',
      env: {},
      timeoutMs: 1000,
      maxBufferChars: 1024,
      deps: {
        ...baseDeps(async (input) => {
          seen.push(...input.argv);
          return {
            stdout: 'landlock-out',
            stderr: '',
            exitCode: 0,
            timedOut: false,
          };
        }),
        runPlain: spy.runPlain,
      },
    });

    expect(out).toEqual({ stdout: 'landlock-out', stderr: '' });
    expect(seen.slice(-4)).toEqual([
      '--',
      '/bin/sh',
      '-c',
      'echo "a b" | wc -l',
    ]);
    // 命令是**独立元素**（不拼 shell、不二次转义）
    expect(seen.filter((a) => a === 'echo "a b" | wc -l')).toHaveLength(1);
    // cwd 以 --rw 声明
    let cwdRw = false;
    for (let i = 0; i < seen.length - 4; i += 2) {
      if (seen[i] === '--rw' && seen[i + 1] === '/work/x') cwdRw = true;
    }
    expect(cwdRw).toBe(true);
    expect(seen).toContain('--ro');
    // 走了 Landlock ⇒ 不再走普通路径
    expect(spy.calls).toEqual([]);
  });

  it('非 0 退出 ⇒ 抛错并带出 stderr / code（与 exec 同形）', async () => {
    let caught: (Error & { code?: number; stderr?: string }) | null = null;
    try {
      await execBashCommand({
        command: 'exit 7',
        env: {},
        timeoutMs: 1000,
        maxBufferChars: 1024,
        deps: baseDeps(async () => ({
          stdout: 'partial',
          stderr: 'boom',
          exitCode: 7,
          timedOut: false,
        })),
      });
    } catch (error) {
      caught = error as Error & { code?: number; stderr?: string };
    }

    expect(caught?.message).toContain('Command failed');
    expect(caught?.code).toBe(7);
    expect(caught?.stderr).toBe('boom');
  });

  it('exit 125 + failClosed=true ⇒ 拒绝（不执行命令）', async () => {
    const spy = plainSpy();
    await expect(
      execBashCommand({
        command: 'echo hi',
        env: {},
        timeoutMs: 1000,
        maxBufferChars: 1024,
        deps: {
          ...baseDeps(async () => ({
            stdout: '',
            stderr: 'landlock-run: init failed',
            exitCode: 125,
            timedOut: false,
          })),
          config: cfg({ bashEnabled: true, failClosed: true }),
          runPlain: spy.runPlain,
        },
      })
    ).rejects.toThrow(/沙箱初始化失败/);
    expect(spy.calls).toEqual([]);
  });

  it('exit 125 + failClosed=false ⇒ 回退普通执行（既有契约）', async () => {
    const spy = plainSpy({ stdout: 'fallback', stderr: '' });
    const out = await execBashCommand({
      command: 'echo hi',
      env: {},
      timeoutMs: 1000,
      maxBufferChars: 1024,
      deps: {
        ...baseDeps(async () => ({
          stdout: '',
          stderr: 'landlock-run: init failed',
          exitCode: 125,
          timedOut: false,
        })),
        config: cfg({ bashEnabled: true, failClosed: false }),
        runPlain: spy.runPlain,
      },
    });

    expect(out).toEqual({ stdout: 'fallback', stderr: '' });
    expect(spy.calls).toHaveLength(1);
  });

  it('未取到退出码（被杀/超时）⇒ 抛错', async () => {
    await expect(
      execBashCommand({
        command: 'sleep 999',
        env: {},
        timeoutMs: 1000,
        maxBufferChars: 1024,
        deps: baseDeps(async () => ({
          stdout: '',
          stderr: '',
          exitCode: null,
          timedOut: true,
        })),
      })
    ).rejects.toThrow(/未取到退出码|Command failed/);
  });

  it('helper 启动失败 ⇒ 抛出该错误（带原因）', async () => {
    await expect(
      execBashCommand({
        command: 'echo hi',
        env: {},
        timeoutMs: 1000,
        maxBufferChars: 1024,
        deps: baseDeps(async () => ({
          stdout: '',
          stderr: 'spawn ENOENT',
          exitCode: null,
          timedOut: false,
          error: new Error('spawn landlock-run ENOENT'),
        })),
      })
    ).rejects.toThrow(/ENOENT/);
  });
});

/**
 * 2026-12-07（真机取证）：Windows Low IL 只降 cwd 本体标签，既有子目录仍不可写。
 * 从命令路径推导"最近已存在的祖先目录"补授权；只接受 cwd 内路径。
 */
describe('collectWorkspaceWriteTargetDirs', () => {
  const repo = resolve(import.meta.dir, '../../..');

  it('工作区内的新叶子路径 ⇒ 取其最近已存在的祖先目录', () => {
    const dirs = collectWorkspaceWriteTargetDirs(
      [resolve(repo, 'app/src/__tool_audit_new.ts')],
      repo
    );
    expect(dirs).toContain(resolve(repo, 'app/src'));
  });

  it('工作区外 / 不存在祖先 ⇒ 不授权（fail-closed）', () => {
    expect(
      collectWorkspaceWriteTargetDirs(
        [resolve(repo, '..', 'outside-workspace', 'x.ts')],
        repo
      )
    ).toEqual([]);
  });
});

/**
 * 2026-12-15（P0-5）：工作区**既有文件**与其脚本内目标也必须纳入写授权。
 */
describe('collectWorkspaceWriteTargetsForCommand（P0-5）', () => {
  it('命令中的既有文件 → 包含文件本身与父目录；工作区外仍丢弃', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-write-targets-'));
    try {
      mkdirSync(join(root, 'output'), { recursive: true });
      const file = join(root, 'output', 'victim.txt');
      writeFileSync(file, 'x');
      const targets = collectWorkspaceWriteTargetsForCommand(
        `$t = "${file}"; Remove-Item -LiteralPath $t -Force`,
        [],
        root
      );
      expect(targets.map((t) => resolve(t))).toContain(resolve(file));
      expect(targets.map((t) => resolve(t))).toContain(resolve(root, 'output'));
      expect(
        collectWorkspaceWriteTargetPaths(
          [resolve(root, '..', 'outside.txt')],
          root
        )
      ).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('git 写元数据命令（fetch/pull/commit 等）⇒ 纳入 .git 目录与既有元数据文件写授权（#1867）', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-git-target-'));
    try {
      mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
      mkdirSync(join(root, '.git', 'logs'), { recursive: true });
      writeFileSync(join(root, '.git', 'FETCH_HEAD'), 'x');
      writeFileSync(join(root, '.git', 'index'), 'x');
      writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), 'x');
      writeFileSync(join(root, '.git', 'logs', 'HEAD'), 'x');
      const targets = collectWorkspaceWriteTargetsForCommand(
        `git -C "${root}" fetch origin --prune`,
        [],
        root
      );
      const resolved = targets.map((t) => resolve(t));
      expect(resolved).toContain(resolve(root, '.git'));
      expect(resolved).toContain(resolve(root, '.git', 'FETCH_HEAD'));
      expect(resolved).toContain(resolve(root, '.git', 'index'));
      expect(resolved).toContain(
        resolve(root, '.git', 'refs', 'heads', 'main')
      );
      expect(resolved).toContain(resolve(root, '.git', 'logs', 'HEAD'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('git 写元数据：既有子目录（hooks/objects/pack/refs 目录）也纳入授权（#2614）', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-git-dirs-'));
    try {
      mkdirSync(join(root, '.git', 'refs', 'heads', 'feat'), {
        recursive: true,
      });
      mkdirSync(join(root, '.git', 'logs', 'refs'), { recursive: true });
      mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
      mkdirSync(join(root, '.git', 'objects', 'pack'), { recursive: true });
      mkdirSync(join(root, '.git', 'objects', 'info'), { recursive: true });
      const targets = collectWorkspaceWriteTargetsForCommand(
        'git add app/foo.ts',
        [],
        root
      );
      const resolved = targets.map((t) => resolve(t));
      // .git 目录本身被授权 ⇒ 运行期新建 index.lock / FETCH_HEAD 走继承标签可写
      expect(resolved).toContain(resolve(root, '.git'));
      expect(resolved).toContain(resolve(root, '.git', 'hooks'));
      expect(resolved).toContain(resolve(root, '.git', 'objects', 'pack'));
      expect(resolved).toContain(resolve(root, '.git', 'objects', 'info'));
      expect(resolved).toContain(resolve(root, '.git', 'refs'));
      expect(resolved).toContain(resolve(root, '.git', 'refs', 'heads'));
      expect(resolved).toContain(
        resolve(root, '.git', 'refs', 'heads', 'feat')
      );
      // 不列举不存在的锁文件（由目录继承覆盖，避免授权面按运行期文件膨胀）
      expect(resolved).not.toContain(resolve(root, '.git', 'index.lock'));
      expect(resolved).not.toContain(resolve(root, '.git', 'FETCH_HEAD'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('cwd 为仓库子目录时向上找到 .git 并纳入授权（#2614）', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-git-subdir-'));
    const prevProjectDir = process.env.LIRI_PROJECT_DIR;
    try {
      mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
      mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
      const sub = join(root, 'app');
      mkdirSync(sub, { recursive: true });
      process.env.LIRI_PROJECT_DIR = root;
      const targets = collectWorkspaceWriteTargetsForCommand(
        'git add foo.ts',
        [],
        sub
      );
      const resolved = targets.map((t) => resolve(t));
      expect(resolved).toContain(resolve(root, '.git'));
      expect(resolved).toContain(resolve(root, '.git', 'hooks'));
      // 不越出工作区：工作区外的 .git 不授权
      const outsideRepo = mkdtempSync(join(tmpdir(), 'liri-git-outside-'));
      try {
        mkdirSync(join(outsideRepo, '.git'), { recursive: true });
        const outsideSub = join(outsideRepo, 'sub');
        mkdirSync(outsideSub, { recursive: true });
        process.env.LIRI_PROJECT_DIR = root;
        const outsideTargets = collectWorkspaceWriteTargetsForCommand(
          'git add foo.ts',
          [],
          outsideSub
        ).map((t) => resolve(t));
        expect(outsideTargets).not.toContain(resolve(outsideRepo, '.git'));
      } finally {
        rmSync(outsideRepo, { recursive: true, force: true });
      }
    } finally {
      if (prevProjectDir === undefined) {
        delete process.env.LIRI_PROJECT_DIR;
      } else {
        process.env.LIRI_PROJECT_DIR = prevProjectDir;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('内联 Python 原始字符串路径（python -c os.remove）也能推导出文件与父目录', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-write-inline-'));
    try {
      const workDir = join(root, '01_work');
      mkdirSync(workDir, { recursive: true });
      const victim = join(workDir, 'tmp_none.txt');
      writeFileSync(victim, 'x');
      const targets = collectWorkspaceWriteTargetsForCommand(
        `python -c "import os; p=r'${victim}'; os.remove(p) if os.path.exists(p) else None"`,
        [],
        root
      ).map((t) => resolve(t));
      expect(targets).toContain(resolve(victim));
      expect(targets).toContain(resolve(workDir));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('相对脚本路径 + 脚本内「目录字面量 + 文件名」→ 推导出既有目标文件', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-write-script-'));
    try {
      const out = join(root, 'output');
      mkdirSync(out, { recursive: true });
      const victim = join(out, 'victim.docx');
      writeFileSync(victim, 'x');
      writeFileSync(
        join(out, 'clean.py'),
        `import os\nbase = ${JSON.stringify(out)}\nnames = ["victim.docx"]\nfor n in names:\n  p = os.path.join(base, n)\n  if os.path.exists(p): os.remove(p)\n`
      );
      const targets = collectWorkspaceWriteTargetsForCommand(
        'python output/clean.py',
        [],
        root
      );
      expect(targets.map((t) => resolve(t))).toContain(resolve(victim));
      expect(targets.map((t) => resolve(t))).toContain(resolve(out));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('collectEnvWriteTargetsForCommand（#1843）', () => {
  it('env 指向工作区内的临时 home/data ⇒ 纳入可写目标；工作区外与控制面丢弃', () => {
    const ws = mkdtempSync(join(tmpdir(), 'liri-env-targets-'));
    try {
      const appDir = join(ws, 'app');
      mkdirSync(appDir, { recursive: true });
      const fromEnv = collectEnvWriteTargetsForCommand(
        {
          LIRI_HOME: join(ws, '.tmp-liri-home'),
          LIRI_DATA_DIR: join(ws, 'data'),
          TEMP: join(tmpdir(), 'outside-temp'),
        },
        appDir,
        { workspaceRoot: ws }
      );
      expect(fromEnv.map((t) => resolve(t))).toContain(resolve(ws));

      const outside = collectEnvWriteTargetsForCommand(
        { LIRI_HOME: join(tmpdir(), 'outside-home') },
        appDir,
        { workspaceRoot: ws }
      );
      expect(outside).toEqual([]);

      const controlPlane = collectEnvWriteTargetsForCommand(
        { LIRI_HOME: join(ws, '..', '.pyapp') },
        appDir,
        { workspaceRoot: ws }
      );
      expect(controlPlane).toEqual([]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('collectTestRunnerWriteTargetsForCommand（#1843）', () => {
  it('Vitest/Vite 测试命令 ⇒ 纳入 node_modules/.vite-temp；普通命令不扩权', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-vite-targets-'));
    try {
      const tempDir = join(root, 'node_modules', '.vite-temp');
      mkdirSync(tempDir, { recursive: true });
      const targets = collectTestRunnerWriteTargetsForCommand(
        'bun run test -- src/foo.test.ts',
        root
      );
      expect(targets.map((t) => resolve(t))).toContain(resolve(tempDir));
      expect(
        collectTestRunnerWriteTargetsForCommand('git status', root)
      ).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
