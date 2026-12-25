/**
 * LlamaCppServerManager 单元测试（Phase 1）
 *
 * 覆盖：
 *  - verifySha256 纯函数（未登记跳过 / 匹配通过 / 不匹配抛错）
 *  - ensureBinary 下载 + SHA256 + adm-zip 解压（mock fetch 返回真实 zip）
 *  - start() spawn 参数组装（mock child_process.spawn）
 *  - 端口接管（health 可达时不重复拉起）
 *  - 崩溃退避重启（exit → restartCount 增加；stop 后不重启）
 *
 * 路径隔离：通过 LIRI_DATA_DIR 指向临时目录，不污染真实数据目录。
 */

import {
  describe,
  it,
  expect,
  mock,
  beforeEach,
  afterEach,
  afterAll,
} from 'bun:test';
import { EventEmitter } from 'events';
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawn as realSpawn } from 'child_process';
import { setSpawnImpl, type SpawnFn } from '@openliri/infra/utils/spawnPort';
import AdmZip from 'adm-zip';
import {
  LlamaCppServerManager,
  LLAMA_VERSION,
  verifySha256,
  EXPECTED_SHA256,
  resolveDownloadVariant,
  buildArgs,
  type LlamaServerConfig,
} from '../../../src/ai/local/llama/LlamaCppServerManager.js';
import {
  resolveLlamaBinaryPath,
  resolveLlamaDir,
} from '@openliri/infra/environment';

// ── 假 child_process.spawn（经 DI 端口注入）────────────────────

type FakeProc = {
  kill: () => void;
  on: (evt: string, cb: (...args: unknown[]) => void) => FakeProc;
  _emit: (evt: string, ...args: unknown[]) => void;
};

const spawnCalls: Array<{ cmd: string; args: string[] }> = [];
const procs: FakeProc[] = [];

/**
 * P0-8（2026-10-04）：原实现用 `mock.module('child_process', …)` **替换整个模块**
 * —— bun 的模块 mock 为**进程级全局且不可撤销** ⇒ 泄漏给同进程后续文件。
 * 改为经 DI 端口注入（`utils/spawnPort.ts`）：只改本进程内 `getSpawnImpl()` 的读取，不触模块注册表。
 */
const fakeSpawn = ((cmd: string, args: string[]) => {
  spawnCalls.push({ cmd, args });
  const handlers: Record<string, (...args: unknown[]) => void> = {};
  const proc = {
    kill: () => {
      // no-op
    },
    on: (evt: string, cb: (...args: unknown[]) => void) => {
      handlers[evt] = cb;
      return proc;
    },
    _emit: (evt: string, ...args: unknown[]) => {
      handlers[evt]?.(...args);
    },
  } as FakeProc;
  procs.push(proc);
  return proc;
}) as unknown as SpawnFn;

setSpawnImpl(fakeSpawn);

// 文件结束后还原真实 spawn（DI 端口，非模块替换）
afterAll(() => {
  setSpawnImpl(realSpawn);
});

// ── fetch mock 工具 ─────────────────────────────────────────

/** 生成包含 llama-server 可执行文件的真实 zip buffer */
function makeZip(): Buffer {
  const zip = new AdmZip();
  const variant = resolveDownloadVariant();
  // 平台自适应：非 win32 平台二进制无 .exe 后缀（resolveLlamaBinaryPath 同规则）
  const binaryName =
    process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  zip.addFile(
    `llama-${LLAMA_VERSION}-bin-${variant}/${binaryName}`,
    Buffer.from('fake-llama-server-binary')
  );
  return zip.toBuffer();
}

/** 构造 health 探测的 Response 形状（llama.cpp /health 返回 {"status":"ok"}） */
function healthRes(ok: boolean): {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
} {
  return {
    ok,
    status: ok ? 200 : 503,
    json: async () => (ok ? { status: 'ok' } : { status: 'error' }),
  };
}

// ── 路径隔离 + 测试环境依赖隔离 ──────────────────────────────

let tmpDir: string;
let savedCheckPortAvailable: typeof LlamaCppServerManager.checkPortAvailable;
let checkPortMockedCalls = 0;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'llama-test-'));
  process.env.LIRI_DATA_DIR = tmpDir;
  delete process.env.LLAMA_CPP_PORT;
  delete process.env.LLAMA_CPP_MODEL;
  spawnCalls.length = 0;
  procs.length = 0;
  LlamaCppServerManager.resetInstance();
  // H 类补充 #2 修复：mock 静态端口探测，消除真实环境端口占用的耦合
  // （测试目标是参数组装/进程生命周期语义，不需要真实 TCP bind 行为）
  savedCheckPortAvailable = LlamaCppServerManager.checkPortAvailable;
  checkPortMockedCalls = 0;
  LlamaCppServerManager.checkPortAvailable = async (_host, port) => {
    checkPortMockedCalls++;
    // 对所有测试显式配置的端口一律放行（非冲突环境模拟）
    // 即使 11435 被用户真实 llama-server 占用，也不影响断言
    void port;
    return true;
  };
});

// ⚠️ 快照**真实** `fetch` 并在用例后还原（2026-10-10 修复）：本文件多个用例直接
// `globalThis.fetch = mock(...)` 且**未还原**；Bun 全量 `bun test` 在**单进程**内按文件顺序执行 ⇒
// 泄漏到其后所有测试（实测：A2A 侧车 4 例 `TypeError: fetch is not a function`，隔离运行则全绿）。
const originalFetch = globalThis.fetch;

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.LIRI_DATA_DIR;
  LlamaCppServerManager.checkPortAvailable = savedCheckPortAvailable;
  globalThis.fetch = originalFetch;
});

/**
 * H 类补充 #1/#2/#3 修复：在 tmpDir 下创建"看起来存在的 GGUF 文件"（大小>0）。
 * 生产 start() 新增 statSync 预检查（K-2）：不存在/0 字节 → 直接 return 不 spawn。
 * 之前所有用例写的是 /tmp/models/...（Windows 不存在）→ spawnCalls=0 → procs[0] undefined TypeError。
 * 现在统一写入真实临时文件，确保 start() 能通过预检查走到 spawn 分支。
 * @returns 生成的绝对路径（应该直接填入 config.model）
 */
function touchValidGguf(filename = 'model.gguf', bytes = 8): string {
  const dir = join(tmpDir, 'models');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const path = join(dir, filename);
  // 前 4 字节 GGUF 魔数（语义正确；start 本身不校魔数，仅 ModelDownloadService._verifyFile 校验）
  // 后面 pad 0 填充到 bytes 大小（bytes>=8 默认，保证 size>0）
  const header = Buffer.from('GGUF', 'ascii');
  const pad = Buffer.alloc(Math.max(0, bytes - header.length), 0);
  writeFileSync(path, Buffer.concat([header, pad]));
  return path;
}

/**
 * 临时禁用当前版本的登记值（fake zip 与真实 SHA256 必然不符），用后恢复。
 * 所有走 ensureBinary 下载路径的用例都必须包一层，避免强校验拦截 fake 数据。
 */
function disableSha256(): () => void {
  const saved = EXPECTED_SHA256[LLAMA_VERSION];
  delete EXPECTED_SHA256[LLAMA_VERSION];
  return () => {
    if (saved) EXPECTED_SHA256[LLAMA_VERSION] = saved;
  };
}

// ── 用例 ───────────────────────────────────────────────────

describe('verifySha256', () => {
  it('当前锁定版本已登记期望值（强校验启用）', () => {
    const byVariant = EXPECTED_SHA256[LLAMA_VERSION];
    expect(byVariant).toBeDefined();
    // 全部平台变体均须登记（官方 GitHub Release digest），缺一即强校验缺口
    const variants = [
      'win-cpu-x64',
      'ubuntu-x64',
      'ubuntu-arm64',
      'macos-arm64',
      'macos-x64',
    ];
    for (const v of variants) {
      expect(byVariant).toHaveProperty(v);
      expect(byVariant[v]).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('未登记期望值时跳过强校验并返回实际值', () => {
    const data = Buffer.from('hello');
    const actual = verifySha256(data, undefined, 'b-test');
    expect(actual).toBe(
      '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'
    );
  });

  it('期望值匹配时通过', () => {
    const data = Buffer.from('hello');
    const expected =
      '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
    expect(() => verifySha256(data, expected, 'b-test')).not.toThrow();
  });

  it('期望值不匹配时抛错', () => {
    const data = Buffer.from('hello');
    expect(() => verifySha256(data, '0'.repeat(64), 'b-test')).toThrow(
      /SHA256 校验失败/
    );
  });
});

describe('ensureBinary（下载 + 解压）', () => {
  it('带顶层目录的 zip：下载并解压，二进制提升到 llama 目录根', async () => {
    const restore = disableSha256();
    try {
      const zipBuf = makeZip();
      const fetchMock = mock((url: string | URL) => {
        return Promise.resolve({
          ok: true,
          status: 200,
          arrayBuffer: async () => zipBuf,
        });
      });
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const mgr = new LlamaCppServerManager();
      await mgr.ensureBinary();

      expect(existsSync(resolveLlamaBinaryPath())).toBe(true);
      const urlStr = String(fetchMock.mock.calls[0]?.[0]);
      expect(urlStr).toContain('releases/download');
    } finally {
      restore();
    }
  });

  it('扁平结构 zip（真实官方格式）：全量解压到 llama 目录根', async () => {
    const restore = disableSha256();
    try {
      const zip = new AdmZip();
      // 平台自适应：非 win32 平台二进制无 .exe 后缀（resolveLlamaBinaryPath 同规则）
      const binaryName =
        process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
      zip.addFile(binaryName, Buffer.from('fake-exe'));
      zip.addFile('llama-server-impl.dll', Buffer.from('fake-impl-dll'));
      zip.addFile('ggml.dll', Buffer.from('fake-ggml'));
      globalThis.fetch = mock(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          arrayBuffer: async () => zip.toBuffer(),
        })
      ) as unknown as typeof fetch;

      const mgr = new LlamaCppServerManager();
      await mgr.ensureBinary();

      expect(existsSync(resolveLlamaBinaryPath())).toBe(true);
      // 配套 DLL 一并解压（llama-server 运行必需）
      expect(existsSync(join(resolveLlamaDir(), 'llama-server-impl.dll'))).toBe(
        true
      );
      expect(existsSync(join(resolveLlamaDir(), 'ggml.dll'))).toBe(true);
    } finally {
      restore();
    }
  });

  it('下载返回非 2xx 时抛错', async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve({ ok: false, status: 404 })
    ) as unknown as typeof fetch;

    const mgr = new LlamaCppServerManager();
    await expect(mgr.ensureBinary()).rejects.toThrow(/下载失败 HTTP 404/);
  });
});

describe('buildArgs（D4 参数组装纯函数）', () => {
  const base: LlamaServerConfig = {
    host: '127.0.0.1',
    port: 11435,
    model: '/models/x.gguf',
    autoStart: true,
    gpuLayers: 8,
    contextWindow: 8192,
    kvCache: 'medium',
    idleSleepSeconds: 300,
    threads: 4,
    batchSize: 512,
    temperature: 0.7,
    topK: 30,
    topP: 0.9,
    repeatPenalty: 1.05,
    seed: 42,
    noMmap: true,
    mlock: true,
    flashAttn: 'on',
  };

  it('全量参数完整组装（含 KV cache 档位映射与高级开关）', () => {
    const args = buildArgs(base);
    expect(args).toContain('--host');
    expect(args[args.indexOf('--host') + 1]).toBe('127.0.0.1');
    expect(args).toContain('--port');
    expect(args[args.indexOf('--port') + 1]).toBe('11435');
    expect(args).toContain('--model');
    expect(args[args.indexOf('--model') + 1]).toBe('/models/x.gguf');
    expect(args).toContain('--n-gpu-layers');
    expect(args[args.indexOf('--n-gpu-layers') + 1]).toBe('8');
    expect(args).toContain('--ctx-size');
    expect(args[args.indexOf('--ctx-size') + 1]).toBe('8192');
    // 2026-12-25：空闲休眠（llama-server 内建能力）释放 8GB 级模型的常驻内存
    expect(args).toContain('--sleep-idle-seconds');
    expect(args[args.indexOf('--sleep-idle-seconds') + 1]).toBe('300');
    // D1: KV cache 档位 → --cache-type-k/v
    expect(args[args.indexOf('--cache-type-k') + 1]).toBe('q8_0');
    expect(args[args.indexOf('--cache-type-v') + 1]).toBe('q8_0');
    // 线程/批大小显式传入
    expect(args[args.indexOf('--threads') + 1]).toBe('4');
    expect(args[args.indexOf('--batch-size') + 1]).toBe('512');
    // D2: 采样显式传默认值
    expect(args[args.indexOf('--temp') + 1]).toBe('0.7');
    expect(args[args.indexOf('--top-k') + 1]).toBe('30');
    expect(args[args.indexOf('--top-p') + 1]).toBe('0.9');
    expect(args[args.indexOf('--repeat-penalty') + 1]).toBe('1.05');
    expect(args[args.indexOf('--seed') + 1]).toBe('42');
    // 高级开关开启时传入
    expect(args).toContain('--no-mmap');
    expect(args).toContain('--mlock');
    expect(args[args.indexOf('--flash-attn') + 1]).toBe('on');
  });

  it('空闲休眠秒数可配置（0 = 不启用该参数）', () => {
    const custom = buildArgs({ ...base, idleSleepSeconds: 120 });
    expect(custom[custom.indexOf('--sleep-idle-seconds') + 1]).toBe('120');
    const disabled = buildArgs({ ...base, idleSleepSeconds: 0 });
    expect(disabled).not.toContain('--sleep-idle-seconds');
  });

  it('条件传参：threads/batchSize=0 与未开启高级开关时不拼参数', () => {
    const args = buildArgs({
      ...base,
      threads: 0,
      batchSize: 0,
      noMmap: false,
      mlock: false,
      flashAttn: 'auto',
    });
    expect(args).not.toContain('--threads');
    expect(args).not.toContain('--batch-size');
    expect(args).not.toContain('--no-mmap');
    expect(args).not.toContain('--mlock');
    expect(args[args.indexOf('--flash-attn') + 1]).toBe('auto');
  });

  it('KV cache 档位映射：low=q4_0 / medium=q8_0 / high=f16', () => {
    expect(
      buildArgs({ ...base, kvCache: 'low' })[
        buildArgs({ ...base, kvCache: 'low' }).indexOf('--cache-type-k') + 1
      ]
    ).toBe('q4_0');
    expect(
      buildArgs({ ...base, kvCache: 'high' })[
        buildArgs({ ...base, kvCache: 'high' }).indexOf('--cache-type-v') + 1
      ]
    ).toBe('f16');
  });
});

describe('validateConfig（扩展字段校验）', () => {
  it('非法 kvCache / temperature / topK / topP / flashAttn 时拒绝', () => {
    const mgr = new LlamaCppServerManager(() => ({}));
    expect(mgr.validateConfig({ kvCache: 'ultra' as never }).valid).toBe(false);
    expect(mgr.validateConfig({ temperature: 3 }).valid).toBe(false);
    expect(mgr.validateConfig({ topK: 0 }).valid).toBe(false);
    expect(mgr.validateConfig({ topP: 1.5 }).valid).toBe(false);
    expect(mgr.validateConfig({ flashAttn: 'maybe' as never }).valid).toBe(
      false
    );
  });

  it('合法扩展值通过', () => {
    const mgr = new LlamaCppServerManager(() => ({}));
    const r = mgr.validateConfig({
      kvCache: 'low',
      threads: 4,
      batchSize: 512,
      temperature: 1,
      topK: 40,
      topP: 0.95,
      repeatPenalty: 1.1,
      flashAttn: 'auto',
    });
    expect(r.valid).toBe(true);
  });

  // P3-2（复杂度清理）：补齐此前未覆盖的边界（路径存在性 / 端口 / 层数 / 上下文 /
  // 线程 / 批大小 / repeat-penalty），并锁定**多错并发时的字段顺序**（外移分段时最易被改坏）。
  it('边界校验：模型路径不存在与数值越界均拒绝', () => {
    const mgr = new LlamaCppServerManager(() => ({}));

    expect(
      mgr.validateConfig({ model: '__definitely_missing__.gguf' }).errors[0]
    ).toContain('GGUF 模型不存在');
    expect(mgr.validateConfig({ port: 70000 }).valid).toBe(false);
    expect(mgr.validateConfig({ port: 1.5 }).valid).toBe(false);
    expect(mgr.validateConfig({ gpuLayers: -1 }).valid).toBe(false);
    expect(mgr.validateConfig({ contextWindow: 511 }).valid).toBe(false);
    expect(mgr.validateConfig({ threads: 1.5 }).valid).toBe(false);
    expect(mgr.validateConfig({ batchSize: -1 }).valid).toBe(false);
    expect(mgr.validateConfig({ idleSleepSeconds: -1 }).valid).toBe(false);
    expect(mgr.validateConfig({ idleSleepSeconds: 1.5 }).valid).toBe(false);
    expect(mgr.validateConfig({ repeatPenalty: -0.1 }).valid).toBe(false);
  });

  it('模型文件存在 ⇒ 不产生模型路径错误', () => {
    const mgr = new LlamaCppServerManager(() => ({}));
    const modelPath = touchValidGguf('llama-validate-ok.gguf');

    const r = mgr.validateConfig({ model: modelPath });
    expect(r.valid).toBe(true);
  });

  it('多错并发 ⇒ 按字段固定顺序收集（model → port → … → flashAttn）', () => {
    const mgr = new LlamaCppServerManager(() => ({}));

    const r = mgr.validateConfig({
      model: '__definitely_missing__.gguf',
      port: 0,
      gpuLayers: -1,
      contextWindow: 1,
      kvCache: 'ultra' as never,
      threads: -1,
      batchSize: -1,
      temperature: 9,
      topK: 0,
      topP: 9,
      repeatPenalty: -1,
      flashAttn: 'maybe' as never,
    });

    expect(r.valid).toBe(false);
    const expectedOrder = [
      'GGUF 模型不存在',
      '端口无效',
      'GPU 层数无效',
      '上下文窗口无效',
      'KV cache 档位无效',
      '线程数无效',
      '批大小无效',
      '温度无效',
      'top-k 无效',
      'top-p 无效',
      'repeat-penalty 无效',
      'flash-attn 无效',
    ];
    expect(r.errors).toHaveLength(expectedOrder.length);
    expectedOrder.forEach((msg, i) => {
      expect(r.errors[i]).toContain(msg);
    });
  });
});

describe('start（拉起子进程）', () => {
  it('组装 --port/--model/--n-gpu-layers/--ctx-size 参数', async () => {
    const restore = disableSha256();
    // 下载二进制
    const zipBuf = makeZip();
    // H 类补充 #1：模型文件必须存在，否则 K-2 statSync 检查直接 return 不 spawn
    const modelPath = touchValidGguf('llama3.1-8b.gguf');
    let healthCalls = 0;
    const fetchMock = mock((url: string | URL) => {
      const u = String(url);
      if (u.includes('/health')) {
        healthCalls += 1;
        // 第 1 次（spawn 前探测）不可达；spawn 后探测返回就绪
        return Promise.resolve(healthRes(healthCalls > 1));
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: async () => zipBuf,
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    // H 类补充 #2：显式选不常被占用的 29711（配合 checkPortAvailable mock 形成双保险）
    const mgr = new LlamaCppServerManager(() => ({
      port: 29711,
      model: modelPath,
      gpuLayers: 8,
      contextWindow: 8192,
    }));
    await mgr.start();

    expect(spawnCalls).toHaveLength(1);
    const { cmd, args } = spawnCalls[0];
    expect(cmd).toContain('llama-server');
    expect(args).toContain('--port');
    expect(args[args.indexOf('--port') + 1]).toBe('29711');
    expect(args).toContain('--model');
    expect(args[args.indexOf('--model') + 1]).toBe(modelPath);
    expect(args).toContain('--n-gpu-layers');
    expect(args[args.indexOf('--n-gpu-layers') + 1]).toBe('8');
    expect(args).toContain('--ctx-size');
    // f2-1 验证：contextWindow:8192 在模型文件不存在时也被尊重（不兜底 4096）
    expect(args[args.indexOf('--ctx-size') + 1]).toBe('8192');

    // 清理：stop 避免悬挂
    await mgr.stop();
    restore();
  });

  it('spawn 后 /health 未就绪时不会提前判 ready（必须等待 reachable）', async () => {
    const restore = disableSha256();
    const zipBuf = makeZip();
    const modelPath = touchValidGguf('slow-ready.gguf');
    let healthCalls = 0;
    globalThis.fetch = mock((url: string | URL) => {
      const u = String(url);
      if (u.includes('/health')) {
        healthCalls += 1;
        // 第 1 次（spawn 前）不可达；spawn 后第 1 次仍不可达，第 2 次才就绪
        return Promise.resolve(healthRes(healthCalls >= 3));
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: async () => zipBuf,
      });
    }) as unknown as typeof fetch;

    const mgr = new LlamaCppServerManager(() => ({
      port: 29711,
      model: modelPath,
    }));
    try {
      await mgr.start();

      // 修复前：isServerRunning() 返回对象恒 truthy ⇒ spawn 后第一次探测就误判就绪
      expect(healthCalls).toBeGreaterThanOrEqual(3);
      const status = await mgr.getStatus();
      expect(status.running).toBe(true);
    } finally {
      await mgr.stop();
      restore();
    }
  });

  it('进程由本实例托管时 getStatus 不做 /health 探测（避免唤醒 sleeping 模型）', async () => {
    const restore = disableSha256();
    const zipBuf = makeZip();
    const modelPath = touchValidGguf('managed-status.gguf');
    let healthCalls = 0;
    globalThis.fetch = mock((url: string | URL) => {
      const u = String(url);
      if (u.includes('/health')) {
        healthCalls += 1;
        return Promise.resolve(healthRes(healthCalls > 1));
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: async () => zipBuf,
      });
    }) as unknown as typeof fetch;

    const mgr = new LlamaCppServerManager(() => ({
      port: 29711,
      model: modelPath,
    }));
    try {
      await mgr.start();
      const afterStart = healthCalls;

      await mgr.getStatus();
      await mgr.getStatus();

      // 自己有子进程句柄：退出事件已负责状态收敛；再探 /health 会唤醒 sleeping 的
      // llama-server 导致 15GB 模型重新加载，空闲休眠失效。
      expect(healthCalls).toBe(afterStart);
      expect((await mgr.getStatus()).running).toBe(true);
    } finally {
      await mgr.stop();
      restore();
    }
  });

  it('端口已有 llama-server 时直接接管，不重复拉起', async () => {
    const restore = disableSha256();
    const zipBuf = makeZip();
    globalThis.fetch = mock((url: string | URL) => {
      if (String(url).includes('/health')) {
        return Promise.resolve(healthRes(true)); // 一直可达
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: async () => zipBuf,
      });
    }) as unknown as typeof fetch;

    const mgr = new LlamaCppServerManager(() => ({
      model: '/tmp/models/x.gguf',
    }));
    await mgr.start();

    expect(spawnCalls).toHaveLength(0); // 接管而非拉起
    const status = await mgr.getStatus();
    expect(status.running).toBe(true);
    restore();
  });
});

describe('崩溃退避重启', () => {
  it('子进程非主动退出时记录 restartCount 并计划重启', async () => {
    const restore = disableSha256();
    const zipBuf = makeZip();
    // H 类补充 #3 修复：touch 真实 gguf，保证 start() 通过 K-2 预检查才会 spawn（否则 procs[0] undefined TypeError）
    const modelPath = touchValidGguf('x.gguf');
    let healthCalls = 0;
    globalThis.fetch = mock((url: string | URL) => {
      if (String(url).includes('/health')) {
        healthCalls += 1;
        return Promise.resolve(healthRes(healthCalls > 1));
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: async () => zipBuf,
      });
    }) as unknown as typeof fetch;

    const mgr = new LlamaCppServerManager(() => ({
      port: 29711,
      model: modelPath,
    }));
    await mgr.start();
    expect(spawnCalls).toHaveLength(1);

    // 模拟崩溃退出
    if (procs.length < 1) throw new Error('spawn 未执行，无法模拟进程退出');
    procs[0]._emit('exit', 1, null);
    await new Promise((r) => setTimeout(r, 10));

    const status = await mgr.getStatus();
    expect(status.restartCount).toBe(1);
    expect(status.lastError).toContain('退出');

    await mgr.stop();
    restore();
  });

  it('stop 后子进程退出不触发重启', async () => {
    const restore = disableSha256();
    const zipBuf = makeZip();
    const modelPath = touchValidGguf('x.gguf');
    let healthCalls = 0;
    globalThis.fetch = mock((url: string | URL) => {
      if (String(url).includes('/health')) {
        healthCalls += 1;
        return Promise.resolve(healthRes(healthCalls > 1));
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: async () => zipBuf,
      });
    }) as unknown as typeof fetch;

    const mgr = new LlamaCppServerManager(() => ({
      port: 29711,
      model: modelPath,
    }));
    await mgr.start();
    await mgr.stop();

    // stop 后崩溃退出 → 不重启（H 类补充 #3：procs[0] 守卫避免 start 未 spawn 时报 TypeError）
    if (procs.length < 1)
      throw new Error('spawn 未执行，无法验证 stop 后的退出语义');
    procs[0]._emit('exit', 1, null);
    await new Promise((r) => setTimeout(r, 10));

    const status = await mgr.getStatus();
    expect(status.restartCount).toBe(0);
    expect(status.status).toBe('stopped');
    restore();
  });
});
