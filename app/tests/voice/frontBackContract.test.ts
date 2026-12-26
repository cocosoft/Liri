/**
 * 前后端语音契约静态守门。
 *
 * 防回归：客户端语音/TTS 页面与后端端点、配置字段白名单保持一致。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const REPO_DIR = resolve(import.meta.dir, '../../..');
const read = (relative: string): string =>
  readFileSync(resolve(REPO_DIR, relative), 'utf8');

describe('前后端语音契约（静态守门）', () => {
  it('人设编辑器使用 TTS Provider 列表，不误用 STT 的 /v1/voice/providers', () => {
    const src = read('client/src/components/views/TTSPersonaEditor.tsx');
    expect(src).toContain('"/v1/tts/providers"');
    expect(src).not.toContain('"/v1/voice/providers"');
  });

  it('getTTSProviders 读取 /v1/tts/providers，STT Provider 仍走 /v1/voice/providers', () => {
    const src = read('client/src/services/voiceService.ts');
    const ttsFn = src.slice(
      src.indexOf('async getTTSProviders'),
      src.indexOf('async getTTSProvidersDetail')
    );
    expect(ttsFn).toContain('ENDPOINTS.tts.providers');
    expect(ttsFn).not.toContain('ENDPOINTS.voice.providers');
    expect(src).toContain('ENDPOINTS.voice.providers');
  });

  it('Piper 配置表单字段与后端白名单一致（不含 executablePath/modelPath）', () => {
    const ui = read('client/src/components/views/TTSProviderConfig.tsx');
    const piperBlock = ui.slice(
      ui.indexOf('case "piper":'),
      ui.indexOf('case "commandtts"')
    );
    expect(piperBlock).toContain('defaultVoice');
    expect(piperBlock).toContain('defaultSpeed');
    expect(piperBlock).toContain('timeoutMs');
    expect(piperBlock).not.toContain('executablePath');
    expect(piperBlock).not.toContain('modelPath');

    const handler = read(
      'app/src/infrastructure/http/handlers/voice-handlers.ts'
    );
    const whitelistLine = handler
      .split('\n')
      .find((line) => line.includes('piper: ['));
    expect(whitelistLine).toBeDefined();
    expect(whitelistLine).toContain('defaultVoice');
    expect(whitelistLine).toContain('defaultSpeed');
    expect(whitelistLine).toContain('timeoutMs');
  });

  it('Edge 配置表单字段与后端白名单一致（voice/rate/pitch）', () => {
    const ui = read('client/src/components/views/TTSProviderConfig.tsx');
    const edgeBlock = ui.slice(
      ui.indexOf('case "edge":'),
      ui.indexOf('case "pipertts"')
    );
    expect(edgeBlock).toContain('voice');
    expect(edgeBlock).toContain('rate');
    expect(edgeBlock).toContain('pitch');
    const handler = read(
      'app/src/infrastructure/http/handlers/voice-handlers.ts'
    );
    const whitelistLine = handler
      .split('\n')
      .find((line) => line.includes('edge: ['));
    expect(whitelistLine).toContain('voice');
    expect(whitelistLine).toContain('rate');
    expect(whitelistLine).toContain('pitch');
  });

  it('OpenAI 配置表单字段与后端白名单一致（apiKey/model/format）', () => {
    const ui = read('client/src/components/views/TTSProviderConfig.tsx');
    const openaiBlock = ui.slice(
      ui.indexOf('case "openai":'),
      ui.indexOf('case "edgetts":')
    );
    expect(openaiBlock).toContain('apiKey');
    expect(openaiBlock).toContain('model');
    expect(openaiBlock).toContain('format');
    const handler = read(
      'app/src/infrastructure/http/handlers/voice-handlers.ts'
    );
    const whitelistLine = handler
      .split('\n')
      .find((line) => line.includes('openai: ['));
    expect(whitelistLine).toContain('apiKey');
    expect(whitelistLine).toContain('model');
    expect(whitelistLine).toContain('format');
  });

  it('聊天自动 TTS 透传设置中的 voiceId', () => {
    const src = read('client/src/components/ChatArea/ChatArea.tsx');
    expect(src).toMatch(
      /synthesizeSpeech\(\s*content\s*,\s*voiceSettings\?\.config\?\.voiceId\s*\)/
    );
  });

  it('设置 PUT 响应同时返回 value 与 config，客户端兼容两种包装', () => {
    const handler = read(
      'app/src/infrastructure/http/handlers/voice-handlers.ts'
    );
    const updateBlock = handler.slice(
      handler.indexOf('export async function handleUpdateVoiceSettings'),
      handler.indexOf('export async function handleStartVoiceSession')
    );
    expect(updateBlock).toContain('value: settings');
    expect(updateBlock).toContain('config: settings.config');

    const client = read('client/src/services/voiceService.ts');
    expect(client).toContain('unwrapVoiceSettings');
    expect(client).toContain('ENDPOINTS.voice.settings');
  });
});
