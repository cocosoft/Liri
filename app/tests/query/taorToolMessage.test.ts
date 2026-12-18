// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * TAOR 工具消息构造（2026-12-06）。
 *
 * 真机 `session_mxaxhbevc6e723c708`：成功结果的 tool 消息**不带 metadata.toolName**
 * ⇒ `tool/result.toolName` 缺失（53/108），诊断/前端回连只能显示 unknown。
 * 本用例锁定：成功也带 toolName；失败额外带 isError/error/failureKind。
 *
 * P1-C（2026-12-06）：首行状态标记 `[OK]` / `[EMPTY]` / `[NO_MATCH]` / `[NOT_FOUND]` /
 * `[FAILED:<kind>]`；去重短路结果保留 `[未重复执行]` 且 metadata 透传 `deduped`。
 */
import { describe, expect, it } from 'bun:test';
import { buildTaorToolMessage } from '@modules/query';

describe('buildTaorToolMessage', () => {
  it('成功结果也带 toolName，并加 [OK] 首行标记（不得伪造 isError/error）', () => {
    const msg = buildTaorToolMessage('call-1', 'grep', {
      result: { ok: true },
    });

    expect(msg.content.startsWith('[OK]\n')).toBe(true);
    expect(msg.metadata).toEqual({ toolName: 'grep' });
    expect(msg.metadata?.isError).toBeUndefined();
    expect(msg.metadata?.error).toBeUndefined();
  });

  it('失败结果带 [FAILED:<kind>] + isError/error/failureKind', () => {
    const msg = buildTaorToolMessage('call-2', 'bash', {
      error: 'boom',
      failureKind: 'safety_blocked',
    });

    expect(msg.content.startsWith('[FAILED:safety_blocked]\n')).toBe(true);
    expect(msg.metadata).toEqual({
      toolName: 'bash',
      isError: true,
      error: 'boom',
      failureKind: 'safety_blocked',
    });
  });

  it('无结果 ⇒ [FAILED:tool_error] + no_result 占位，仍带 toolName', () => {
    const msg = buildTaorToolMessage('call-3', 'file_read', undefined);

    expect(msg.content.startsWith('[FAILED:tool_error]\n')).toBe(true);
    expect(msg.metadata).toEqual({ toolName: 'file_read' });
    expect(msg.content).toContain('no_result');
  });

  it('成功但无输出 ⇒ [EMPTY]', () => {
    const msg = buildTaorToolMessage('call-4', 'file_read', {
      result: undefined,
    });
    expect(msg.content.startsWith('[EMPTY]\n')).toBe(true);
  });

  it('检索/列举无匹配 ⇒ [NO_MATCH]（事实结果，不是失败）', () => {
    const msg = buildTaorToolMessage('call-5', 'bash', {
      result: '检索无匹配',
      metadata: { searchNoMatch: true },
    });
    expect(msg.content.startsWith('[NO_MATCH]\n')).toBe(true);
    expect(msg.metadata?.['searchNoMatch']).toBe(true);
  });

  it('目标不存在 ⇒ [NOT_FOUND]（事实结果，不是失败）', () => {
    const msg = buildTaorToolMessage('call-6', 'bash', {
      result: '目标不存在',
      metadata: { pathNotFound: true },
    });
    expect(msg.content.startsWith('[NOT_FOUND]\n')).toBe(true);
  });

  it('去重短路 ⇒ 保留 [未重复执行] 首行，并透传 deduped 标记', () => {
    const msg = buildTaorToolMessage('call-7', 'file_read', {
      result: '[未重复执行] 结果已在上文',
      metadata: { deduped: true },
    });
    expect(msg.content.startsWith('[未重复执行]')).toBe(true);
    expect(msg.content.startsWith('[OK]')).toBe(false);
    expect(msg.metadata?.['deduped']).toBe(true);
  });

  it('T-11 Phase B1：工具结果图片引用随消息与 metadata 透传（不塞进 content）', () => {
    const images = [{ path: '/tmp/page1.png', mimeType: 'image/png' }];
    const msg = buildTaorToolMessage('call-8', 'document_render', {
      result: { success: true },
      images,
    });
    expect(msg.toolResultImages).toEqual(images);
    expect(msg.metadata?.['toolResultImages']).toEqual(images);
    expect(msg.content).not.toContain('/tmp/page1.png');
  });
});
