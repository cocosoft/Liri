// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P2-3（2026-12-04）：自动建项目名称清洗回归锁。
 *
 * 真机事故：LLM 摘要夹带 `<system-info>` / `<snip-boundary>` 与 `**`，
 * 直接成为项目名并在列表/头部展示。前端已做展示清洗，本文件锁定后端落库侧。
 */
import { describe, expect, it } from 'bun:test';
import { sanitizeProjectName } from '../../src/chat/manager/pdcaLaunch';

const FALLBACK = '项目 1 个产出';

describe('sanitizeProjectName', () => {
  it('去掉标签片段与 Markdown 粗体', () => {
    expect(
      sanitizeProjectName(
        '<system-info> 这是对早期对话历史的**压缩摘要',
        FALLBACK
      )
    ).toBe('这是对早期对话历史的压缩摘要');
  });

  it('去掉孤立的粗体标记', () => {
    expect(sanitizeProjectName('这是**压缩摘要', FALLBACK)).toBe(
      '这是压缩摘要'
    );
  });

  it('连续重复短句压缩为一份', () => {
    expect(sanitizeProjectName('请继续 请继续 请继续', FALLBACK)).toBe(
      '请继续'
    );
  });

  it('系统提示类文本回退', () => {
    expect(sanitizeProjectName('你是 Liri 的助手，负责……', FALLBACK)).toBe(
      FALLBACK
    );
  });

  it('空文本回退', () => {
    expect(sanitizeProjectName('   ', FALLBACK)).toBe(FALLBACK);
    expect(sanitizeProjectName(undefined, FALLBACK)).toBe(FALLBACK);
  });

  it('超长文本截断并加省略号', () => {
    const long = '很长的项目名'.repeat(20);
    const result = sanitizeProjectName(long, FALLBACK);
    expect(result.endsWith('…')).toBe(true);
    expect(result.length).toBe(61);
  });

  it('截断的【引用块尾部不残留在项目名中', () => {
    expect(
      sanitizeProjectName(
        '我与gemini进行了一轮沟通，见【E:\\PY\\Docume',
        FALLBACK
      )
    ).toBe('我与gemini进行了一轮沟通，见');
    expect(
      sanitizeProjectName('请阅读【https://chat.deepseek.com/', FALLBACK)
    ).toBe('请阅读');
    expect(
      sanitizeProjectName('【E:\\PY\\Documents\\CODES\\PY_APP\\', FALLBACK)
    ).toBe(FALLBACK);
  });

  it('纯路径输入回退 fallback', () => {
    expect(
      sanitizeProjectName('E:\\PY\\Documents\\CODES\\PY_APP\\', FALLBACK)
    ).toBe(FALLBACK);
    expect(sanitizeProjectName('/home/user/project/', FALLBACK)).toBe(FALLBACK);
  });

  it('去掉代码围栏，保留其后的正常文本', () => {
    expect(
      sanitizeProjectName('请看```ts\nconst a = 1\n```这个项目', FALLBACK)
    ).toBe('请看 这个项目');
  });

  it('截断不切在未闭合括号/引号中间', () => {
    const withParen = `${'很长的项目名'.repeat(9)}（未闭合的说明文字`;
    const result = sanitizeProjectName(withParen, FALLBACK);
    expect(result.endsWith('…')).toBe(true);
    expect(result).not.toContain('（');
    expect(result.length).toBeLessThanOrEqual(61);
  });
});
