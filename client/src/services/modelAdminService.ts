/**
 * 模型管理扩展 API 服务层
 * 保留定价同步、模型覆盖、配置重载等非 Provider CRUD 的方法。
 * Provider CRUD 已迁移到 providerService.ts。
 */

import { httpLegacy as http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";

export const modelAdminService = {
  async testConnection(
    modelId: string,
  ): Promise<{ success: boolean; error?: string; content?: string }> {
    return http.post(ENDPOINTS.models.test, { modelId });
  },

  async syncPricing(
    sourceUrl?: string,
  ): Promise<{ success: boolean; count?: number; error?: string }> {
    return http.post(
      ENDPOINTS.models.pricingSync,
      sourceUrl ? { source: sourceUrl } : {},
    );
  },

  async reloadConfig(): Promise<{ success: boolean; error?: string }> {
    return http.post(ENDPOINTS.config.reload, {});
  },

  async saveModelOverride(
    modelId: string,
    overrides: Record<string, unknown>,
  ): Promise<void> {
    for (const [key, value] of Object.entries(overrides)) {
      await http.put(ENDPOINTS.config.modelOverrideKey(modelId, key), {
        value,
      });
    }
  },

  async deleteModelOverride(modelId: string): Promise<void> {
    // /v1/config 写入的是扁平键（`models.overrides.<modelId>.<field>`），
    // 旧形态/嵌套对象则是整段 key ⇒ 先列出全部相关 key 再逐键删除。
    const all = await http.get<Record<string, unknown>>(ENDPOINTS.config.base);
    const exact = `models.overrides.${modelId}`;
    const prefix = `${exact}.`;
    const keys = Object.keys(all ?? {}).filter(
      (k) => k === exact || k.startsWith(prefix),
    );
    await Promise.all(
      keys.map((key) => http.delete(ENDPOINTS.config.byKey(key))),
    );
  },
};
