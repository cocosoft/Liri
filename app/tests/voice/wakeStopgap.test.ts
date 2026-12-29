/**
 * #1780：唤醒词音频闭环 HTTP/工具入口回归。
 *
 * - HTTP /v1/voice/wake/start：STT 未就绪 ⇒ 503；可用 ⇒ 实际进入 listening 并持久化触发词；
 * - voice_input wakeStart/wakeStop：同步真实监听生命周期。
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  spyOn,
} from 'bun:test';
import type http from 'http';
import { Readable } from 'stream';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { STTRegistry } from '@openliri/service/services/voice';
import {
  loadVoiceWakeConfig,
  resetWakeManager,
  isWakeListening,
} from '@openliri/service/voice/VoiceWakeManager';
import { handleWakeStart } from '../../src/infrastructure/http/handlers/voice-handlers';
import { VoiceInputTool } from '@openliri/tool-media/VoiceInputTool/VoiceInputTool';

const HOME_KEY = 'LIRI_HOME';
const originalHome = process.env[HOME_KEY];
const testHome = mkdtempSync(join(tmpdir(), 'liri-wake-stopgap-'));
process.env[HOME_KEY] = testHome;

function makeReq(body?: string): http.IncomingMessage {
  const stream = Readable.from(
    body === undefined ? [] : [Buffer.from(body, 'utf-8')]
  );
  return Object.assign(stream, {
    method: 'POST',
    url: '/v1/voice/wake/start',
    headers: {},
  }) as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({
      status: out.status,
      body: out.body ? (JSON.parse(out.body) as Record<string, unknown>) : {},
    }),
  };
}

let restoreSpies: Array<() => void> = [];

beforeEach(() => {
  resetWakeManager();
  const registerSpy = spyOn(STTRegistry, 'registerDefaults').mockResolvedValue(
    undefined
  );
  const availableSpy = spyOn(
    STTRegistry,
    'hasAvailableProvider'
  ).mockResolvedValue(true as never);
  restoreSpies = [
    () => registerSpy.mockRestore(),
    () => availableSpy.mockRestore(),
  ];
});

afterEach(() => {
  for (const r of restoreSpies) r();
  restoreSpies = [];
  resetWakeManager();
});

afterAll(() => {
  resetWakeManager();
  rmSync(testHome, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env[HOME_KEY];
  else process.env[HOME_KEY] = originalHome;
});

describe('#1780 唤醒词 HTTP/工具入口', () => {
  it('voice_input wakeStart 启动监听并持久化触发词；wakeStop 停止', async () => {
    const tool = new VoiceInputTool();
    const started = await tool.execute({
      action: 'wakeStart',
      wakeWords: ['Hello Liri', '小鸟小鸟'],
    });
    expect(started.status).toBe('success');
    expect(started.data).toMatchObject({ listening: true });
    expect(isWakeListening()).toBe(true);
    expect((await loadVoiceWakeConfig()).triggers).toEqual([
      'hello liri',
      '小鸟小鸟',
    ]);

    const stopped = await tool.execute({ action: 'wakeStop' });
    expect(stopped.status).toBe('success');
    expect(stopped.data).toMatchObject({ listening: false });
    expect(isWakeListening()).toBe(false);
  });

  it('HTTP /v1/voice/wake/start 在 STT 未就绪时返回 503 且不进入 listening', async () => {
    restoreSpies[1]?.();
    const availableSpy = spyOn(
      STTRegistry,
      'hasAvailableProvider'
    ).mockResolvedValue(false as never);
    restoreSpies[1] = () => availableSpy.mockRestore();

    const { res, read } = makeRes();
    await handleWakeStart(makeReq('{}'), res);
    expect(read().status).toBe(503);
    expect((read().body.error as { code?: string } | undefined)?.code).toBe(
      'stt_unavailable'
    );
    expect(isWakeListening()).toBe(false);
  });

  it('HTTP /v1/voice/wake/start 成功返回 listening 与触发词', async () => {
    const { res, read } = makeRes();
    await handleWakeStart(
      makeReq(JSON.stringify({ triggers: ['Computer'] })),
      res
    );
    expect(read().status).toBe(200);
    expect(read().body).toMatchObject({
      success: true,
      status: 'listening',
      listening: true,
      triggers: ['computer'],
    });
    expect(isWakeListening()).toBe(true);
  });

  it('wakeStart 的 wakeWords 非法 ⇒ 校验失败', () => {
    const tool = new VoiceInputTool();
    const r = tool.validateInput({
      action: 'wakeStart',
      wakeWords: ['ok', '   '],
    });
    expect(r.result).toBe(false);
  });
});
