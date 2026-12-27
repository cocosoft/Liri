/**
 * TTS Provider getVoices 副本隔离回归（Issue #1580）
 */
import { describe, it, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { OpenAITTSProvider } from '@openliri/service/services/voice/services/openAITTSProvider';
import { EdgeTTSProvider } from '@openliri/service/services/voice/services/edgeTTSProvider';
import { CommandTTSProvider } from '@openliri/service/services/voice/services/commandTTSProvider';
import { PiperTTSProvider } from '@openliri/service/services/voice/services/piperTTSProvider';

describe('TTS Provider getVoices 隔离', () => {
  it('修改 getVoices 返回列表/对象不影响后续调用', () => {
    const piperDir = mkdtempSync(join(tmpdir(), 'piper-voices-iso-'));
    writeFileSync(join(piperDir, 'en_US-lessac-medium.onnx'), '');
    try {
      const providers = [
        new OpenAITTSProvider({ apiKey: 'test-key' }),
        new EdgeTTSProvider(),
        new CommandTTSProvider(),
        new PiperTTSProvider({
          modelDir: piperDir,
          defaultVoice: 'en_US-lessac-medium',
        }),
      ];

      for (const provider of providers) {
        const list = provider.getVoices();
        expect(list.length).toBeGreaterThan(0);
        const first = list[0]!;
        const originalName = first.name;
        const originalLength = list.length;
        first.name = 'hacked';
        list.push({ ...first, id: 'injected' });

        const again = provider.getVoices();
        expect(again[0]?.name).toBe(originalName);
        expect(again.length).toBe(originalLength);
      }
    } finally {
      rmSync(piperDir, { recursive: true, force: true });
    }
  });
});
