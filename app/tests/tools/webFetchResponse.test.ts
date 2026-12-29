// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `readResponseContent` 用例（P3-2：`WebFetchTool.execute` 降复杂度的同时补 IO 接缝测试）
 *
 * 覆盖此前只能整体跑工具才能验证的三条判据：JSON 美化、文本原样、超长截断（含原始长度标注）。
 */
import { describe, it, expect } from 'bun:test';
import {
  DEFAULT_MAX_CONTENT_LENGTH,
  readResponseContent,
} from '@openliri/tool-web/WebFetchTool/webFetchResponse';
import { WebFetchTool } from '@openliri/tool-web/WebFetchTool/WebFetchTool';

/** 构造一个最小响应（`readResponseContent` 只需 headers/json/text） */
function makeResponse(body: string, contentType?: string): Response {
  return new Response(body, {
    headers: contentType ? { 'content-type': contentType } : {},
  });
}

describe('readResponseContent', () => {
  it('content-type 含 application/json ⇒ 解析后美化输出（2 空格缩进）', async () => {
    const response = makeResponse('{"a":1,"b":[2,3]}', 'application/json');
    const { content, contentType } = await readResponseContent(
      response,
      10_000
    );
    expect(contentType).toContain('application/json');
    expect(content).toBe('{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ]\n}');
  });

  it('非 JSON（含缺失 content-type）⇒ 原样文本，不做 JSON 解析', async () => {
    const plain = await readResponseContent(
      makeResponse('<html>x</html>'),
      10_000
    );
    expect(plain.content).toBe('<html>x</html>');
    expect(plain.contentType).toBe('');

    const html = await readResponseContent(
      makeResponse('<html>y</html>', 'text/html; charset=utf-8'),
      10_000
    );
    expect(html.content).toBe('<html>y</html>');
  });

  it('超过 maxContentLength ⇒ 截断并标注**原始长度**（不是截断后的长度）', async () => {
    const body = 'a'.repeat(50);
    const result = await readResponseContent(makeResponse(body), 10);
    const { content } = result;
    expect(content.startsWith('a'.repeat(10))).toBe(true);
    expect(content).toContain(
      '[Content truncated. Original length: 50 characters]'
    );
    // 截断时给出可照抄的下一步（落文件而不是继续灌上下文）
    expect(content).toContain('saveToFile: true');
    expect(result.truncated).toBe(true);
    expect(result.originalLength).toBe(50);
  });

  it('未截断 ⇒ truncated=false 且 originalLength 为原文长度', async () => {
    const body = 'hello';
    const result = await readResponseContent(makeResponse(body), 100);
    expect(result.truncated).toBe(false);
    expect(result.originalLength).toBe(5);
    expect(result.content).toBe('hello');
  });

  it('需落盘时保留未截断 fullContent，供 saveToFile 保存完整内容', async () => {
    const body = 'b'.repeat(50);
    const result = await readResponseContent(makeResponse(body), 10, {
      includeFullContent: true,
    });
    expect(result.truncated).toBe(true);
    expect(result.content.startsWith('b'.repeat(10))).toBe(true);
    expect(result.fullContent).toBe(body);
  });

  it('恰好等于 maxContentLength ⇒ 不截断、不加标注', async () => {
    const body = 'b'.repeat(10);
    const { content } = await readResponseContent(makeResponse(body), 10);
    expect(content).toBe(body);
  });

  it('默认上限收敛到 100000 字符，且工具参数采用同一常量', () => {
    // 2026-12-01：原默认 500000（≈125k token）单次抓取即可打爆上下文
    expect(DEFAULT_MAX_CONTENT_LENGTH).toBe(100_000);
    const tool = new WebFetchTool();
    const param = tool.params.find((p) => p.name === 'maxContentLength');
    expect(param?.default).toBe(DEFAULT_MAX_CONTENT_LENGTH);
  });
});
