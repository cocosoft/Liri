/**
 * VoiceInputTool 单元测试
 *
 * 覆盖语音识别工具的完整接口：
 * - getInfo() 工具信息
 * - validateInput() 输入验证
 * - userFacingName() 用户面名称
 * - getActivityDescription() 活动描述
 * - getToolUseSummary() 工具使用摘要
 * - execute() 各 action 路径（mock voiceService）
 * - 边界情况（重复 start、未录音时 stop、未知 action）
 */

import {
  describe,
  it,
  expect,
  mock,
  beforeEach,
  afterEach,
  spyOn,
} from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import voiceService, { STTRegistry } from '@openliri/service/services/voice';
import { TOOL_NAMES } from '@openliri/infra/constants/toolNames.generated';
import { getRealToolNamesForTask } from '../../src/tools/toolCategories';

// ============================================================
// Mock voiceService：模拟录音、识别、依赖检查
// ============================================================
type MockVoiceDeps = {
  available: boolean;
  missing: string[];
  installCommand: string | null;
  method: string | null;
  reason: string | null;
};

const mockVoiceService = {
  startRecording: mock((_onData: (chunk: Buffer) => void, _onEnd: () => void) =>
    Promise.resolve(true)
  ),
  stopRecording: mock(() => {}),
  recognize: mock((_audioData: Buffer) =>
    Promise.resolve({
      text: '识别结果文本',
      confidence: 0.95,
      isFinal: true,
      duration: 2.5,
      provider: 'cloud',
    })
  ),
  recognizeSpeech: mock((_audioData: Buffer, _options?: unknown) =>
    Promise.resolve({
      text: '文件识别结果',
      confidence: 0.9,
      isFinal: true,
      duration: 1.5,
      language: 'zh-CN',
      provider: 'local',
    })
  ),
  checkRecordingAvailability: mock(
    (): Promise<MockVoiceDeps> =>
      Promise.resolve({
        available: true,
        missing: [],
        installCommand: null,
        method: 'sox',
        reason: null,
      })
  ),
  checkVoiceDependencies: mock(
    (): Promise<MockVoiceDeps> =>
      Promise.resolve({
        available: true,
        missing: [],
        installCommand: null,
        method: 'sox',
        reason: null,
      })
  ),
};

/**
 * P0-8（2026-10-04）：原实现用 `mock.module('@openliri/service/services/voice', …)` **替换整个模块**
 * —— bun 的模块 mock 为**进程级全局且不可撤销**（`mock.restore()` 无效）⇒ 会泄漏给同进程
 * 后续文件。改用 `spyOn`：把**真实默认单例**（`VoiceInputTool` 以
 * `import voiceService from '@openliri/service/services/voice'` 使用的**同一对象**）的各方法**重定向**到
 * 本文件的 mock 对象（对象成员级、`afterEach` 还原；同 `resolveModelRoute.test.ts` 先例）。
 * 保留 `mockVoiceService.*` 的 `mockClear` / `mockImplementationOnce` / `toHaveBeenCalled` 用法不变。
 */
let restoreSpies: Array<() => void> = [];
beforeEach(() => {
  restoreSpies = [
    spyOn(voiceService, 'startRecording').mockImplementation((...a) =>
      mockVoiceService.startRecording(...a)
    ),
    spyOn(voiceService, 'stopRecording').mockImplementation(() =>
      mockVoiceService.stopRecording()
    ),
    spyOn(voiceService, 'recognize').mockImplementation((...a) =>
      mockVoiceService.recognize(...a)
    ),
    spyOn(voiceService, 'recognizeSpeech').mockImplementation((...a) =>
      mockVoiceService.recognizeSpeech(...a)
    ),
    spyOn(voiceService, 'checkRecordingAvailability').mockImplementation(() =>
      mockVoiceService.checkRecordingAvailability()
    ),
    spyOn(voiceService, 'checkVoiceDependencies').mockImplementation(() =>
      mockVoiceService.checkVoiceDependencies()
    ),
  ].map((s) => () => s.mockRestore());
});
afterEach(() => {
  for (const r of restoreSpies) r();
  restoreSpies = [];
});

// 动态导入
const { VoiceInputTool } =
  await import('@openliri/tool-media/VoiceInputTool/VoiceInputTool');
const { validateVoiceInputInput, VoiceInputOutputSchema } =
  await import('@openliri/tool-media/VoiceInputTool/schemas');
const { VOICE_INPUT_TOOL_NAME, VOICE_INPUT_DESCRIPTION, VOICE_INPUT_ALIASES } =
  await import('@openliri/tool-media/VoiceInputTool/constants');
const { VOICE_OUTPUT_TOOL_NAME } =
  await import('@openliri/tool-media/VoiceOutputTool/constants');

// ============================================================
// schemas 验证函数测试
// ============================================================

describe('validateVoiceInputInput', () => {
  it('action=start 应该验证成功', () => {
    const result = validateVoiceInputInput({ action: 'start' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.action).toBe('start');
    }
  });

  it('action=stop 应该验证成功', () => {
    const result = validateVoiceInputInput({ action: 'stop' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.action).toBe('stop');
    }
  });

  it('action=check 应该验证成功', () => {
    const result = validateVoiceInputInput({ action: 'check' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.action).toBe('check');
    }
  });

  it('缺少 action 应该验证失败', () => {
    const result = validateVoiceInputInput({});
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain('action');
    }
  });

  it('无效 action 应该验证失败', () => {
    const result = validateVoiceInputInput({ action: 'pause' });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain('action');
    }
  });

  it('输出 schema 要求 action 判别字段且校验通过', () => {
    expect(VoiceInputOutputSchema.safeParse({ recording: true }).success).toBe(
      false
    );
    expect(
      VoiceInputOutputSchema.safeParse({ action: 'start', recording: true })
        .success
    ).toBe(true);
  });

  it('传 null 应该验证失败', () => {
    const result = validateVoiceInputInput(null);
    expect(result.success).toBe(false);
  });

  it('传 undefined 应该验证失败', () => {
    const result = validateVoiceInputInput(undefined);
    expect(result.success).toBe(false);
  });

  it('应支持 language 选项', () => {
    const result = validateVoiceInputInput({
      action: 'start',
      language: 'en-US',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.language).toBe('en-US');
    }
  });
});

// ============================================================
// VoiceInputTool 测试
// ============================================================

describe('VoiceInputTool', () => {
  let tool: InstanceType<typeof VoiceInputTool>;
  let sttProvidersSpy: ReturnType<typeof spyOn>;
  let sttRegisterSpy: ReturnType<typeof spyOn>;
  let sttAvailableSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    tool = new VoiceInputTool();
    // 重置 mock 状态
    mockVoiceService.startRecording.mockClear();
    mockVoiceService.stopRecording.mockClear();
    mockVoiceService.recognize.mockClear();
    mockVoiceService.recognizeSpeech.mockClear();
    // 默认视为 STT 引擎已就绪（stop 路径已接入 ensureSTTProvidersReady）；
    // 需要验证"未就绪"的用例自行覆盖为 false。
    sttProvidersSpy = spyOn(STTRegistry, 'getAllProviders').mockReturnValue([
      { id: '__ready__' },
    ] as never);
    sttRegisterSpy = spyOn(STTRegistry, 'registerDefaults').mockResolvedValue(
      undefined
    );
    sttAvailableSpy = spyOn(
      STTRegistry,
      'hasAvailableProvider'
    ).mockResolvedValue(true);
  });

  afterEach(() => {
    sttProvidersSpy.mockRestore();
    sttRegisterSpy.mockRestore();
    sttAvailableSpy.mockRestore();
  });

  describe('getInfo()', () => {
    it('应返回正确的工具名称', () => {
      const info = tool.getInfo();
      expect(info.name).toBe(VOICE_INPUT_TOOL_NAME);
    });

    it('应返回正确的工具描述', () => {
      const info = tool.getInfo();
      expect(info.description).toBe(VOICE_INPUT_DESCRIPTION);
    });

    it('params 应包含 action / language / inputPath / segment / wakeWords', () => {
      const info = tool.getInfo();
      expect(info.params.length).toBe(5);

      const actionParam = info.params.find((p) => p.name === 'action');
      expect(actionParam).toBeDefined();
      expect(actionParam?.required).toBe(true);
      expect(actionParam?.enum).toEqual([
        'start',
        'stop',
        'check',
        'transcribeFile',
        'partial',
        'wakeStatus',
        'wakeStart',
        'wakeStop',
      ]);

      const langParam = info.params.find((p) => p.name === 'language');
      expect(langParam).toBeDefined();
      expect(langParam?.required).toBe(false);
      expect(langParam?.default).toBe('zh-CN');

      const inputPathParam = info.params.find((p) => p.name === 'inputPath');
      expect(inputPathParam).toBeDefined();
      expect(inputPathParam?.required).toBe(false);

      const segmentParam = info.params.find((p) => p.name === 'segment');
      expect(segmentParam).toBeDefined();
      expect(segmentParam?.default).toBe(true);

      const wakeWordsParam = info.params.find((p) => p.name === 'wakeWords');
      expect(wakeWordsParam).toBeDefined();
      expect(wakeWordsParam?.type).toBe('array');
      expect(wakeWordsParam?.required).toBe(false);
    });

    it('enabled 应为 true', () => {
      expect(tool.getInfo().enabled).toBe(true);
    });

    it('readOnly 应为 false', () => {
      expect(tool.getInfo().readOnly).toBe(false);
    });

    it('destructive 应为 false', () => {
      expect(tool.getInfo().destructive).toBe(false);
    });

    it('concurrencySafe 应为 true', () => {
      expect(tool.getInfo().concurrencySafe).toBe(true);
    });

    it('alwaysLoad 应为 false', () => {
      expect(tool.getInfo().alwaysLoad).toBe(false);
    });

    it('deferred 应为 false', () => {
      expect(tool.getInfo().deferred).toBe(false);
    });

    it('interruptBehavior 应为 block', () => {
      expect(tool.getInfo().interruptBehavior).toBe('block');
    });

    it('tags 应包含 AI 标签', () => {
      const info = tool.getInfo();
      expect(info.tags).toBeDefined();
      expect(info.tags?.length).toBeGreaterThan(0);
    });
  });

  describe('isEnabled()', () => {
    it('应返回 true', () => {
      expect(tool.isEnabled()).toBe(true);
    });
  });

  describe('isReadOnly()', () => {
    it('应返回 false', () => {
      expect(tool.isReadOnly()).toBe(false);
      expect(tool.isReadOnly({ action: 'start' })).toBe(false);
      expect(tool.isReadOnly({ action: 'stop' })).toBe(false);
    });
  });

  describe('isDestructive()', () => {
    it('应返回 false', () => {
      expect(tool.isDestructive()).toBe(false);
      expect(tool.isDestructive({ action: 'start' })).toBe(false);
    });
  });

  describe('isConcurrencySafe()', () => {
    it('录音相关 action 应返回 false，只读/文件转写保持 true', () => {
      expect(tool.isConcurrencySafe()).toBe(true);
      expect(tool.isConcurrencySafe({ action: 'start' })).toBe(false);
      expect(tool.isConcurrencySafe({ action: 'stop' })).toBe(false);
      expect(tool.isConcurrencySafe({ action: 'partial' })).toBe(false);
      expect(tool.isConcurrencySafe({ action: 'transcribeFile' })).toBe(true);
    });
  });

  describe('validateInput()', () => {
    it('有效 action=start 应验证通过', () => {
      const result = tool.validateInput({ action: 'start' });
      expect(result.result).toBe(true);
    });

    it('有效 action=stop 应验证通过', () => {
      const result = tool.validateInput({ action: 'stop' });
      expect(result.result).toBe(true);
    });

    it('有效 action=check 应验证通过', () => {
      const result = tool.validateInput({ action: 'check' });
      expect(result.result).toBe(true);
    });

    it('缺少 action 应验证失败', () => {
      const result = tool.validateInput({});
      expect(result.result).toBe(false);
      if (!result.result) {
        expect(result.message).toContain('Missing required parameter');
      }
    });

    it('无效 action 应验证失败', () => {
      const result = tool.validateInput({ action: 'pause' });
      expect(result.result).toBe(false);
      if (!result.result) {
        expect(result.message).toContain('action must be one of');
      }
    });

    it('无效 action=delete 应验证失败', () => {
      const result = tool.validateInput({ action: 'delete' });
      expect(result.result).toBe(false);
    });

    it('transcribeFile 缺少 inputPath 应验证失败', () => {
      const result = tool.validateInput({ action: 'transcribeFile' });
      expect(result.result).toBe(false);
      if (!result.result) {
        expect(result.message).toContain(
          'Missing required parameter: inputPath'
        );
      }
    });

    it('transcribeFile 带 inputPath 应验证通过', () => {
      const result = tool.validateInput({
        action: 'transcribeFile',
        inputPath: '/tmp/demo.wav',
      });
      expect(result.result).toBe(true);
    });
  });

  describe('userFacingName()', () => {
    it('action=start 应返回录音中名称', () => {
      expect(tool.userFacingName({ action: 'start' })).toBe(
        'Voice Input (Recording)'
      );
    });

    it('action=stop 应返回处理中名称', () => {
      expect(tool.userFacingName({ action: 'stop' })).toBe(
        'Voice Input (Processing)'
      );
    });

    it('action=check 或无输入应返回默认名称', () => {
      expect(tool.userFacingName({ action: 'check' })).toBe('Voice Input');
      expect(tool.userFacingName()).toBe('Voice Input');
    });
  });

  describe('getActivityDescription()', () => {
    it('action=start 应返回启动描述', () => {
      expect(tool.getActivityDescription({ action: 'start' })).toBe(
        'Starting voice input'
      );
    });

    it('action=stop 应返回处理描述', () => {
      expect(tool.getActivityDescription({ action: 'stop' })).toBe(
        'Processing voice input'
      );
    });

    it('action=check 应返回检查描述', () => {
      expect(tool.getActivityDescription({ action: 'check' })).toBe(
        'Checking voice input status'
      );
    });

    it('无 action 或未知 action 应返回 null', () => {
      expect(tool.getActivityDescription()).toBeNull();
      expect(tool.getActivityDescription({ action: 'unknown' })).toBeNull();
    });
  });

  describe('getToolUseSummary()', () => {
    it('action=start 应返回启动摘要', () => {
      expect(tool.getToolUseSummary({ action: 'start' })).toBe(
        'Start voice recording'
      );
    });

    it('action=stop 应返回停止摘要', () => {
      expect(tool.getToolUseSummary({ action: 'stop' })).toBe(
        'Stop recording and recognize speech'
      );
    });

    it('action=check 应返回检查摘要', () => {
      expect(tool.getToolUseSummary({ action: 'check' })).toBe(
        'Check voice input availability'
      );
    });

    it('无输入应返回 null', () => {
      expect(tool.getToolUseSummary()).toBeNull();
    });

    it('无 action 应返回 null', () => {
      expect(tool.getToolUseSummary({})).toBeNull();
    });
  });

  // ============================================================
  // execute() 测试
  // ============================================================

  describe('execute() — action=start', () => {
    it('录音成功应返回 SUCCESS 状态', async () => {
      const result = await tool.execute({ action: 'start' });

      expect(result.status).toBe('success');
      expect(result.output).toBe('语音输入已启动，请开始说话');
      expect(result.error).toBeUndefined();
    });

    // 2026-09-30（P1-3 B2-a）：工具载荷字段由 `result` 迁至 `data`（spec §2.2.1）⇒
    // 本文件**断言 ToolResult 载荷**的用例统一改读 `.data`；注意**不改** `validateInput`
    // 的 `{result: boolean}` 断言（那是同名不同物）。
    it('返回 data 应包含 recording=true', async () => {
      const result = await tool.execute({ action: 'start', language: 'en' });

      expect(result.data).toEqual({
        action: 'start',
        recording: true,
        language: 'en',
      });
    });

    it('metadata 应包含 language', async () => {
      const result = await tool.execute({ action: 'start', language: 'zh-CN' });

      expect(result.metadata).toEqual({ language: 'zh-CN' });
    });

    it('未传 language 时默认使用 zh-CN', async () => {
      const result = await tool.execute({ action: 'start' });

      expect(result.data).toEqual({
        action: 'start',
        recording: true,
        language: 'zh-CN',
      });
    });

    it('录音启动失败应返回 FAILURE 状态', async () => {
      mockVoiceService.startRecording.mockImplementationOnce(() =>
        Promise.resolve(false)
      );

      const result = await tool.execute({ action: 'start' });

      expect(result.status).toBe('failure');
      expect(result.error).toBe('Failed to start recording');
    });

    it('voiceService 抛出异常时不应崩溃', async () => {
      mockVoiceService.startRecording.mockImplementationOnce(() => {
        throw new Error('模拟录音故障');
      });

      const result = await tool.execute({ action: 'start' });

      expect(result.status).toBe('failure');
      expect(result.error).toContain('模拟录音故障');
    });
  });

  describe('execute() — action=stop', () => {
    it('未在录音时 stop 应返回 FAILURE', async () => {
      const result = await tool.execute({ action: 'stop' });

      expect(result.status).toBe('failure');
      expect(result.error).toBe('No recording in progress');
    });

    it('start 后 stop 应返回识别结果', async () => {
      // 先 start
      await tool.execute({ action: 'start' });

      // 再 stop
      const result = await tool.execute({ action: 'stop' });

      expect(result.status).toBe('success');
      // 识别结果经 data.text（成功路径）或 result.output 返回
      expect(
        (result.data as { text?: string } | null)?.text || result.output
      ).toBeDefined();
    });

    it('正常 stop 应调用 recognize', async () => {
      await tool.execute({ action: 'start' });
      await tool.execute({ action: 'stop' });

      // recognize 应被调用且收到音频数据
      expect(mockVoiceService.recognize).toHaveBeenCalled();
    });

    it('stop 识别返回空文本 ⇒ FAILURE（不允许 SUCCESS + 空文本）', async () => {
      mockVoiceService.recognize.mockImplementationOnce(() =>
        Promise.resolve({
          text: '   ',
          confidence: 0,
          isFinal: true,
          duration: 1,
          provider: 'local',
        })
      );
      await tool.execute({ action: 'start' });
      const result = await tool.execute({ action: 'stop' });
      expect(result.status).toBe('failure');
      expect(result.data).toBeNull();
      expect(result.error).toContain('未识别到语音内容');
    });

    it('stop 时 STT 引擎未就绪 ⇒ FAILURE + remediation，且不调用 recognize', async () => {
      sttProvidersSpy.mockReturnValue([] as never);
      sttRegisterSpy.mockResolvedValue(undefined);
      sttAvailableSpy.mockResolvedValue(false as never);
      await tool.execute({ action: 'start' });

      const result = await tool.execute({ action: 'stop' });
      expect(result.status).toBe('failure');
      expect(result.data).toBeNull();
      expect(result.error).toContain('STT 引擎未就绪');
      expect(result.error).toContain('pip install faster-whisper');
      expect(mockVoiceService.recognize).not.toHaveBeenCalled();
    });

    it('录音自然结束后 stop 仍应识别缓冲音频，不报没有正在进行的录音', async () => {
      let onDataCb: ((chunk: Buffer) => void) | undefined;
      let onEndCb: (() => void) | undefined;
      mockVoiceService.startRecording.mockImplementationOnce(
        (
          onData: (chunk: Buffer) => void,
          onEnd: () => void
        ): Promise<boolean> => {
          onDataCb = onData;
          onEndCb = onEnd;
          return Promise.resolve(true);
        }
      );

      await tool.execute({ action: 'start' });
      onDataCb?.(Buffer.alloc(3200, 0x11));
      onEndCb?.();

      const result = await tool.execute({ action: 'stop' });

      expect(result.status).toBe('success');
      expect(mockVoiceService.recognize).toHaveBeenCalledTimes(1);
      const audioArg = mockVoiceService.recognize.mock.calls[0]?.[0];
      expect(Buffer.isBuffer(audioArg)).toBe(true);
      expect((audioArg as Buffer).length).toBe(3200);

      // 缓冲已消费，再次 stop 应恢复“没有录音”失败
      const again = await tool.execute({ action: 'stop' });
      expect(again.status).toBe('failure');
      expect(again.error).toBe('No recording in progress');
    });
  });

  describe('execute() — action=check', () => {
    it('应返回依赖检查结果', async () => {
      const result = await tool.execute({ action: 'check' });

      expect(result.status).toBe('success');
      expect(result.data).toBeDefined();
      if (result.data) {
        const checkResult = result.data as Record<string, unknown>;
        expect(typeof checkResult.recording).toBe('boolean');
        expect(typeof checkResult.available).toBe('boolean');
        expect(typeof checkResult.dependenciesAvailable).toBe('boolean');
        expect(Array.isArray(checkResult.missing)).toBe(true);
      }
    });

    it('应检查录音可用性和语音依赖', async () => {
      await tool.execute({ action: 'check' });

      expect(mockVoiceService.checkRecordingAvailability).toHaveBeenCalled();
      expect(mockVoiceService.checkVoiceDependencies).toHaveBeenCalled();
    });
  });

  describe('execute() — 未知 action', () => {
    it('应返回 FAILURE 状态', async () => {
      const result = await tool.execute({ action: 'unknown' });

      expect(result.status).toBe('failure');
      expect(result.error).toContain('Unknown action');
    });
  });

  describe('execute() — 组合场景', () => {
    it('重复 start 应返回错误', async () => {
      await tool.execute({ action: 'start' });

      const result = await tool.execute({ action: 'start' });

      expect(result.status).toBe('failure');
      expect(result.error).toBe('Recording already in progress');
    });

    it('start → stop → start 应正常（先停止再重新开始）', async () => {
      // 第一次录音
      await tool.execute({ action: 'start' });
      const stopResult = await tool.execute({ action: 'stop' });
      expect(stopResult.status).toBe('success');

      // 第二次录音
      const startResult = await tool.execute({ action: 'start' });
      expect(startResult.status).toBe('success');
    });

    it('stop → stop 重复停止应返回错误', async () => {
      await tool.execute({ action: 'start' });
      await tool.execute({ action: 'stop' });

      const result = await tool.execute({ action: 'stop' });
      expect(result.status).toBe('failure');
      expect(result.error).toBe('No recording in progress');
    });

    it('check 不依赖录音状态，随时可用', async () => {
      // 未录音时 check
      const before = await tool.execute({ action: 'check' });
      expect(before.status).toBe('success');

      // 录音中 check
      await tool.execute({ action: 'start' });
      const during = await tool.execute({ action: 'check' });
      expect(during.status).toBe('success');
      expect((during.data as Record<string, unknown>)?.recording).toBe(true);

      // 停止后 check
      await tool.execute({ action: 'stop' });
      const after = await tool.execute({ action: 'check' });
      expect(after.status).toBe('success');
      expect((after.data as Record<string, unknown>)?.recording).toBe(false);
    });
  });

  describe('execute() — action=partial', () => {
    it('STT 返回无 Provider/失败结果时 partial 显式失败', async () => {
      let onDataCb: ((chunk: Buffer) => void) | undefined;
      mockVoiceService.startRecording.mockImplementationOnce(
        (
          onData: (chunk: Buffer) => void,
          _onEnd: () => void
        ): Promise<boolean> => {
          onDataCb = onData;
          return Promise.resolve(true);
        }
      );
      await tool.execute({ action: 'start' });
      onDataCb?.(Buffer.alloc(1024, 0x11));

      const transcribeSpy = spyOn(STTRegistry, 'transcribe').mockResolvedValue({
        text: '',
        confidence: 0,
        isFinal: true,
        provider: undefined,
      } as never);
      try {
        const result = await tool.execute({ action: 'partial' });
        expect(result.status).toBe('failure');
        expect(result.error).toMatch(/STT|Provider|识别/i);
      } finally {
        transcribeSpy.mockRestore();
      }
    });

    it('STT 成功但暂无文本时仍返回 SUCCESS + pending:true', async () => {
      let onDataCb: ((chunk: Buffer) => void) | undefined;
      mockVoiceService.startRecording.mockImplementationOnce(
        (
          onData: (chunk: Buffer) => void,
          _onEnd: () => void
        ): Promise<boolean> => {
          onDataCb = onData;
          return Promise.resolve(true);
        }
      );
      await tool.execute({ action: 'start' });
      onDataCb?.(Buffer.alloc(1024, 0x11));

      const transcribeSpy = spyOn(STTRegistry, 'transcribe').mockResolvedValue({
        text: '',
        confidence: 0.8,
        isFinal: true,
        provider: 'local',
      } as never);
      try {
        const result = await tool.execute({ action: 'partial' });
        expect(result.status).toBe('success');
        expect((result.data as { pending?: boolean }).pending).toBe(true);
      } finally {
        transcribeSpy.mockRestore();
      }
    });
  });
});

describe('voice_input 命名与可见性（G4/G1/G5）', () => {
  it('工具真名统一为 voice_input，别名包含自身且进入 TOOL_NAMES', () => {
    expect(VOICE_INPUT_TOOL_NAME).toBe('voice_input');
    expect(VOICE_INPUT_ALIASES).toContain('voice_input');
    expect(TOOL_NAMES).toContain('voice_input');
  });

  it('chat 任务面裁剪后包含 voice_input', () => {
    expect(getRealToolNamesForTask('chat')).toContain('voice_input');
  });

  it('VoiceOutput 命名归一且保持不装配（G10）', () => {
    expect(VOICE_OUTPUT_TOOL_NAME).toBe('voice_output');
    expect(TOOL_NAMES).not.toContain('voice_output');
  });
});

describe('voice_input transcribeFile（G2/G3/G8）', () => {
  let tool: InstanceType<typeof VoiceInputTool>;
  let dir: string;
  let wavPath: string;

  beforeEach(() => {
    tool = new VoiceInputTool();
    dir = mkdtempSync(join(tmpdir(), 'liri-voice-transcribe-'));
    wavPath = join(dir, 'sample.wav');
    writeFileSync(wavPath, Buffer.from('RIFF....WAVEfmt '));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('缺少 inputPath 应失败', async () => {
    const r = await tool.execute({ action: 'transcribeFile' });
    expect(r.status).toBe('failure');
    expect(r.error).toContain('Missing required parameter: inputPath');
  });

  it('文件不存在应明确失败并带路径', async () => {
    const missing = join(dir, 'missing.wav');
    const r = await tool.execute({
      action: 'transcribeFile',
      inputPath: missing,
    });
    expect(r.status).toBe('failure');
    expect(r.error).toContain('文件不存在');
    expect(r.error).toContain(missing);
    expect(r.data).toBeNull();
  });

  it('STT 引擎不可用时应明确失败，不允许 SUCCESS + 空文本', async () => {
    const restoreAll = spyOn(STTRegistry, 'getAllProviders').mockReturnValue(
      []
    );
    const restoreReg = spyOn(STTRegistry, 'registerDefaults').mockResolvedValue(
      undefined
    );
    const restoreAvail = spyOn(
      STTRegistry,
      'hasAvailableProvider'
    ).mockResolvedValue(false);
    try {
      const r = await tool.execute({
        action: 'transcribeFile',
        inputPath: wavPath,
      });
      expect(r.status).toBe('failure');
      expect(r.data).toBeNull();
      expect(r.error).toContain('STT 引擎未就绪');
      expect(mockVoiceService.recognizeSpeech).not.toHaveBeenCalled();
    } finally {
      restoreAll.mockRestore();
      restoreReg.mockRestore();
      restoreAvail.mockRestore();
    }
  });

  it('check 缺 faster_whisper 时输出可执行命令且 remediation 通过 schema（G6）', async () => {
    mockVoiceService.checkVoiceDependencies.mockImplementationOnce(() =>
      Promise.resolve({
        available: false,
        missing: ['faster_whisper'],
        installCommand: 'pip install faster-whisper',
        method: null,
        reason: null,
      })
    );
    const r = await tool.execute({ action: 'check' });
    expect(r.status).toBe('success');
    expect(r.output).toContain('pip install faster-whisper');
    const data = r.data as {
      remediation?: Array<{ missing: string; command?: string }>;
      providerMode?: string;
    };
    expect(data.remediation).toEqual([
      expect.objectContaining({
        missing: 'faster_whisper',
        command: 'pip install faster-whisper',
      }),
    ]);
    expect(data.providerMode).toBe('local');
    expect(VoiceInputOutputSchema.safeParse(r.data).success).toBe(true);
  });

  it('check 探测 STT 引擎未就绪 ⇒ available=false + missing faster_whisper + 可执行命令', async () => {
    const restoreAll = spyOn(STTRegistry, 'getAllProviders').mockReturnValue(
      []
    );
    const restoreReg = spyOn(STTRegistry, 'registerDefaults').mockResolvedValue(
      undefined
    );
    const restoreAvail = spyOn(
      STTRegistry,
      'hasAvailableProvider'
    ).mockResolvedValue(false);
    try {
      const r = await tool.execute({ action: 'check' });
      expect(r.status).toBe('success');
      const data = r.data as {
        available?: boolean;
        dependenciesAvailable?: boolean;
        missing?: string[];
        remediation?: Array<{ missing: string; command?: string }>;
      };
      expect(data.available).toBe(false);
      expect(data.dependenciesAvailable).toBe(false);
      expect(data.missing).toContain('faster_whisper');
      expect(data.remediation).toEqual([
        expect.objectContaining({
          missing: 'faster_whisper',
          command: 'pip install faster-whisper',
        }),
      ]);
      expect(r.output).toContain('pip install faster-whisper');
      expect(r.output).toContain('未就绪');
    } finally {
      restoreAll.mockRestore();
      restoreReg.mockRestore();
      restoreAvail.mockRestore();
    }
  });

  it('存在可用云端 provider 时 check 明示云端模式（G11）', async () => {
    const spy = spyOn(STTRegistry, 'getAvailableProviders').mockResolvedValue([
      { id: 'cloud', type: 'cloud', isAvailable: async () => true },
    ] as never);
    try {
      const r = await tool.execute({ action: 'check' });
      expect(r.status).toBe('success');
      expect(r.output).toContain('云端');
      expect((r.data as { providerMode?: string }).providerMode).toBe('cloud');
    } finally {
      spy.mockRestore();
    }
  });

  it('云端 provider 不可用时 check 仍报本地模式', async () => {
    const spy = spyOn(STTRegistry, 'getAvailableProviders').mockResolvedValue([
      { id: 'local', type: 'local', isAvailable: async () => true },
    ] as never);
    try {
      const r = await tool.execute({ action: 'check' });
      expect(r.status).toBe('success');
      expect((r.data as { providerMode?: string }).providerMode).toBe('local');
    } finally {
      spy.mockRestore();
    }
  });

  it('文件转写成功应返回 text/provider/durationMs/segments 且通过输出 schema', async () => {
    const restoreAll = spyOn(STTRegistry, 'getAllProviders').mockReturnValue([
      { id: '__test__' },
    ] as never);
    const restoreAvail = spyOn(
      STTRegistry,
      'hasAvailableProvider'
    ).mockResolvedValue(true);
    mockVoiceService.recognizeSpeech.mockImplementationOnce(() =>
      Promise.resolve({
        text: '文件识别结果',
        confidence: 0.9,
        isFinal: true,
        duration: 1.5,
        language: 'zh-CN',
        provider: 'local',
        segments: [
          { start: 0, end: 1, text: '文件', confidence: 0.9 },
          { start: 1, end: 1.5, text: '识别结果', confidence: 0.9 },
        ],
      })
    );
    try {
      const r = await tool.execute({
        action: 'transcribeFile',
        inputPath: wavPath,
        language: 'zh-CN',
      });
      expect(r.status).toBe('success');
      expect(r.data).toMatchObject({
        text: '文件识别结果',
        provider: 'local',
        durationMs: 1500,
      });
      expect(
        (r.data as { segments?: Array<{ text: string }> }).segments
      ).toHaveLength(2);
      expect(VoiceInputOutputSchema.safeParse(r.data).success).toBe(true);
    } finally {
      restoreAll.mockRestore();
      restoreAvail.mockRestore();
    }
  });

  it('并发两次 transcribeFile 均成功（G9 状态隔离）', async () => {
    const restoreAll = spyOn(STTRegistry, 'getAllProviders').mockReturnValue([
      { id: '__test__' },
    ] as never);
    const restoreAvail = spyOn(
      STTRegistry,
      'hasAvailableProvider'
    ).mockResolvedValue(true);
    mockVoiceService.recognizeSpeech.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return {
        text: '并发识别结果',
        confidence: 0.9,
        isFinal: true,
        duration: 1,
        language: 'zh-CN',
        provider: 'local',
      };
    });
    try {
      const [a, b] = await Promise.all([
        tool.execute({ action: 'transcribeFile', inputPath: wavPath }),
        tool.execute({ action: 'transcribeFile', inputPath: wavPath }),
      ]);
      expect(a.status).toBe('success');
      expect(b.status).toBe('success');
      expect((a.data as { text?: string }).text).toBe('并发识别结果');
      expect((b.data as { text?: string }).text).toBe('并发识别结果');
    } finally {
      restoreAll.mockRestore();
      restoreAvail.mockRestore();
    }
  });
});
