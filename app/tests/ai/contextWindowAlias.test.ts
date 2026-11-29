// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Q2（2026-11-30）：模型引用别名 —— `model_registry.id`（UUID）→ `model_id` 的窗口归一。
 *
 * 真机 `session_mx1oo7p87e3cdfc741`：`session.metadata.model` 存的是行 id（UUID），
 * 而窗口解析按 `model_id` 匹配 ⇒ 128K 模型落默认 200K ⇒ 压缩触发过晚。
 */
import { describe, expect, it } from 'bun:test';

import {
  registerModelWindowAlias,
  resolveContextWindow,
  setModelWindow,
} from '@openliri/infra/utils/ContextWindowResolver';

const UUID = '2b3fdf83-4ca7-44f4-9c89-e8e4f5e322f4';
const MODEL = 'q2-alias-test-model';

describe('Q2：模型引用别名（UUID → model_id）', () => {
  it('UUID 经别名解析到真实模型窗口（128K 而非默认 200K）', () => {
    setModelWindow(MODEL, 128_000);
    registerModelWindowAlias(UUID, MODEL);

    const info = resolveContextWindow(UUID);

    expect(info.tokens).toBe(128_000);
    expect(info.source).toBe('db');
  });

  it('模型名直查不受别名影响', () => {
    setModelWindow(MODEL, 128_000);
    registerModelWindowAlias('alias-only-for-this-test', MODEL);

    expect(resolveContextWindow(MODEL).tokens).toBe(128_000);
  });

  it('未登记别名的引用 ⇒ 走既有回落链（default），不误报为 db', () => {
    const info = resolveContextWindow('unknown-ref-not-registered');
    expect(info.source).toBe('default');
  });
});
