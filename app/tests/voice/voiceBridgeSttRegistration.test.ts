// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * VoiceServiceBridge STT 注册接线守卫（2026-12-16）：
 * 构造期同步注册本地 Whisper + SenseVoice，与 voice_input / HTTP 转写同源。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import { VoiceServiceBridge } from '@openliri/service/voice/VoiceServiceBridge';

let restoreRegister: (() => void) | null = null;

afterEach(() => {
  restoreRegister?.();
  restoreRegister = null;
});

describe('VoiceServiceBridge STT Provider 注册', () => {
  it('构造时注册 local 与 sensevoice（云端隐私门默认关闭 ⇒ 不注册 cloud/stream）', () => {
    const prevAllow = process.env['LIRI_ALLOW_CLOUD_STT'];
    delete process.env['LIRI_ALLOW_CLOUD_STT'];
    const register = spyOn(STTRegistry, 'register').mockImplementation(
      () => {}
    );
    restoreRegister = () => register.mockRestore();
    try {
      new VoiceServiceBridge({ service: { ttsEnabled: false } });
      const ids = register.mock.calls.map(
        (call) => (call[0] as { id: string }).id
      );
      expect(ids).toContain('local');
      expect(ids).toContain('sensevoice');
      expect(ids).not.toContain('cloud');
      expect(ids).not.toContain('stream');
    } finally {
      if (prevAllow === undefined) delete process.env['LIRI_ALLOW_CLOUD_STT'];
      else process.env['LIRI_ALLOW_CLOUD_STT'] = prevAllow;
    }
  });
});
