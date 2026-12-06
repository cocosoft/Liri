import { httpLegacy as http } from "./httpClient";
import type { BillingMode, ModelInfo, TimeBasedPrice } from "../types";
import { ENDPOINTS } from "./endpoints";

export type { ModelInfo };

/** 模型能力探测结果（与后端 CapabilityProbeResult 对齐） */
export interface CapabilityProbeResult {
  modelId: string;
  providerType: string | null;
  tool_use: boolean | "unknown";
  vision: boolean | "unknown";
  method: "static" | "skipped" | "failed";
  /** 是否已写回 DB capabilities */
  persisted?: boolean;
}

/** 本地服务（Ollama/llama.cpp）运行状态 */
export interface ProviderStatusInfo {
  providerType: string;
  running: boolean;
  detail?: { port?: number; model?: string };
}

/**
 * 孤儿模型（供应商已被删除）—— 与后端 `ai/models/orphanModels.ts` 的 `OrphanModel` 对齐。
 * 这类模型不出现在 `GET /v1/models` 中，需单独获取并在 UI 提供重绑入口。
 */
export interface OrphanModel {
  /** `model_registry.id`（UUID） */
  id: string;
  modelId: string;
  displayName: string;
  /** 已不存在的供应商 id */
  providerId: string;
  enabled: boolean;
  isCustom: boolean;
}

export interface UpdateModelParams {
  capabilities?: string[];
  displayName?: string;
  /** 重绑供应商（N-59 后续：孤儿模型找回用；后端 `handleUpdateModel` 已支持） */
  providerId?: string;
  inputCostPerMillion?: number;
  outputCostPerMillion?: number;
  cacheReadCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
  contextWindow?: number;
  maxOutputTokens?: number;
  /** 生图单张最大像素数（0/缺省 = 未配置） */
  maxPixels?: number;
  billingMode?: BillingMode;
  pricePerRequest?: number;
  timeBasedPricing?: TimeBasedPrice[];
}

export const modelService = {
  async list(): Promise<ModelInfo[]> {
    const response = await http.get<{ object: string; data: ModelInfo[] }>(
      ENDPOINTS.models.base,
    );
    if (response && Array.isArray(response.data)) {
      return response.data;
    }
    return [];
  },

  /**
   * N-59 后续（2026-09-20）：列出"供应商已被删除"的模型（孤儿）。
   * 这类模型不会出现在 `list()` 中（该端点要求有匹配供应商），单独取用于
   * 模型管理页的「供应商缺失的模型」区块（展示 + 重绑）。
   */
  async listOrphanModels(): Promise<OrphanModel[]> {
    const response = await http.get<{ data: OrphanModel[] }>(
      ENDPOINTS.models.orphans,
    );
    if (response && Array.isArray(response.data)) {
      return response.data;
    }
    return [];
  },

  async get(id: string): Promise<ModelInfo | null> {
    const models = await this.list();
    return models.find((m) => m.id === id) || null;
  },

  async update(id: string, params: UpdateModelParams): Promise<ModelInfo> {
    const resp = await http.put<{ data: ModelInfo }>(
      ENDPOINTS.models.byId(id),
      params,
    );
    return resp.data;
  },

  async toggle(id: string): Promise<boolean> {
    const resp = await http.patch<{
      data: { modelId: string; enabled: boolean };
    }>(ENDPOINTS.models.toggle(id));
    return resp.data.enabled;
  },

  async remove(id: string): Promise<void> {
    await http.delete<{ success: boolean }>(ENDPOINTS.models.byId(id));
  },

  /** 测试模型连通（POST /v1/models/test，modelId 为模型名，providerId 为供应商 UUID） */
  async test(
    modelId: string,
    providerId: string,
  ): Promise<{ success: boolean; response?: unknown; error?: string }> {
    return await http.post<{
      success: boolean;
      response?: unknown;
      error?: string;
    }>(ENDPOINTS.models.test, { modelId, providerId });
  },

  /** 同步官方价格到已注册模型（POST /v1/models/pricing/sync），返回更新的模型数 */
  async syncOfficialPricing(): Promise<number> {
    const resp = await http.post<{ data: { updated: number } }>(
      ENDPOINTS.models.pricingSync,
      {},
    );
    return resp?.data?.updated ?? 0;
  },

  /**
   * 探测模型能力（POST /v1/models/probe，modelId 为模型名）。
   * 静态探测 tool_use/vision，persist=true 时写回 DB capabilities。
   */
  async probeCapabilities(
    modelId: string,
    persist = true,
  ): Promise<CapabilityProbeResult> {
    const resp = await http.post<{ data: CapabilityProbeResult }>(
      ENDPOINTS.models.probe,
      { modelId, persist },
    );
    return resp.data;
  },

  /** 本地服务（Ollama/llama.cpp）运行状态（GET /v1/providers/status） */
  async providerStatus(): Promise<ProviderStatusInfo[]> {
    const resp = await http.get<{ data: ProviderStatusInfo[] }>(
      ENDPOINTS.providers.status,
    );
    return resp.data || [];
  },
};
