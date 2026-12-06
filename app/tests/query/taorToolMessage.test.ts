// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * TAOR 工具消息构造（2026-12-06）。
 *
 * 真机 `session_mxaxhbevc6e723c708`：成功结果的 tool 消息**不带 metadata.toolName**
 * ⇒ `tool/result.toolName` 缺失（53/108），诊断/前端回连只能显示 unknown。
 * 本用例锁定：成功也带 toolName；失败额外带 isError/error/failureKind。
 */
import { describe, expect, it } from 'bun:test';
import { buildTaorToolMessage } from '@modules/query';

describe('buildTaorToolMessage', () => {
  it('成功结果也带 toolName（不得伪造 isError/error）', () => {
    const msg = buildTaorToolMessage('call-1', 'grep', {
      result: { ok: true },
    });

    expect(msg.metadata).toEqual({ toolName: 'grep' });
    expect(msg.metadata?.isError).toBeUndefined();
    expect(msg.metadata?.error).toBeUndefined();
  });

  it('失败结果带 isError/error/failureKind', () => {
    const msg = buildTaorToolMessage('call-2', 'bash', {
      error: 'boom',
      failureKind: 'safety_blocked',
    });

    expect(msg.metadata).toEqual({
      toolName: 'bash',
      isError: true,
      error: 'boom',
      failureKind: 'safety_blocked',
    });
  });

  it('无结果 ⇒ no_result 占位，仍带 toolName', () => {
    const msg = buildTaorToolMessage('call-3', 'file_read', undefined);

    expect(msg.metadata).toEqual({ toolName: 'file_read' });
    expect(msg.content).toContain('no_result');
  });
});
