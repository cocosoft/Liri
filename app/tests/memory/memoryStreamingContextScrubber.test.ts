/**
 * GitHub #276：流式上下文擦洗器不重复输出、不泄露标签内容、支持跨 chunk 标签。
 */
import { describe, expect, it } from 'bun:test';
import { StreamingContextScrubber } from '@openliri/infra/memory/StreamingContextScrubber';

function feedChunks(chunks: string[]): {
  output: string;
  flushed: string;
  scrubber: StreamingContextScrubber;
} {
  const scrubber = new StreamingContextScrubber();
  let output = '';
  for (const chunk of chunks) output += scrubber.feed(chunk);
  const flushed = scrubber.flush();
  return { output, flushed, scrubber };
}

describe('StreamingContextScrubber 流式擦洗（#276）', () => {
  it('单 chunk 标签前后文本不重复，标签内容不泄露', () => {
    const { output, flushed } = feedChunks([
      'hello <memory-context>secret</memory-context> world',
    ]);
    expect(output).toBe('hello  world');
    expect(flushed).toBe('');
  });

  it('标签跨 chunk 切分仍被完整剥离', () => {
    const { output, flushed } = feedChunks([
      'hello <memo',
      'ry-context>sec',
      'ret</memory-c',
      'ontext> world',
    ]);
    expect(output).toBe('hello  world');
    expect(flushed).toBe('');
  });

  it('嵌套标签与自闭合标签被剥离', () => {
    const { output } = feedChunks([
      'a<memory-context>x<system-info>y</system-info>z</memory-context>b',
      '<environment/>c',
    ]);
    expect(output).toBe('abc');
  });

  it('未闭合标签内部内容被丢弃，正常文本半截标签在 flush 返回', () => {
    const { output, flushed } = feedChunks([
      'a<memory-context>secret tail',
    ]);
    expect(output).toBe('a');
    expect(flushed).toBe('');

    const { output: out2, flushed: flush2 } = feedChunks(['a<memory']);
    expect(out2).toBe('a');
    expect(flush2).toBe('<memory');
  });
});
