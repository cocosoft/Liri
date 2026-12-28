/**
 * 工具结果三态契约（2026-11-01）。
 *
 * 钉住 `createToolResultMessage` 这个**唯一收口**的语义：
 *   · 成功有输出 ⇒ 原样透传；
 *   · 成功无输出（`undefined` / `null` / 空白串）⇒ 显式标记，**不再**是 `""` 或 `undefined`
 *     （此前模型无法区分"成功但没内容"与"调用没生效"，会换措辞重做同一动作）；
 *   · 失败 ⇒ 保留既有失败前缀与 `status=FAILED`；
 *   · `[]` / `{}` 等**有语义的空容器原样透传** —— grep 的"零命中"是结论，不是"没输出"。
 */
import { describe, expect, it } from 'bun:test';
import { createMessageService } from '../../src/chat/services/MessageService';
import {
  EMPTY_SUCCESS_TOOL_RESULT_TEXT,
  classifyToolResult,
} from '../../src/chat/services/toolResultContract';
import type { ToolResult } from '@modules/session/types/tool';

function toolResult(partial: Partial<ToolResult>): ToolResult {
  return {
    toolCallId: 'call_1',
    toolName: 'demo_tool',
    ...partial,
  };
}

function valueOf(tr: ToolResult): unknown {
  const msg = createMessageService().createToolResultMessage(tr, {
    sessionId: 's1',
  });
  const first = (msg.content as Array<{ value?: unknown }>)[0];
  return first?.value;
}

describe('工具结果三态契约', () => {
  it('classifyToolResult：失败 / 成功无输出 / 成功有输出', () => {
    expect(classifyToolResult({ error: 'boom' })).toBe('error');
    expect(classifyToolResult({ result: undefined })).toBe('empty-success');
    expect(classifyToolResult({ result: null })).toBe('empty-success');
    expect(classifyToolResult({ result: '' })).toBe('empty-success');
    expect(classifyToolResult({ result: '   \n ' })).toBe('empty-success');
    expect(classifyToolResult({ result: 'ok' })).toBe('success');
    expect(classifyToolResult({ result: 0 })).toBe('success');
    expect(classifyToolResult({ result: false })).toBe('success');
  });

  it('成功有输出 ⇒ [OK] 首行标记 + 原样透传（字符串不套引号，对象仍 JSON 化）', () => {
    // 2026-11-24（会话 session_mwurduuh1b0b38db30）：字符串载荷直通 —— 原实现会变成 '"hello"'
    expect(valueOf(toolResult({ result: 'hello' }))).toBe('[OK]\nhello');
    expect(valueOf(toolResult({ result: 'a\r\nb' }))).toBe('[OK]\na\r\nb');
    expect(valueOf(toolResult({ result: { a: 1 } }))).toBe('[OK]\n{"a":1}');
  });

  it('空容器不套 EMPTY 标记（grep 零命中 / 空对象是结论）', () => {
    expect(valueOf(toolResult({ result: [] }))).toBe('[OK]\n[]');
    expect(valueOf(toolResult({ result: {} }))).toBe('[OK]\n{}');
    expect(valueOf(toolResult({ result: 0 }))).toBe('[OK]\n0');
    expect(valueOf(toolResult({ result: false }))).toBe('[OK]\nfalse');
  });

  it.each([
    ['空字符串', ''],
    ['空白字符串', '   '],
    ['undefined', undefined],
    ['null', null],
  ])('成功但无输出（%s）⇒ [EMPTY] 首行标记 + 显式说明', (_label, result) => {
    const value = valueOf(toolResult({ result }));
    expect(value).toBe(`[EMPTY]\n${EMPTY_SUCCESS_TOOL_RESULT_TEXT}`);
    expect(String(value)).not.toBe('""');
    // 必须同时说明"不是失败"与"不要原样重调"
    expect(String(value)).toContain('不代表失败');
    expect(String(value)).toContain('请勿使用相同参数重复调用');
  });

  it('失败 ⇒ [FAILED:<kind>] + 保留失败前缀，不出现"工具执行成功"', () => {
    const value = String(valueOf(toolResult({ result: '', error: 'boom' })));
    expect(value.startsWith('[FAILED:tool_error]\n')).toBe(true);
    expect(value).toContain('⚠️ 工具执行失败: boom');
    expect(value).not.toContain('工具执行成功');

    const msg = createMessageService().createToolResultMessage(
      toolResult({ result: 'detail', error: 'boom' })
    );
    expect(msg.status).toBe('failed');
    expect(
      (msg.metadata as Record<string, unknown> | undefined)?.['isError']
    ).toBe(true);
  });

  it('检查/测试类命令非零退出 ⇒ [EXIT_NONZERO]（事实结果，不写 [FAILED]）', () => {
    expect(
      valueOf(
        toolResult({
          result: 'tests failed',
          error: 'exit 1',
          failureKind: 'expected_nonzero_exit',
        })
      )
    ).toBe('[EXIT_NONZERO]\ntests failed');
  });

  it('检查/测试类命令无 payload 时回退 error/stderr，不丢真实输出', () => {
    const value = String(
      valueOf(
        toolResult({
          result: '',
          error:
            'Command failed: cd app && bun run typecheck\nsrc/a.ts(1,1): error TS2339: boom',
          failureKind: 'expected_nonzero_exit',
        })
      )
    );
    expect(value.startsWith('[EXIT_NONZERO]\n')).toBe(true);
    expect(value).toContain('error TS2339: boom');
    expect(value).not.toContain('无额外输出');
  });

  it('事实结果标记：not_found / 检索无匹配 / 目标不存在', () => {
    expect(
      valueOf(toolResult({ result: 'missing', failureKind: 'not_found' }))
    ).toBe('[NOT_FOUND]\nmissing');
    expect(
      valueOf(
        toolResult({
          result: '检索无匹配',
          metadata: { searchNoMatch: true },
        })
      )
    ).toBe('[NO_MATCH]\n检索无匹配');
    expect(
      valueOf(
        toolResult({
          result: '目标不存在',
          metadata: { pathNotFound: true, emptyResult: true },
        })
      )
    ).toBe('[NOT_FOUND]\n目标不存在');
  });

  it('三态落盘为可审计标记（便于度量空转占比）', () => {
    const svc = createMessageService();
    const stateOf = (tr: ToolResult): unknown =>
      (svc.createToolResultMessage(tr).metadata as Record<string, unknown>)[
        'toolResultState'
      ];

    expect(stateOf(toolResult({ result: '' }))).toBe('empty-success');
    expect(stateOf(toolResult({ result: 'ok' }))).toBe('success');
    expect(stateOf(toolResult({ result: '', error: 'boom' }))).toBe('error');
    // 调用方自带的 metadata 不被覆盖
    const withMeta = svc.createToolResultMessage(toolResult({ result: 'ok' }), {
      metadata: { callSeq: 7 },
    });
    expect(withMeta.metadata).toMatchObject({
      callSeq: 7,
      toolResultState: 'success',
    });
  });

  it('工具结果中的已知秘密形态落盘前去敏', () => {
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz012345';
    const msg = createMessageService().createToolResultMessage(
      toolResult({
        result: `{"api_key":"${secret}","authorization":"Bearer ${secret}"}`,
      }),
      { sessionId: 's1' }
    );
    const value = String(
      (msg.content as Array<{ value?: unknown }>)[0]?.value ?? ''
    );
    expect(value).not.toContain(secret);
    expect(value).toContain('[REDACTED]');
  });

  it('审批挂起 ⇒ pending-approval（不是 success，也不是 error）', () => {
    const pending = {
      status: 'awaiting_approval',
      message: '工具需要审批',
      pendingApproval: true,
      inboxId: 'inbox-1',
    };
    expect(classifyToolResult({ result: pending })).toBe('pending-approval');

    const msg = createMessageService().createToolResultMessage(
      toolResult({ result: pending })
    );
    expect(msg.metadata).toMatchObject({
      toolResultState: 'pending-approval',
      pendingApproval: true,
    });
    expect(
      (msg.metadata as Record<string, unknown>)['isError']
    ).toBeUndefined();
    expect(msg.status).not.toBe('failed');
  });
});
