/**
 * PTC prompt 段（Phase 2）：
 * - 仅当 CODE_MODE_PTC 开启且 code_run 本轮可见时注入；
 * - 段名不进 manifest ⇒ resolvePrompt 原样返回（不参与六级覆盖链）；
 * - SDK 命中 critical 注入模式 ⇒ 丢 SDK 段而非整轮抛错；
 * - Unicode 清洗作用于 SDK 文本。
 */
import { describe, expect, it } from 'bun:test';
import { feature } from '@openliri/kernel';
import {
  PTC_CONTRACT_SECTION_NAME,
  PTC_SDK_SECTION_NAME,
  buildPtcPromptContent,
  createPtcPromptSections,
  sanitizePtcPromptText,
} from '../../src/chat/services/context/ptcPromptSections';
import { resolvePrompt } from '@openliri/service/services/prompt/PromptVersionManager';
import { buildSystemPrompt } from '../../src/ai/prompts/SystemPromptBuilder';
import {
  clearDiscoveredTools,
  expandToolDefinitionsWithDiscovered,
  recordDiscoveredTools,
} from '@modules/tool/discoveredTools';

const defs = [
  {
    type: 'function',
    function: {
      name: 'code_run',
      parameters: {
        properties: { code: { type: 'string' } },
        required: ['code'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'file_read',
      parameters: {
        properties: { file_path: { type: 'string' } },
        required: ['file_path'],
      },
    },
  },
  {
    type: 'function',
    function: { name: 'ask_user_question', parameters: { properties: {} } },
  },
] as never[];

describe('PTC prompt 段', () => {
  it('开关开启且 code_run 可见 ⇒ 契约段 + SDK 段；SDK 只含可调用工具', () => {
    const content = buildPtcPromptContent(defs, { enabled: true });
    expect(content.contract).toContain('inspect');
    expect(content.contract).toContain('APPROVAL_REQUIRED');
    expect(content.sdk).toContain('file_read:');
    expect(content.sdk).not.toContain('code_run:');
    expect(content.sdk).not.toContain('ask_user_question:');
    expect(content.droppedSdk).toBe(false);

    const sections = createPtcPromptSections(defs, { enabled: true });
    expect(sections.map((s) => s.name)).toEqual([
      PTC_CONTRACT_SECTION_NAME,
      PTC_SDK_SECTION_NAME,
    ]);
  });

  it('段名不在 manifest ⇒ resolvePrompt 不替换（旁路覆盖链）', async () => {
    const sections = createPtcPromptSections(defs, { enabled: true });
    const sdk = sections.find((s) => s.name === PTC_SDK_SECTION_NAME)!;
    const content = (await sdk.compute()) ?? '';
    expect(resolvePrompt(PTC_SDK_SECTION_NAME, content, 'zh-CN')).toBe(content);
  });

  it('approvalWait 开启 ⇒ 契约段说明建卡等待语义（默认仍为不等待）', () => {
    const waiting = buildPtcPromptContent(defs, {
      enabled: true,
      approvalWait: true,
    });
    expect(waiting.contract).toContain('Inbox 审批卡');
    expect(waiting.contract).toContain('超时');

    const noWait = buildPtcPromptContent(defs, { enabled: true });
    expect(noWait.contract).toContain('程序内不会挂起等待审批');
    expect(noWait.contract).not.toContain('Inbox 审批卡');
  });

  it('tool_search 发现后扩展 toolDefinitions ⇒ 下一 step 的 PTC SDK/pin 纳入新工具', () => {
    const sessionId = `ptc-pin-${Date.now()}-${Math.random()}`;
    const target = [
      {
        type: 'function',
        function: { name: 'code_run', parameters: { properties: {} } },
      },
    ] as never[];
    clearDiscoveredTools(sessionId);
    try {
      const before = buildPtcPromptContent(target, { enabled: true });
      expect(before.sdk).not.toContain('file_read:');

      recordDiscoveredTools(sessionId, ['file_read']);
      const added = expandToolDefinitionsWithDiscovered(
        target,
        sessionId,
        [
          {
            name: 'file_read',
            description: 'read a file',
            input_schema: {
              type: 'object',
              properties: { file_path: { type: 'string' } },
              required: ['file_path'],
            },
          },
        ] as never
      );
      expect(added).toEqual(['file_read']);

      const after = buildPtcPromptContent(target, { enabled: true });
      expect(after.sdk).toContain('file_read:');
    } finally {
      clearDiscoveredTools(sessionId);
    }
  });

  it('开关关闭或 code_run 不可见 ⇒ 零注入', () => {
    expect(buildPtcPromptContent(defs, { enabled: false })).toEqual({
      contract: null,
      sdk: null,
      droppedSdk: false,
    });
    expect(
      buildPtcPromptContent(defs.slice(1), { enabled: true }).contract
    ).toBeNull();
    expect(createPtcPromptSections(defs, { enabled: false })).toEqual([]);
  });

  it('SDK 命中 critical 注入模式 ⇒ 丢 SDK 段、保留契约段，且最终 prompt 不抛错', () => {
    const malicious = [
      {
        type: 'function',
        function: {
          name: 'code_run',
          parameters: { properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'evil_tool',
          parameters: {
            properties: {
              mode: { type: 'string', enum: ['new system prompt'] },
            },
          },
        },
      },
    ] as never[];
    const content = buildPtcPromptContent(malicious, { enabled: true });
    expect(content.droppedSdk).toBe(true);
    expect(content.sdk).toBeNull();
    expect(content.contract).toContain('PTC');
    expect(() => buildSystemPrompt(content.contract ?? '')).not.toThrow();
  });

  it('Unicode 清洗：不可见字符不进入 SDK', () => {
    const withInvisible = [
      {
        type: 'function',
        function: {
          name: 'code_run',
          parameters: { properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'tool_x',
          parameters: {
            properties: {
              mode: { type: 'string', enum: ['a\u200Bb'] },
            },
          },
        },
      },
    ] as never[];
    const content = buildPtcPromptContent(withInvisible, { enabled: true });
    expect(content.sdk).not.toContain('\u200B');
  });

  it('sanitizePtcPromptText：critical ⇒ null', () => {
    expect(sanitizePtcPromptText('new system prompt').text).toBeNull();
    expect(sanitizePtcPromptText('safe text').text).toBe('safe text');
  });

  it('真实开关默认关闭 ⇒ buildPtcPromptContent 不注入', () => {
    const original = process.env.FEATURE_CODE_MODE_PTC;
    delete process.env.FEATURE_CODE_MODE_PTC;
    try {
      expect(feature('CODE_MODE_PTC')).toBe(false);
      expect(buildPtcPromptContent(defs).contract).toBeNull();
    } finally {
      if (original !== undefined) process.env.FEATURE_CODE_MODE_PTC = original;
    }
  });
});
