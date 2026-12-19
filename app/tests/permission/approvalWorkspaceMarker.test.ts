// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-19（P0 默认安全 · 危险操作可感知）：审批卡「工作区内外」标记。
 *
 * 锁住：
 *  ① 路径类入参：工作区内 → inside，越界/工作区外 → outside，未声明工作区根 → no-workspace；
 *  ② 调用方拿不到工作区根（undefined）⇒ 不臆造标记；
 *  ③ 非路径类调用（bash command）⇒ 不显示标记；
 *  ④ 卡片文案与 metadata.workspaceMarker 同源落盘。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildToolApprovalCard,
  resolveApprovalWorkspaceMarker,
} from '@openliri/infra/permission';

const root = mkdtempSync(join(tmpdir(), 'liri-approval-marker-'));
const workspace = join(root, 'workspace');
const outside = join(root, 'outside');
mkdirSync(workspace, { recursive: true });
mkdirSync(outside, { recursive: true });

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('resolveApprovalWorkspaceMarker：工作区内外标记', () => {
  test('路径入参在工作区内 ⇒ inside（绝对 / 相对均可）', () => {
    expect(
      resolveApprovalWorkspaceMarker({ file_path: join(workspace, 'a.txt') }, [
        workspace,
      ])
    ).toBe('inside');
    expect(
      resolveApprovalWorkspaceMarker({ file_path: 'a.txt' }, [workspace])
    ).toBe('inside');
  });

  test('路径入参在工作区外 / 相对越界 ⇒ outside', () => {
    expect(
      resolveApprovalWorkspaceMarker({ file_path: join(outside, 'a.txt') }, [
        workspace,
      ])
    ).toBe('outside');
    expect(
      resolveApprovalWorkspaceMarker({ file_path: '../outside/a.txt' }, [
        workspace,
      ])
    ).toBe('outside');
  });

  test('声明了根但为空数组 ⇒ no-workspace', () => {
    expect(
      resolveApprovalWorkspaceMarker(
        { file_path: join(workspace, 'a.txt') },
        []
      )
    ).toBe('no-workspace');
  });

  test('调用方拿不到工作区根（undefined）⇒ 不臆造标记', () => {
    expect(
      resolveApprovalWorkspaceMarker({ file_path: join(workspace, 'a.txt') })
    ).toBeUndefined();
  });

  test('非路径类入参（bash command）⇒ 不显示标记', () => {
    expect(
      resolveApprovalWorkspaceMarker({ command: 'echo hello' }, [workspace])
    ).toBeUndefined();
  });
});

describe('buildToolApprovalCard：标记落入文案与 metadata', () => {
  test('工作区内写 ⇒ 文案含「工作区内」且 metadata.workspaceMarker=inside', () => {
    const card = buildToolApprovalCard({
      toolOrName: 'file_write',
      input: { file_path: join(workspace, 'a.txt'), content: 'x' },
      sessionId: 's-1',
      workspaceRoots: [workspace],
    });
    expect(card.metadata['workspaceMarker']).toBe('inside');
    expect(card.message).toContain('工作区: 工作区内');
    // 固定展示项：风险级与参数摘要仍在
    expect(card.message).toContain('风险等级: write');
    expect(card.metadata['inputPreview']).toBeTruthy();
  });

  test('工作区外写 ⇒ 文案含「工作区外」且 metadata.workspaceMarker=outside', () => {
    const card = buildToolApprovalCard({
      toolOrName: 'file_write',
      input: { file_path: join(outside, 'a.txt'), content: 'x' },
      sessionId: 's-1',
      workspaceRoots: [workspace],
    });
    expect(card.metadata['workspaceMarker']).toBe('outside');
    expect(card.message).toContain('工作区: 工作区外');
  });

  test('未传工作区根 ⇒ 不写 workspaceMarker、文案不臆造', () => {
    const card = buildToolApprovalCard({
      toolOrName: 'file_write',
      input: { file_path: join(workspace, 'a.txt') },
      sessionId: 's-1',
    });
    expect(card.metadata['workspaceMarker']).toBeUndefined();
    expect(card.message).not.toContain('工作区:');
  });
});
