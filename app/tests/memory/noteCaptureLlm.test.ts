/**
 * Task 5：笔记 LLM 结构化抽取解析与可选抽取器测试
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseNoteExtraction } from '../../src/chat/manager/noteCaptureLlm';
import { captureTurnNote } from '@openliri/hooks/postSampling/NoteCaptureHook';

describe('笔记 LLM 结构化抽取（Task 5）', () => {
  it('解析代码围栏/前后说明中的 JSON 数组，过滤空内容并限制 3 条', () => {
    const raw = [
      '以下是结果：',
      '```json',
      JSON.stringify([
        { title: '要点一', content: '内容一' },
        { content: '   ' },
        { title: '要点二', content: '内容二' },
        { title: '要点三', content: '内容三' },
        { title: '要点四', content: '内容四' },
      ]),
      '```',
    ].join('\n');
    const result = parseNoteExtraction(raw);
    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({ title: '要点一', content: '内容一' });
    expect(result[1]).toEqual({ title: '要点二', content: '内容二' });
  });

  it('非法输出/非数组返回空数组', () => {
    expect(parseNoteExtraction('not json')).toEqual([]);
    expect(parseNoteExtraction('{"title":"x"}')).toEqual([]);
    expect(parseNoteExtraction('[{"content":')).toEqual([]);
  });

  it('可选 extract 抽取器可替代规则信号，并走脱敏/frontmatter/持久化', async () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-note-llm-'));
    const notesDir = join(root, 'data', 'notebooks');
    const quickNotesDir = join(root, 'knowledge', 'quick-notes');
    mkdirSync(notesDir, { recursive: true });
    mkdirSync(quickNotesDir, { recursive: true });
    try {
      let calledWith = '';
      const result = await captureTurnNote(
        {
          userContent: '今天讨论了部署流程',
          assistantContent: '部署到 staging',
          sessionId: 's-llm',
        },
        {
          enabled: true,
          notesDir,
          quickNotesDir,
          extract: async (input) => {
            calledWith = input.sessionId;
            return [
              {
                title: '部署流程',
                content: '部署到 staging，token=abc123',
              },
              { title: '第二条', content: '不应写入' },
            ];
          },
        }
      );
      expect(calledWith).toBe('s-llm');
      expect(result.captured).toBe(true);
      expect(result.title).toBe('部署流程');
      const raw = readFileSync(result.path!, 'utf8');
      expect(raw).toContain('部署到 staging');
      expect(raw).not.toContain('abc123');
      expect(raw).toContain('savedFrom: "s-llm"');
      expect(raw).not.toContain('不应写入');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
