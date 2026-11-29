// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 11-26 §7.1（P0）回归守卫：REPL / notebook 的「免审批自证」必须与**执行门控同源**。
 *
 * 背景：11-26 真机 V1 —— `notebook.executeCell` 在 default 档既不弹卡、写工作区外还成功
 * （当时执行面无隔离）。SG-1（2026-11-27）把 REPL/notebook 的 spawn 接到三平台写隔离后，
 * `sandboxCoversAsk` 才允许复用同一判据。本文件锁定这条耦合：判据一旦分叉（自证 true 而
 * 执行没隔离，或反之），本用例即红。
 */

import { describe, expect, it } from 'bun:test';
import { isShellWriteIsolationEffective } from '@modules/sandbox';
import { NotebookToolAdapter, REPLToolAdapter } from '@openliri/tool-code';

describe('§7.1：repl / notebook 自证与执行门控同源', () => {
  it('repl：sandboxCoversAsk 与平台写隔离判据一致（不得另写一套）', () => {
    expect(new REPLToolAdapter().sandboxCoversAsk({})).toBe(
      isShellWriteIsolationEffective()
    );
  });

  it('notebook：仅执行类 action 自证；其余 action 返回 false（不参与该判定）', () => {
    const notebook = new NotebookToolAdapter();
    const effective = isShellWriteIsolationEffective();

    expect(notebook.sandboxCoversAsk({ action: 'executeCell' })).toBe(
      effective
    );
    expect(notebook.sandboxCoversAsk({ action: 'executeAllCells' })).toBe(
      effective
    );
    expect(notebook.sandboxCoversAsk({ action: 'save' })).toBe(false);
    expect(notebook.sandboxCoversAsk({})).toBe(false);
  });
});
