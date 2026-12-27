// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 模型管理编辑链路契约锁（Issue #83）：
 * - `GET /v1/models` 必须返回 DB 的 `capabilities` 与 `maxOutputTokens`，前端才能真实展示/编辑能力；
 * - 前端 `ModelInfo` 类型必须声明这两个字段，避免按 `type` 反推能力。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const read = (rel: string) =>
  readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

describe('模型管理编辑链路契约（Issue #83）', () => {
  it('GET /v1/models 响应条目包含 capabilities 与 maxOutputTokens', () => {
    const src = read('src/ai/api/ModelRuntimeAPI.ts');
    const start = src.indexOf('models.push({');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('});', start);
    const entry = src.slice(start, end);

    expect(entry).toContain('capabilities:');
    expect(entry).toContain('maxOutputTokens:');
  });

  it('前端 ModelInfo 类型声明 capabilities 与 maxOutputTokens', () => {
    const src = read('../client/src/types/model.ts');
    expect(src).toMatch(/capabilities\?: string\[\]/);
    expect(src).toMatch(/maxOutputTokens\?: number/);
  });

  it('GET /v1/models 的 context_length 直接取 DB 记录 pr.contextWindow（不得读缓存）', () => {
    const src = read('src/ai/api/ModelRuntimeAPI.ts');
    const start = src.indexOf('models.push({');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('});', start);
    const entry = src.slice(start, end);

    expect(entry).toContain('context_length: pr.contextWindow');
    expect(src).not.toContain('getModelContextWindow(pr.modelId)');
  });

  it('PricingAPI.handleUpsertPricing 经校验 payload 透传 isCustom 与 pricingSource', () => {
    const src = read('src/ai/api/PricingAPI.ts');
    expect(src).toContain('validatePricingUpsertPayload(body)');
    expect(src).toContain(
      'modelPricingService.upsertPricing(validation.payload)'
    );
    const validator = read('src/ai/api/pricingValidation.ts');
    expect(validator).toContain('payload.pricingSource = value.pricingSource');
    expect(validator).toContain('payload.isCustom = value.isCustom');
  });
});
