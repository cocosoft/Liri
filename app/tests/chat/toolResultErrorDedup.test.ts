/**
 * FIX-7（2026-10-27）：工具失败结果**不得重复回显同一句错误**。
 *
 * 真机证据（`session_mvq91mtme1e76c5808` 的 `events.jsonl` 第 16/40 条）：
 * `"result":"⚠️ 工具执行失败: 安全检查失败: 命令被阻止执行 … --- \"安全检查失败: 命令被阻止执行\""`
 * —— `error` 前缀一次、payload（`JSON.stringify(result)`）又一次。模型上下文与导出都被放大成噪音。
 *
 * 口径：
 * - payload 与 error 语义相同（去引号/压空白后相等）⇒ 只保留前缀；
 * - payload 不同（带 stderr / 结构化详情）⇒ 保留全文（`---` 分隔照旧）；
 * - `result` 为 null/undefined ⇒ 不追加 `null` 字样。
 */
import { describe, expect, it } from 'bun:test';

import { MessageServiceImpl } from '../../src/chat/services/MessageService';

const svc = new MessageServiceImpl();

function valueOf(result: unknown, error?: string): string {
  const msg = svc.createToolResultMessage(
    {
      toolCallId: 'tc-1',
      sessionId: 's-1',
      result,
      ...(error !== undefined ? { error } : {}),
    } as never,
    { sessionId: 's-1' }
  );
  return (msg.content[0] as { value: string }).value;
}

describe('工具失败结果去重（FIX-7）', () => {
  const err = '安全检查失败: 命令被阻止执行';

  it('payload 与 error 同句 ⇒ 只出现一次，且不追加分隔线', () => {
    const text = valueOf(err, err);
    expect(text.split(err).length - 1).toBe(1);
    expect(text).not.toContain('---');
    expect(text).toContain('请基于此错误调整后续方案');
  });

  it('payload 是带引号的 JSON 字符串且与 error 相同 ⇒ 同样只出现一次', () => {
    const text = valueOf(JSON.parse(JSON.stringify(err)), err);
    expect(text.split(err).length - 1).toBe(1);
  });

  it('payload 与 error 不同 ⇒ 保留全文（含分隔线）', () => {
    const text = valueOf(`详细输出\n${err}\n[stderr] boom`, err);
    expect(text).toContain('---');
    expect(text).toContain('详细输出');
    expect(text).toContain('[stderr] boom');
  });

  it('result 为 null 且 error 存在 ⇒ 不追加 "null"', () => {
    const text = valueOf(null, err);
    expect(text).not.toContain('null');
    expect(text).toContain(err);
  });

  it('无 error ⇒ 正文前加 [OK] 状态标记（内容不变）', () => {
    const text = valueOf({ ok: true });
    expect(text).toBe(`[OK]\n${JSON.stringify({ ok: true })}`);
  });

  it('payload 带 [FAILED:tool_error] 标记与引号 ⇒ 仍判定为同一句（2026-12-18 T-06）', () => {
    const markedPayload = `[FAILED:tool_error]\n${JSON.stringify(err)}`;
    const text = valueOf(markedPayload, err);
    expect(text.split(err).length - 1).toBe(1);
    expect(text).not.toContain('---');
  });

  it('工具提供 metadata.hint 时以 hint 为准，不再追加「不要默默切换」', () => {
    const msg = svc.createToolResultMessage(
      {
        toolCallId: 'tc-2',
        sessionId: 's-1',
        result: err,
        error: err,
        metadata: {
          hint: '请改用 file_convert(file_path="a.pptx") 转换后再读。',
        },
      } as never,
      { sessionId: 's-1' }
    );
    const text = (msg.content[0] as { value: string }).value;
    expect(text).toContain('请改用 file_convert(file_path="a.pptx")');
    expect(text).not.toContain('不要默默切换为其他工具');
  });

  it('无 hint 时按 failureKind 给默认指引（not_found ⇒ 检查路径）', () => {
    const msg = svc.createToolResultMessage(
      {
        toolCallId: 'tc-3',
        sessionId: 's-1',
        result: err,
        error: err,
        failureKind: 'not_found',
      } as never,
      { sessionId: 's-1' }
    );
    const text = (msg.content[0] as { value: string }).value;
    expect(text).toContain('请检查路径/参数是否正确后重试');
  });

  it('无 hint 时默认指引由统一恢复动作生成（含工具名）', () => {
    const msg = svc.createToolResultMessage(
      {
        toolCallId: 'tc-4',
        toolName: 'file_read',
        sessionId: 's-1',
        result: err,
        error: err,
        failureKind: 'not_found',
      } as never,
      { sessionId: 's-1' }
    );
    const text = (msg.content[0] as { value: string }).value;
    expect(text).toContain('file_read');
    expect(text).toContain('请检查路径/参数是否正确后重试');
  });
});
