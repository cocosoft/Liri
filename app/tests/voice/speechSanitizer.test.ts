/**
 * #1851：嘴巴可读化改写层（SpeechSanitizer）与 TTSTool 接入回归。
 */
import { describe, it, expect, spyOn, afterEach } from 'bun:test';
import { sanitizeForSpeech } from '@openliri/tool-media/speechSanitizer';
import { TTSTool } from '@openliri/tool-media/TTSTool';
import voiceService from '@openliri/service/services/voice';

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

describe('#1851 SpeechSanitizer', () => {
  it('混合文本：省略代码块/表格/路径/URL/哈希/单行代码，保留可读正文与行内标识符', () => {
    const mixed = [
      '请先看 `foo()` 的说明：https://example.com/docs',
      '',
      '```ts',
      'const a = 1;',
      'console.log(a);',
      '```',
      '',
      '| 列A | 列B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '相关路径 /a/b/c.ts:12 和 C:\\proj\\x.ts，以及 if (x) return;',
      '哈希 abcdef1234567890 也要忽略。',
    ].join('\n');

    const result = sanitizeForSpeech(mixed);
    expect(result.speakable).not.toContain('```');
    expect(result.speakable).not.toContain('https://example.com');
    expect(result.speakable).not.toContain('/a/b/c.ts');
    expect(result.speakable).not.toContain('C:\\proj\\x.ts');
    expect(result.speakable).not.toContain('| 列A |');
    expect(result.speakable).not.toContain('if (x) return;');
    expect(result.speakable).not.toContain('abcdef1234567890');
    expect(result.speakable).toContain('foo()');
    expect(result.speakable).toContain('一段 2 行的代码');
    expect(result.speakable).toContain('一张表格');

    const kinds = result.omitted.map((item) => item.kind);
    expect(kinds).toContain('code_block');
    expect(kinds).toContain('table');
    expect(kinds).toContain('path');
    expect(kinds).toContain('url');
    expect(kinds).toContain('hash');
    expect(result.omitted.every((item) => item.preview.length > 0)).toBe(true);
  });

  it('纯文本/行内代码保留，不产生误省略', () => {
    const result = sanitizeForSpeech('请运行 `bun test` 验证结果。');
    expect(result.speakable).toBe('请运行 bun test 验证结果。');
    expect(result.omitted).toEqual([]);
  });
});

describe('#1851 TTSTool 接入 SpeechSanitizer', () => {
  it('speak 只发送可朗读文本，并返回 sanitized 长度与省略回执', async () => {
    const spoken: string[] = [];
    const speakSpy = spyOn(voiceService, 'speak').mockImplementation(
      async (args: { text?: string } | string) => {
        spoken.push(typeof args === 'string' ? args : String(args.text ?? ''));
        return undefined as never;
      }
    );
    restore = () => speakSpy.mockRestore();

    const raw = '请看：\n```js\nconst x = 1;\n```\n结束';
    const tool = new TTSTool();
    const result = await tool.execute(
      { action: 'speak', text: raw, voice: 'zh-CN-XiaoxiaoNeural' },
      { options: { cwd: process.cwd() } } as never
    );

    expect(result.success).toBe(true);
    expect(spoken).toHaveLength(1);
    expect(spoken[0]).not.toContain('```');
    const data = result.data as {
      textLength: number;
      originalTextLength: number;
      omittedCount: number;
      omitted: Array<{ kind: string }>;
    };
    expect(data.originalTextLength).toBe(raw.length);
    expect(data.textLength).toBe(spoken[0].length);
    expect(data.omittedCount).toBeGreaterThan(0);
    expect(data.omitted[0]?.kind).toBe('code_block');
  });
});
