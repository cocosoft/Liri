/**
 * 工具失败文案解析（2026-12-12，`INV-EC-O2`「失败如实」）
 *
 * 钉住方案 §4 P3「附带发现」的修复：`PlanTool` / `BroadcastTool` / `ChannelTool` 等把失败
 * 文案写在 `output`、成功位放 `success`（`createToolResult(data, { success, output })`）
 * ⇒ 信封**没有 `error`**。修复前会话侧投影的 `error` 为空，`buildExecutedToolResultEntry()`
 * 按「无 error ⇒ success」判定 ⇒ **失败被记成成功**。
 *
 * 本文件的判据：`resolveToolFailureText()` 是失败文案的唯一归一点；
 * `buildExecutedToolResultEntry()` 仍只认「有没有失败文案」，不另立第二套判定。
 */
import { describe, expect, it } from 'bun:test';
import { resolveToolFailureText } from '../../src/chat/services/toolFailureText';
import { buildExecutedToolResultEntry } from '../../src/chat/toolResultPostProcess';

const tc = { id: 'call_1', name: 'plan' };

describe('resolveToolFailureText', () => {
  it('error 优先（工具契约的错误位）', () => {
    expect(
      resolveToolFailureText('bash', {
        error: 'boom',
        metadata: { error: 'meta boom' },
        success: false,
      })
    ).toBe('boom');
  });

  it('error 为非字符串对象 ⇒ 按 JSON 文本（与搬出前 JSON.stringify 同口径）', () => {
    expect(resolveToolFailureText('bash', { error: { code: 'E1' } })).toBe(
      '{"code":"E1"}'
    );
  });

  it('无 error 时取 metadata.error（执行层写入的错误位）', () => {
    expect(
      resolveToolFailureText('bash', {
        metadata: { error: 'sandbox denied' },
        success: false,
      })
    ).toBe('sandbox denied');
  });

  it('success:false 且信封无 error ⇒ 取 output（PlanTool/BroadcastTool 形态）', () => {
    expect(
      resolveToolFailureText('plan', {
        success: false,
        output: 'Plan not found: plan_1',
      })
    ).toBe('Plan not found: plan_1');
  });

  it('success:false 且三处皆空 ⇒ 如实原因（含工具名，不留空归因）', () => {
    const text = resolveToolFailureText('channel', { success: false });
    expect(text).toContain('channel');
    expect(text).toContain('执行失败');
  });

  it('成功（success:true 或缺省）⇒ undefined：output 不得被当成错误', () => {
    expect(
      resolveToolFailureText('plan', { success: true, output: 'Plan created' })
    ).toBeUndefined();
    expect(
      resolveToolFailureText('plan', { output: 'Plan created' })
    ).toBeUndefined();
  });

  it('空串 error 不冒充失败文案（按未声明处理，继续看 success 位）', () => {
    expect(
      resolveToolFailureText('plan', { error: '', success: false, output: 'x' })
    ).toBe('x');
    expect(resolveToolFailureText('plan', { error: '' })).toBeUndefined();
  });
});

describe('失败文案 ⇒ ToolResultEntry 状态（闭环）', () => {
  it('success:false 且无 error ⇒ 解析出文案后 status=error（修复前是 success）', () => {
    const error = resolveToolFailureText('plan', {
      success: false,
      output: 'Plan not found: plan_1',
    });
    const entry = buildExecutedToolResultEntry(tc, { error });
    expect(entry.status).toBe('error');
    expect(entry.error).toBe('Plan not found: plan_1');
    // 未声明分类时仍按「工具自身失败」兜底（R18 口径不变）
    expect(entry.failureKind).toBe('tool_error');
  });

  it('success:false 且无任何文案 ⇒ 仍是 error（不静默成功）', () => {
    const error = resolveToolFailureText('channel', { success: false });
    expect(buildExecutedToolResultEntry(tc, { error }).status).toBe('error');
  });

  it('中止（failureKind=aborted）不被失败文案覆盖为 error', () => {
    const error = resolveToolFailureText('bash', { success: false });
    const entry = buildExecutedToolResultEntry(tc, {
      error,
      failureKind: 'aborted',
    });
    expect(entry.status).toBe('aborted');
    expect(entry.failureKind).toBe('aborted');
  });
});
