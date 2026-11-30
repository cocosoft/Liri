// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Q2（2026-11-30）：模型引用别名 —— `model_registry.id`（UUID）→ `model_id` 的窗口归一。
 *
 * 真机 `session_mx1oo7p87e3cdfc741`：`session.metadata.model` 存的是行 id（UUID），
 * 而窗口解析按 `model_id` 匹配 ⇒ 128K 模型落默认 200K ⇒ 压缩触发过晚。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  registerModelWindowAlias,
  resolveContextWindow,
  setModelWindow,
} from '@openliri/infra/utils/ContextWindowResolver';
import { resolveMaxContextTokens } from '../../src/chat/services/ChatHelper';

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

/**
 * INV-EC-B1（S4/B1，2026-12-01）：**窗口单一事实源**。
 *
 * 行为层：消费方 `resolveMaxContextTokens` 与解析器对 UUID 别名 / 模型名给出**同一把尺子**；
 * 静态层：压缩 / 预算 / 截断三个消费面都经统一解析入口，不得自带第二套窗口常量或模型名→窗口表。
 */
describe('INV-EC-B1：消费方共用同一把窗口尺子', () => {
  it('resolveMaxContextTokens 对 UUID 与模型名解析结果一致（含别名）', () => {
    setModelWindow(MODEL, 128_000);
    registerModelWindowAlias(UUID, MODEL);

    expect(resolveMaxContextTokens(UUID)).toBe(128_000);
    expect(resolveMaxContextTokens(MODEL)).toBe(128_000);
    expect(resolveMaxContextTokens(UUID)).toBe(resolveMaxContextTokens(MODEL));
  });

  it('压缩 / 预算 / 截断消费面不得出现第二套窗口常量或按模型名建表', () => {
    // 统一来源的两种合法形态：直接调解析器，或经 tracker 的 `checkBeforeRequest`
    // （其 `maxTokens` 即模型窗口，见 `UnifiedTokenTracker`）。
    const consumers: { file: string; token: RegExp }[] = [
      {
        file: 'src/chat/pipeline/StreamPipeline.ts',
        token: /resolveMaxContextTokens|resolveContextWindow/,
      },
      {
        file: 'src/chat/orchestrator/preSendContextProtection.ts',
        token: /resolveMaxContextTokens|resolveContextWindow/,
      },
      {
        file: 'src/chat/agentPreReasoning.ts',
        token: /checkBeforeRequest/,
      },
    ];
    // 禁止：硬编码窗口大小、按模型名建窗口表（第二事实源）
    const FORBIDDEN_WINDOW_LITERAL = /\b(?:128_?000|200_?000|1_?000_?000)\b/;
    const FORBIDDEN_WINDOW_TABLE =
      /KNOWN_CONTEXT_WINDOWS|MODEL_CONTEXT_WINDOWS|CONTEXT_WINDOW_BY_MODEL/;

    for (const { file, token } of consumers) {
      const text = readFileSync(join(process.cwd(), file), 'utf8');
      expect(token.test(text)).toBe(true);
      expect(FORBIDDEN_WINDOW_LITERAL.test(text)).toBe(false);
      expect(FORBIDDEN_WINDOW_TABLE.test(text)).toBe(false);
    }
  });
});
