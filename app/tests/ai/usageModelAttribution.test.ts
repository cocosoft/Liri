// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 用量/成本**归因模型**回落链守卫（2026-09-27）
 *
 * ## 背景（真机实测，非推断）
 *
 * 自唤醒续跑（服务端自发轮次）调用的 6 次 `trackUsage` 全部记为
 * `LLM call recorded: unknown <in>/<out> tokens, $<cost>`：
 * 记账点写 `options?.model || 'unknown'`，而 `_resumeSessionInternally` →
 * `streamMessage(content, { sessionId, metadata })` **不带 `options.model`**。
 *
 * 后果不止"名字不好看"：`UsageTracker.trackUsage` 用 `params.model` 取价
 * （`getCanonicalModelName` → `costTracker.addCost` → `getModelPricing`），
 * 模型查不到时回落**兜底价** `$3/M in, $15/M out, $0.3 cacheRead, $3.75 cacheCreate`
 * 并置 `hasUnknownModelCost`。**实测算术精确吻合**：
 * - 11784/210/2304/9480 ⇒ $0.074743（= 兜底价公式）
 * - 23604/344/11776/11828 ⇒ $0.12386（= 兜底价公式）
 * ⇒ 归因与**金额**同时失真。
 *
 * ## 本文件锁两件事
 *
 * 1. 回落链语义：`response.model`（provider 回显）→ `options.model` → `'unknown'`；
 * 2. **三个记账点不得退回** `options?.model || 'unknown'`（防漂移，避免同一缺陷复发）。
 */

import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { extractModelFromResponse } from '../../src/ai/UsageTracker';

const APP_SRC = join(import.meta.dir, '..', '..', 'src');

/**
 * 去掉注释后再做"禁止写法"匹配 —— 否则**注释里引用旧写法**（本次修复的说明文字）会被误判为代码。
 * 仅用于守卫断言；不做词法级解析（够用即可）。
 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

/**
 * 四个用量/归因记账点及各自的守卫口径。
 *
 * - 前三个文件：不得再出现 `model: options?.model || 'unknown'` 式**直接赋值**（本缺陷原形态）；
 *   注意用 `model:` 锚定 —— 合规写法 `extractModelFromResponse(resp, options?.model || 'unknown')`
 *   会把同一片段作为**回落参数**出现，用宽正则会误判。
 * - `streamMessageFlow.ts`：本批只修了 `logInferenceUsage` 调用点（记账/诊断口径），
 *   文件内**仍有多处**同类"诊断日志字段"（`model: options?.model ?? 'unknown'`）属同族、
 *   已登记台账待后续统一处理 ⇒ 此处只断言该调用点已改为 `extractModelFromResponse`。
 */
const STRICT_SITES = [
  'chat/streamingLlm.ts', // 工具轮（系统续跑 / 自唤醒 / PDCA 走这条）
  'chat/pipeline/StreamPipeline.ts', // 流式主路径（recordUsage + notifyUsage 预估价）
  'chat/orchestrator/sendMessageFlow.ts', // 非流式发送路径
] as const;

/** 只要求"经既有助手取模型"（豁免：文件内尚有同族日志字段待统一） */
const REQUIRED_ONLY_SITES = [
  // S4（2026-12-11）：`logInferenceUsage` 调用点随"本轮响应收口段"外移
  'chat/orchestrator/streamMessageResponseCommit.ts',
] as const;

describe('用量归因模型回落链（extractModelFromResponse 的组合用法）', () => {
  it('响应回显模型名 ⇒ 取它（服务端自发轮次无 options.model 时的正解）', () => {
    expect(
      extractModelFromResponse({ model: 'deepseek-v4-flash' }, 'unknown')
    ).toBe('deepseek-v4-flash');
  });

  it('响应无 model ⇒ 回落调用方指定（正常用户轮次）', () => {
    expect(extractModelFromResponse({}, 'my-model')).toBe('my-model');
  });

  it('两者皆无 ⇒ unknown（显式标记，不伪造模型名以免静默改变取价）', () => {
    expect(extractModelFromResponse({}, 'unknown')).toBe('unknown');
  });
});

describe('防漂移：记账点必须经 provider 回显取模型', () => {
  for (const rel of STRICT_SITES) {
    it(`${rel} 使用 extractModelFromResponse 且不再直接写死 unknown`, () => {
      const code = stripComments(readFileSync(join(APP_SRC, rel), 'utf-8'));
      // 必须：经既有助手从响应取模型（回落 options.model → 'unknown'）
      expect(code).toMatch(/extractModelFromResponse\s*\(/);
      // 禁止：`model: options?.model || 'unknown'` 式直接赋值（本缺陷原形态；`model:` 锚定避免
      // 误伤合规写法里作为**回落参数**出现的同一片段）
      expect(code).not.toMatch(
        /model:\s*(?:this\.ctx\.)?options\?\.model\s*(?:\|\||\?\?)\s*'unknown'/
      );
    });
  }

  it('本轮响应收口段的 logInferenceUsage 调用点已改取真实模型', () => {
    const code = stripComments(
      readFileSync(
        join(APP_SRC, 'chat/orchestrator/streamMessageResponseCommit.ts'),
        'utf-8'
      )
    );
    expect(code).toMatch(
      /logInferenceUsage\(\s*session\.id,\s*extractModelFromResponse\(/
    );
  });
});

/**
 * 窗口 / 估价类归属守卫（2026-09-27 同批）
 *
 * 自发轮次不带 `options.model` ⇒ `resolveMaxContextTokens('')` 回落**硬编码 128k**
 * （`chat/services/ChatHelper.ts`）⇒ 按错误窗口做切窗 / 压缩 / 截断；`getModelPricing`
 * 同样按默认名取价。修法：先 `resolveEffectiveTurnModel(...)` 解析一次再复用，
 * 本守卫锁"这三个函数不再直接吃 `options?.model`"（诊断日志字段不在此列，另行处理）。
 */
const WINDOW_PRICING_SITES = [
  'chat/orchestrator/sendMessageFlow.ts',
  'chat/orchestrator/streamMessageFlow.ts',
  'chat/orchestrator/preSendContextProtection.ts',
] as const;

describe('防漂移：窗口/估价类站点必须经 resolveEffectiveTurnModel 解析', () => {
  for (const rel of WINDOW_PRICING_SITES) {
    it(`${rel} 不再把 options?.model 直接传给窗口/阈值/估价函数`, () => {
      const code = stripComments(readFileSync(join(APP_SRC, rel), 'utf-8'));
      // 必须：经本批新增的只读解析入口
      expect(code).toMatch(/resolveEffectiveTurnModel\s*\(/);
      // 禁止：空模型直落窗口/阈值/估价（自发轮次会取到 undefined）
      for (const fn of [
        'resolveMaxContextTokens',
        'getModelThresholds',
        'getModelPricing',
      ]) {
        expect(code).not.toMatch(
          new RegExp(`${fn}\\(\\s*(?:this\\.ctx\\.)?options\\?\\.model`)
        );
      }
    });
  }
});

/**
 * 债四「换算接线」（2026-10-13）防漂移：**金额台账的模型来源必须与成本归因同源**。
 *
 * 依据：spec `.trae/specs/unified-budget-and-accounting.md` §3-D2「模型名来源 =
 * `resolveEffectiveTurnModel` / provider 回显，**不得**回落 `''`/`'unknown'` 后静默取兜底价」，
 * 与 §6-1「同源」（闸门折算口径 === 计费口径）。
 *
 * 行为侧证据在 `tests/query/dailyBudgetUsdWiring.test.ts`（金额入账/不臆造/四参/闸门不动）；
 * 本处只钉**接线点**（`ChatManager` 装配极重 ⇒ 用源码守卫防"接线被改回去"）。
 */
describe('防漂移：金额台账的模型来源与成本归因同源（债四换算接线）', () => {
  it('chat/streamingLlm.ts：`recordChatResponseUsage` 第 4 参传**同一** `turnModel`', () => {
    const code = stripComments(
      readFileSync(join(APP_SRC, 'chat/streamingLlm.ts'), 'utf-8')
    );
    // 必须：解析一次 `turnModel` 并传给金额台账入口（第 4 参）
    expect(code).toMatch(
      /const\s+turnModel\s*=\s*extractModelFromResponse\s*\(/
    );
    expect(code).toMatch(
      /recordChatResponseUsage\(\s*this\.deps\.getCtx\(\)\.session\.id,\s*usage,\s*requestId,\s*turnModel\s*\)/
    );
    // 同源：成本归因（`trackUsage`）复用**同一** `turnModel`（不各自解析一次）
    expect(code).toMatch(/model:\s*turnModel,/);
  });

  it('chat/manager/usageAccounting.ts：记账点内调用 `recordTurnCostUsd(..., model, sessionId)`', () => {
    // issue #8 · Cut C（2026-10-29）：记账实现已外移到 `manager/usageAccounting.ts`，
    // 扫描面随实现一起迁移（断言不变）。
    const code = stripComments(
      readFileSync(join(APP_SRC, 'chat/manager/usageAccounting.ts'), 'utf-8')
    );
    expect(code).toMatch(
      /recordTurnCostUsd\([\s\S]{0,400}?model,\s*\n?\s*sessionId\s*\n?\s*\)/
    );
  });

  it('chat/ChatManager.ts：记账签名保留 `model?` 形参（透传链不丢）', () => {
    const code = stripComments(
      [
        readFileSync(join(APP_SRC, 'chat/ChatManager.ts'), 'utf-8'),
        readFileSync(join(APP_SRC, 'chat/chatManagerDelegateBase.ts'), 'utf-8'),
      ].join('\n')
    );
    expect(code).toMatch(
      /(?:private|protected)\s+recordChatResponseUsage\([\s\S]{0,200}?model\?:\s*string/
    );
  });
});
